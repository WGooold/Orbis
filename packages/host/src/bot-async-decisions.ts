import { randomUUID } from "node:crypto";
import type {
  BotAsyncDecision,
  BotAsyncDecisionOption,
  BotAsyncDecisionSelectionMode,
} from "@orbis/protocol";

export const MAX_OPEN_ASYNC_DECISIONS = 5;
export const MAX_RETAINED_ASYNC_DECISIONS = 24;
export const MIN_ASYNC_DECISION_TTL_MINUTES = 1;
export const MAX_ASYNC_DECISION_TTL_MINUTES = 7 * 24 * 60;

export type BotAsyncDecisionState = "open" | "answered" | "dismissed" | "withdrawn" | "expired";

export interface BotAsyncDecisionResponseRecord {
  action: "select" | "custom" | "dismiss";
  optionIds?: string[];
  optionLabels?: string[];
  note?: string;
  respondedAt: number;
}

export interface PersistedBotAsyncDecision {
  decisionId: string;
  title: string;
  prompt: string;
  options: BotAsyncDecisionOption[];
  selectionMode: BotAsyncDecisionSelectionMode;
  allowCustomInput: boolean;
  defaultHint: string | null;
  relatedItemId: string | null;
  replaceKey: string | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  status: BotAsyncDecisionState;
  response?: BotAsyncDecisionResponseRecord;
  deliveredAt?: number | null;
  withdrawnReason?: string | null;
}

export interface ProposeAsyncDecisionInput {
  decisionId?: string;
  title: string;
  prompt?: string;
  options: Array<{
    id?: string;
    label: string;
    description?: string;
    recommended?: boolean;
    tone?: "primary" | "default" | "danger";
  }>;
  selectionMode?: BotAsyncDecisionSelectionMode;
  allowCustomInput?: boolean;
  defaultHint?: string | null;
  relatedItemId?: string | null;
  replaceKey?: string | null;
  ttlMinutes?: number | null;
}

export interface RespondAsyncDecisionInput {
  decisionId: string;
  action: "select" | "custom" | "dismiss";
  optionIds?: string[];
  note?: string;
}

function clampString(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function sanitizeOptionId(raw: unknown, fallbackIndex: number, used: Set<string>): string {
  const base = clampString(raw, 96).replace(/\s+/g, "_") || `opt_${fallbackIndex + 1}`;
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base.slice(0, 88)}_${suffix++}`;
  }
  used.add(candidate);
  return candidate;
}

function normalizeOptions(raw: unknown): BotAsyncDecisionOption[] {
  if (!Array.isArray(raw)) return [];
  const used = new Set<string>();
  const out: BotAsyncDecisionOption[] = [];
  for (let i = 0; i < raw.length && out.length < 6; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const label = clampString(obj.label, 160);
    if (!label) continue;
    const id = sanitizeOptionId(obj.id, out.length, used);
    const description = clampString(obj.description, 256);
    const recommended = obj.recommended === true;
    const tone =
      obj.tone === "primary" || obj.tone === "default" || obj.tone === "danger"
        ? obj.tone
        : undefined;
    out.push({
      id,
      label,
      ...(description ? { description } : {}),
      ...(recommended ? { recommended: true } : {}),
      ...(tone ? { tone } : {}),
    });
  }
  return out;
}

function isValidStatus(value: unknown): value is BotAsyncDecisionState {
  return (
    value === "open" ||
    value === "answered" ||
    value === "dismissed" ||
    value === "withdrawn" ||
    value === "expired"
  );
}

/**
 * Safely restores persisted async decisions from disk and expires any overdue open entries.
 * Corrupt entries are discarded so startup never fails on damaged local state.
 */
export function normalizePersistedAsyncDecisions(
  raw: unknown,
  now: number,
): { decisions: PersistedBotAsyncDecision[]; changed: boolean } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { decisions: [], changed: false };
  }
  let changed = false;
  const seen = new Set<string>();
  const out: PersistedBotAsyncDecision[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== "object") {
      changed = true;
      continue;
    }
    const obj = entry as Record<string, unknown>;
    const decisionId = clampString(obj.decisionId, 128);
    const title = clampString(obj.title, 200);
    const options = normalizeOptions(obj.options);
    if (!decisionId || !title || options.length === 0 || seen.has(decisionId)) {
      changed = true;
      continue;
    }
    seen.add(decisionId);
    const createdAt =
      typeof obj.createdAt === "number" && Number.isSafeInteger(obj.createdAt) && obj.createdAt >= 0
        ? obj.createdAt
        : now;
    const updatedAt =
      typeof obj.updatedAt === "number" && Number.isSafeInteger(obj.updatedAt) && obj.updatedAt >= 0
        ? obj.updatedAt
        : createdAt;
    const expiresAt =
      typeof obj.expiresAt === "number" && Number.isSafeInteger(obj.expiresAt) && obj.expiresAt > 0
        ? obj.expiresAt
        : null;
    let status: BotAsyncDecisionState = isValidStatus(obj.status) ? obj.status : "open";
    if (status === "open" && expiresAt !== null && expiresAt <= now) {
      status = "expired";
      changed = true;
    }
    const selectionMode: BotAsyncDecisionSelectionMode =
      obj.selectionMode === "multi" ? "multi" : "single";
    const allowCustomInput = obj.allowCustomInput !== false;
    const defaultHint = clampString(obj.defaultHint, 200) || null;
    const relatedItemId = clampString(obj.relatedItemId, 128) || null;
    const replaceKey = clampString(obj.replaceKey, 128) || null;
    const prompt = clampString(obj.prompt, 1024);

    let response: BotAsyncDecisionResponseRecord | undefined;
    if (obj.response && typeof obj.response === "object") {
      const r = obj.response as Record<string, unknown>;
      if (r.action === "select" || r.action === "custom" || r.action === "dismiss") {
        const optionIds = Array.isArray(r.optionIds)
          ? r.optionIds.map((v) => clampString(v, 128)).filter(Boolean).slice(0, 6)
          : undefined;
        const optionLabels = Array.isArray(r.optionLabels)
          ? r.optionLabels.map((v) => clampString(v, 160)).filter(Boolean).slice(0, 6)
          : undefined;
        const note = clampString(r.note, 2048) || undefined;
        const respondedAt =
          typeof r.respondedAt === "number" && Number.isSafeInteger(r.respondedAt) && r.respondedAt >= 0
            ? r.respondedAt
            : updatedAt;
        response = {
          action: r.action,
          ...(optionIds && optionIds.length > 0 ? { optionIds } : {}),
          ...(optionLabels && optionLabels.length > 0 ? { optionLabels } : {}),
          ...(note ? { note } : {}),
          respondedAt,
        };
      }
    }

    const deliveredAt =
      typeof obj.deliveredAt === "number" && Number.isSafeInteger(obj.deliveredAt) && obj.deliveredAt >= 0
        ? obj.deliveredAt
        : null;
    const withdrawnReason = clampString(obj.withdrawnReason, 256) || null;

    out.push({
      decisionId,
      title,
      prompt,
      options,
      selectionMode,
      allowCustomInput,
      defaultHint,
      relatedItemId,
      replaceKey,
      createdAt,
      updatedAt: status === "expired" && obj.status === "open" ? now : updatedAt,
      expiresAt,
      status,
      ...(response ? { response } : {}),
      deliveredAt,
      ...(withdrawnReason ? { withdrawnReason } : {}),
    });
  }

  const trimmed = trimAsyncDecisions(out);
  if (trimmed.length !== out.length) changed = true;
  return { decisions: trimmed, changed };
}

export function expireOpenAsyncDecisions(decisions: PersistedBotAsyncDecision[], now: number): boolean {
  let changed = false;
  for (const decision of decisions) {
    if (decision.status === "open" && decision.expiresAt !== null && decision.expiresAt <= now) {
      decision.status = "expired";
      decision.updatedAt = now;
      changed = true;
    }
  }
  return changed;
}

function trimAsyncDecisions(decisions: PersistedBotAsyncDecision[]): PersistedBotAsyncDecision[] {
  if (decisions.length <= MAX_RETAINED_ASYNC_DECISIONS) return decisions;
  const open = decisions.filter((d) => d.status === "open");
  const undelivered = decisions.filter((d) => d.status === "answered" && !d.deliveredAt);
  const keepIds = new Set([...open, ...undelivered].map((d) => d.decisionId));
  const rest = decisions
    .filter((d) => !keepIds.has(d.decisionId))
    .sort((a, b) => a.updatedAt - b.updatedAt);
  const allowance = Math.max(0, MAX_RETAINED_ASYNC_DECISIONS - keepIds.size);
  const keptRest = allowance > 0 ? rest.slice(-allowance) : [];
  const allowedIds = new Set([...keepIds, ...keptRest.map((d) => d.decisionId)]);
  return decisions.filter((d) => allowedIds.has(d.decisionId));
}

export function proposeAsyncDecision(
  decisions: PersistedBotAsyncDecision[],
  input: ProposeAsyncDecisionInput,
  now: number,
):
  | { ok: true; decisions: PersistedBotAsyncDecision[]; decision: PersistedBotAsyncDecision; updated: boolean }
  | { ok: false; error: string; openDecisionIds?: string[] } {
  const next = decisions.map((d) => ({ ...d, options: d.options.map((o) => ({ ...o })) }));
  expireOpenAsyncDecisions(next, now);

  const title = clampString(input.title, 200);
  if (!title) return { ok: false, error: "决策卡标题不能为空" };

  const options = normalizeOptions(input.options);
  if (options.length === 0) return { ok: false, error: "决策卡至少需要 1 个有效选项" };

  const prompt = clampString(input.prompt ?? "", 1024);
  const selectionMode: BotAsyncDecisionSelectionMode =
    input.selectionMode === "multi" ? "multi" : "single";
  const allowCustomInput = input.allowCustomInput !== false;
  const defaultHint = clampString(input.defaultHint ?? "", 200) || null;
  const relatedItemId = clampString(input.relatedItemId ?? "", 128) || null;
  const replaceKey = clampString(input.replaceKey ?? "", 128) || null;
  const explicitId = clampString(input.decisionId ?? "", 128) || null;

  let expiresAt: number | null = null;
  if (typeof input.ttlMinutes === "number" && Number.isFinite(input.ttlMinutes)) {
    const minutes = Math.min(
      MAX_ASYNC_DECISION_TTL_MINUTES,
      Math.max(MIN_ASYNC_DECISION_TTL_MINUTES, Math.round(input.ttlMinutes)),
    );
    expiresAt = now + minutes * 60_000;
  }

  const existing = next.find(
    (d) =>
      d.status === "open" &&
      ((explicitId && d.decisionId === explicitId) || (replaceKey && d.replaceKey === replaceKey)),
  );
  if (existing) {
    existing.title = title;
    existing.prompt = prompt;
    existing.options = options;
    existing.selectionMode = selectionMode;
    existing.allowCustomInput = allowCustomInput;
    existing.defaultHint = defaultHint;
    existing.relatedItemId = relatedItemId;
    existing.replaceKey = replaceKey ?? existing.replaceKey;
    existing.updatedAt = now;
    existing.expiresAt = expiresAt;
    return { ok: true, decisions: trimAsyncDecisions(next), decision: existing, updated: true };
  }

  const openDecisions = next.filter((d) => d.status === "open");
  if (openDecisions.length >= MAX_OPEN_ASYNC_DECISIONS) {
    return {
      ok: false,
      error: `当前已有 ${openDecisions.length} 张未处理决策卡（上限 ${MAX_OPEN_ASYNC_DECISIONS}），请先用 withdraw_decision 撤回过时卡片或传 replaceKey 覆盖已有卡片`,
      openDecisionIds: openDecisions.map((d) => d.decisionId),
    };
  }

  const decisionId =
    explicitId && !next.some((d) => d.decisionId === explicitId)
      ? explicitId
      : `dec-${randomUUID().slice(0, 12)}`;

  const created: PersistedBotAsyncDecision = {
    decisionId,
    title,
    prompt,
    options,
    selectionMode,
    allowCustomInput,
    defaultHint,
    relatedItemId,
    replaceKey,
    createdAt: now,
    updatedAt: now,
    expiresAt,
    status: "open",
    deliveredAt: null,
  };
  next.push(created);
  return { ok: true, decisions: trimAsyncDecisions(next), decision: created, updated: false };
}

export function withdrawAsyncDecision(
  decisions: PersistedBotAsyncDecision[],
  input: { decisionId?: string; replaceKey?: string; reason?: string },
  now: number,
): { decisions: PersistedBotAsyncDecision[]; withdrawn: PersistedBotAsyncDecision | null } {
  const next = decisions.map((d) => ({ ...d, options: d.options.map((o) => ({ ...o })) }));
  expireOpenAsyncDecisions(next, now);

  const id = clampString(input.decisionId ?? "", 128);
  const key = clampString(input.replaceKey ?? "", 128);
  const reason = clampString(input.reason ?? "", 256) || null;
  if (!id && !key) return { decisions: next, withdrawn: null };

  const target = next.find(
    (d) => d.status === "open" && ((id && d.decisionId === id) || (key && d.replaceKey === key)),
  );
  if (!target) return { decisions: next, withdrawn: null };

  target.status = "withdrawn";
  target.updatedAt = now;
  target.withdrawnReason = reason;
  return { decisions: trimAsyncDecisions(next), withdrawn: target };
}

export function respondAsyncDecision(
  decisions: PersistedBotAsyncDecision[],
  input: RespondAsyncDecisionInput,
  now: number,
):
  | {
      status: "applied";
      decisions: PersistedBotAsyncDecision[];
      decision: PersistedBotAsyncDecision;
      shouldDeliver: boolean;
    }
  | {
      status: "already_resolved";
      decisions: PersistedBotAsyncDecision[];
      decision: PersistedBotAsyncDecision | null;
      message: string;
    }
  | {
      status: "error";
      message: string;
    } {
  const next = decisions.map((d) => ({ ...d, options: d.options.map((o) => ({ ...o })) }));
  expireOpenAsyncDecisions(next, now);

  const decisionId = clampString(input.decisionId, 128);
  const target = next.find((d) => d.decisionId === decisionId) ?? null;
  if (!target) {
    return { status: "already_resolved", decisions: next, decision: null, message: "该决策卡已结束或已撤回" };
  }
  if (target.status !== "open") {
    const message =
      target.status === "expired"
        ? "该决策卡已过期"
        : target.status === "withdrawn"
          ? "Bot 已撤回该决策卡"
          : "该决策卡已在其他终端处理";
    return { status: "already_resolved", decisions: next, decision: target, message };
  }

  const note = clampString(input.note ?? "", 2048) || undefined;

  if (input.action === "dismiss") {
    target.status = "dismissed";
    target.updatedAt = now;
    target.response = { action: "dismiss", ...(note ? { note } : {}), respondedAt: now };
    target.deliveredAt = now;
    return { status: "applied", decisions: trimAsyncDecisions(next), decision: target, shouldDeliver: false };
  }

  if (input.action === "custom") {
    if (!target.allowCustomInput) {
      return { status: "error", message: "该决策卡不支持自定义回复" };
    }
    if (!note) {
      return { status: "error", message: "自定义回复内容不能为空" };
    }
    target.status = "answered";
    target.updatedAt = now;
    target.response = { action: "custom", note, respondedAt: now };
    target.deliveredAt = null;
    return { status: "applied", decisions: trimAsyncDecisions(next), decision: target, shouldDeliver: true };
  }

  // action === "select"
  const rawIds = Array.isArray(input.optionIds) ? input.optionIds.map((v) => clampString(v, 128)).filter(Boolean) : [];
  const uniqueIds = [...new Set(rawIds)];
  if (uniqueIds.length === 0) {
    return { status: "error", message: "请选择至少一个选项" };
  }
  if (target.selectionMode === "single" && uniqueIds.length > 1) {
    return { status: "error", message: "该决策卡仅支持单选" };
  }
  const optionMap = new Map(target.options.map((opt) => [opt.id, opt]));
  const labels: string[] = [];
  for (const id of uniqueIds) {
    const matched = optionMap.get(id);
    if (!matched) {
      return { status: "error", message: `未知选项：${id}` };
    }
    labels.push(matched.label);
  }

  target.status = "answered";
  target.updatedAt = now;
  target.response = {
    action: "select",
    optionIds: uniqueIds,
    optionLabels: labels,
    ...(note ? { note } : {}),
    respondedAt: now,
  };
  target.deliveredAt = null;
  return { status: "applied", decisions: trimAsyncDecisions(next), decision: target, shouldDeliver: true };
}

export function toWireAsyncDecisions(
  decisions: readonly PersistedBotAsyncDecision[],
  now: number,
): BotAsyncDecision[] {
  return decisions
    .filter((d) => d.status === "open" && (d.expiresAt === null || d.expiresAt > now))
    .sort((a, b) => a.createdAt - b.createdAt || a.decisionId.localeCompare(b.decisionId))
    .slice(0, 16)
    .map((d) => ({
      decisionId: d.decisionId,
      title: d.title,
      prompt: d.prompt,
      options: d.options.map((o) => ({
        id: o.id,
        label: o.label,
        ...(o.description ? { description: o.description } : {}),
        ...(o.recommended ? { recommended: true } : {}),
        ...(o.tone ? { tone: o.tone } : {}),
      })),
      selectionMode: d.selectionMode,
      allowCustomInput: d.allowCustomInput,
      ...(d.defaultHint ? { defaultHint: d.defaultHint } : {}),
      ...(d.relatedItemId ? { relatedItemId: d.relatedItemId } : {}),
      ...(d.replaceKey ? { replaceKey: d.replaceKey } : {}),
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      ...(d.expiresAt !== null ? { expiresAt: d.expiresAt } : {}),
    }));
}

export function getUndeliveredAnsweredDecisions(
  decisions: readonly PersistedBotAsyncDecision[],
): PersistedBotAsyncDecision[] {
  return decisions
    .filter((d) => d.status === "answered" && !d.deliveredAt && d.response && d.response.action !== "dismiss")
    .sort((a, b) => (a.response?.respondedAt ?? a.updatedAt) - (b.response?.respondedAt ?? b.updatedAt));
}

export function nextAsyncDecisionExpiry(
  decisions: readonly PersistedBotAsyncDecision[],
  now: number,
): number | null {
  let earliest: number | null = null;
  for (const d of decisions) {
    if (d.status !== "open" || d.expiresAt === null) continue;
    if (d.expiresAt <= now) return now;
    if (earliest === null || d.expiresAt < earliest) earliest = d.expiresAt;
  }
  return earliest;
}

export function formatDecisionChoiceSummary(decision: PersistedBotAsyncDecision): string {
  const resp = decision.response;
  if (!resp) return "";
  if (resp.action === "custom") {
    return resp.note ?? "";
  }
  const labels = (resp.optionLabels && resp.optionLabels.length > 0 ? resp.optionLabels : resp.optionIds) ?? [];
  const chosen = labels.join("、");
  return resp.note ? `${chosen}（${resp.note}）` : chosen;
}

export function formatDecisionDeliveryPayload(
  decisions: readonly PersistedBotAsyncDecision[],
): { displayText: string; promptText: string } {
  if (decisions.length === 1) {
    const d = decisions[0]!;
    const summary = formatDecisionChoiceSummary(d);
    const verb = d.response?.action === "custom" ? "已回复" : "已选择";
    const displayText = `${verb}「${d.title}」：${summary}`;
    const details = [
      `[用户异步决策卡片答复] decisionId=${d.decisionId}`,
      `主题：${d.title}`,
      ...(d.prompt ? [`原问题：${d.prompt}`] : []),
      ...(d.relatedItemId ? [`关联任务：${d.relatedItemId}`] : []),
      ...(d.response?.optionIds?.length ? [`选中选项 ID：${d.response.optionIds.join(", ")}`] : []),
      `用户答复：${summary}`,
      "请直接采纳该决定推进后续工作，无需重复确认已选内容。",
    ].join("\n");
    return { displayText, promptText: details };
  }

  const displayLines = decisions.map((d) => {
    const summary = formatDecisionChoiceSummary(d);
    const verb = d.response?.action === "custom" ? "已回复" : "已选择";
    return `${verb}「${d.title}」：${summary}`;
  });
  const detailBlocks = decisions.map((d, idx) => {
    const summary = formatDecisionChoiceSummary(d);
    return [
      `${idx + 1}. decisionId=${d.decisionId}｜${d.title}`,
      ...(d.prompt ? [`   原问题：${d.prompt}`] : []),
      ...(d.relatedItemId ? [`   关联任务：${d.relatedItemId}`] : []),
      ...(d.response?.optionIds?.length ? [`   选中选项 ID：${d.response.optionIds.join(", ")}`] : []),
      `   用户答复：${summary}`,
    ].join("\n");
  });
  return {
    displayText: displayLines.join("\n"),
    promptText: [
      `[用户批量答复了 ${decisions.length} 张异步决策卡片]`,
      ...detailBlocks,
      "请一并采纳上述决定推进后续工作，无需重复确认已选内容。",
    ].join("\n"),
  };
}

export function formatDecisionsForSystemPrompt(
  decisions: readonly PersistedBotAsyncDecision[],
  now: number,
  options?: { includeUndeliveredAnswers?: boolean },
): string[] {
  const open = toWireAsyncDecisions(decisions, now);
  const undelivered = options?.includeUndeliveredAnswers
    ? getUndeliveredAnsweredDecisions(decisions)
    : [];
  if (open.length === 0 && undelivered.length === 0) return [];

  const lines: string[] = [];
  if (open.length > 0) {
    lines.push(`- 当前展示中的异步决策卡（${open.length} 张；若用户已在聊天中口头回答或情况变化，用 withdraw_decision 及时撤回）：`);
    for (const d of open) {
      const opts = d.options.map((o) => `${o.id}:${o.label}${o.recommended ? "(推荐)" : ""}`).join(" | ");
      const hint = d.defaultHint ? `；默认：${d.defaultHint}` : "";
      const key = d.replaceKey ? `；replaceKey=${d.replaceKey}` : "";
      lines.push(`  - ${d.decisionId}「${d.title}」[${d.selectionMode === "multi" ? "多选" : "单选"}${key}${hint}] 选项：${opts}`);
    }
  }
  if (undelivered.length > 0) {
    lines.push("- 刚收到的用户异步决策（请直接在当前后续步骤中采纳，无需再重复发问）：");
    for (const d of undelivered) {
      const summary = formatDecisionChoiceSummary(d);
      const ids = d.response?.optionIds?.length ? ` (${d.response.optionIds.join(",")})` : "";
      lines.push(`  - ${d.decisionId}「${d.title}」→ ${summary}${ids}`);
    }
  }
  return lines;
}
