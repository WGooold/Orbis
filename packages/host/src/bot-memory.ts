import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BotDispatchItem } from "@orbis/protocol";

export const READD_GUARD_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
export const TIDY_UP_OPS_MAX_LOSS = 0.25;
export const BOT_MEMORY_INDEX_LINE_CAP = 200;
export const BOT_MEMORY_HISTORY_DAYS = 90;
export const BOT_MEMORY_HISTORY_MAX_ROWS = 500;
export const BOT_MEMORY_TOPICS_LIMIT = {
  files: 100,
  chars: 3_000,
} as const;

export const BOT_MEMORY_KINDS = ["rule", "preference", "decision", "lesson", "fact"] as const;
export type BotMemoryKind = (typeof BOT_MEMORY_KINDS)[number];

export const BOT_MEMORY_KIND_WORDS: Record<BotMemoryKind, string> = {
  rule: "Rule",
  preference: "Prefers",
  decision: "Decided",
  lesson: "Lesson",
  fact: "Fact",
};

const KIND_ALIASES = new Map<string, BotMemoryKind>([
  ["rule", "rule"],
  ["规则", "rule"],
  ["prefers", "preference"],
  ["preference", "preference"],
  ["偏好", "preference"],
  ["decided", "decision"],
  ["decision", "decision"],
  ["决策", "decision"],
  ["lesson", "lesson"],
  ["原则", "lesson"],
  ["教训", "lesson"],
  ["fact", "fact"],
  ["事实", "fact"],
]);

const KIND_PREFIX =
  /^(rule|prefers|preference|decided|decision|lesson|fact|规则|偏好|决策|原则|教训|事实)(?:\s*[（(]([^()（）]{1,40})[）)])?\s*[:：]\s*/i;
const FACT_LINE = /^(\s*[-*+]\s+)(.*)$/;
const NOT_A_FACT = /^(?:#{1,6}(?:\s|$)|\||<!--|[\s*_=:-]+$)/;
const DATED_TEXT = /^(\d{4}-\d{2}-\d{2})(?:\s*[:\u2013\u2014-]\s*|\s+)(.*)$/;

export type BotMemoryFact = {
  line: number;
  date: string | null;
  text: string;
};

export type MemorySnapshotLine = {
  ref: string;
  lineIndex: number;
  raw: string;
  fact: BotMemoryFact;
};

export type ForgottenMemoryEntry = {
  text: string;
  norm: string;
  forgottenAt: number;
};

export type BotTopicSummary = {
  topic: string;
  fileName: string;
  lineCount: number;
  sha256: string;
  preview: string;
  trigger?: string;
};

export type BotDeliveredBaseline = {
  sessionId: string;
  soul: string;
  memory: string;
  topicsSha: Record<string, string>;
  allowApprovalDelegation: boolean;
};

export type BotMemoryHistoryRow = {
  id: string;
  at: number;
  by: "owner" | "bot" | "tidy-up" | "undo";
  added: string[];
  removed: string[];
};

export function botMemoryDate(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function lineHash(line: string): string {
  return createHash("sha256").update(line.trim()).digest("hex").slice(0, 4);
}

function splitContentLines(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized) return [];
  const lines = normalized.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function botMemoryLineKind(text: string): { kind: BotMemoryKind | null; scope: string | null } {
  const m = KIND_PREFIX.exec(text.trim());
  if (!m) return { kind: null, scope: null };
  return {
    kind: KIND_ALIASES.get(m[1]!.toLowerCase()) ?? null,
    scope: m[2]?.trim() || null,
  };
}

/** Explicit owner-defined kinds (`rule`/`preference`/`decision`) or undated hand-written lines stay protected during Tidy-up. */
export function isOwnerKind(kind: BotMemoryKind | null): boolean {
  return kind === "rule" || kind === "preference" || kind === "decision";
}

export function isProtectedTidyLine(fact: BotMemoryFact): boolean {
  return fact.date === null || isOwnerKind(botMemoryLineKind(fact.text).kind);
}

export function parseBotMemoryFacts(memory: string): BotMemoryFact[] {
  const lines = splitContentLines(memory);
  const out: BotMemoryFact[] = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    const raw = lines[idx]!;
    const trimmed = raw.trim();
    if (!trimmed || NOT_A_FACT.test(trimmed)) continue;
    const listed = FACT_LINE.exec(raw);
    const body = listed ? listed[2]!.trim() : trimmed;
    if (!body) continue;
    const dated = DATED_TEXT.exec(body);
    const text = (dated ? dated[2]! : body).trim();
    if (!text) continue;
    out.push({ line: idx, date: dated?.[1] ?? null, text });
  }
  return out;
}

export function memoryFactKey(rawOrText: string): string {
  const stripped = rawOrText.trim().replace(/^[-*+]\s+/, "");
  const dated = DATED_TEXT.exec(stripped);
  return oneLine(dated ? dated[2]! : stripped);
}

export function memorySnapshot(memory: string): MemorySnapshotLine[] {
  const lines = splitContentLines(memory);
  return parseBotMemoryFacts(memory).map((fact, idx) => {
    const raw = lines[fact.line]!;
    return {
      ref: `L${idx + 1}#${lineHash(raw)}`,
      lineIndex: fact.line,
      raw,
      fact,
    };
  });
}

export function formatMemoryLineRefs(memory: string): string {
  const snapshot = memorySnapshot(memory);
  if (snapshot.length === 0) return "(empty)";
  return snapshot
    .map((entry) => `${entry.ref}: ${entry.raw.trim()}${isProtectedTidyLine(entry.fact) ? "  [keep]" : ""}`)
    .join("\n");
}

/** Newest-first head cap: preserves top pinned rules and newest memories. */
export function capBotMemoryIndex(raw: string, maxLines = BOT_MEMORY_INDEX_LINE_CAP): string {
  const trimmed = raw.trimEnd();
  if (!trimmed) return "(empty)";
  const lines = trimmed.split(/\r?\n/);
  if (lines.length <= maxLines) return lines.join("\n");
  const omitted = lines.length - maxLines;
  return [
    ...lines.slice(0, maxLines),
    `(另有 ${omitted} 行较早记录未自动载入，可用 memory_search 检索完整 MEMORY.md)`,
  ].join("\n");
}

export function formatTypedFactText(
  entry: string,
  options?: { kind?: BotMemoryKind; scope?: string },
): string {
  const cleaned = oneLine(entry.replace(/^[-*+]\s+/, ""));
  if (!cleaned) return "";
  if (!options?.kind || botMemoryLineKind(cleaned).kind !== null) return cleaned;
  const word = BOT_MEMORY_KIND_WORDS[options.kind];
  const scope = options.scope?.trim().replace(/[()（）:：]/g, "").slice(0, 40);
  return scope ? `${word}(${scope}): ${cleaned}` : `${word}: ${cleaned}`;
}

/** Inserts a dated fact newest-first (above the first bullet fact) with automatic deduplication. */
export function addBotMemoryFact(
  memory: string,
  entry: string,
  date: string,
  options?: { kind?: BotMemoryKind; scope?: string },
): { text: string; added: boolean; line: string } {
  const body = formatTypedFactText(entry, options);
  if (!body) return { text: memory, added: false, line: "" };
  const dated = DATED_TEXT.exec(body);
  const effectiveDate = dated ? dated[1]! : date;
  const effectiveBody = oneLine(dated ? dated[2]! : body);
  if (!effectiveBody) return { text: memory, added: false, line: "" };

  const line = `- ${effectiveDate} ${effectiveBody}`;
  const key = memoryFactKey(line);
  if (parseBotMemoryFacts(memory).some((f) => memoryFactKey(f.text) === key)) {
    return { text: memory, added: false, line };
  }

  const lines = splitContentLines(memory);
  const firstBullet = lines.findIndex((l) => FACT_LINE.test(l));
  if (firstBullet !== -1) {
    lines.splice(firstBullet, 0, line);
    return { text: `${lines.join("\n")}\n`, added: true, line };
  }
  const trimmed = memory.trimEnd();
  return {
    text: `${trimmed}${trimmed ? "\n" : ""}${line}\n`,
    added: true,
    line,
  };
}

/** Atomically replaces a single fact line in place. */
export function replaceBotMemoryFactAtLine(
  memory: string,
  lineIndex: number,
  nextEntry: string,
  date: string,
  options?: { kind?: BotMemoryKind; scope?: string },
): { text: string; oldLine: string; newLine: string } {
  const lines = splitContentLines(memory);
  if (lineIndex < 0 || lineIndex >= lines.length) {
    throw new Error("行索引超出范围");
  }
  const oldLine = lines[lineIndex]!;
  const body = formatTypedFactText(nextEntry, options);
  if (!body) throw new Error("替换内容不能为空");
  const dated = DATED_TEXT.exec(body);
  const effectiveDate = dated ? dated[1]! : date;
  const effectiveBody = oneLine(dated ? dated[2]! : body);
  const newLine = `- ${effectiveDate} ${effectiveBody}`;
  lines[lineIndex] = newLine;
  return {
    text: `${lines.join("\n")}\n`,
    oldLine,
    newLine,
  };
}

export function parseLineRefs(spec: string): Array<{ lineNo: number; hash: string; raw: string }> {
  const tokens = spec
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error("缺少行引用（格式应为 L<n>#<4hex>，请先调用 memory_show 获取）");
  }
  const seen = new Set<number>();
  const parsed: Array<{ lineNo: number; hash: string; raw: string }> = [];
  for (const token of tokens) {
    const m = /^L(\d+)#([0-9a-fA-F]{4})$/.exec(token);
    if (!m) {
      throw new Error(`无效的行引用 '${token}'（格式应为 L<n>#<4hex>，请先调用 memory_show 获取）`);
    }
    const lineNo = Number(m[1]);
    if (!Number.isSafeInteger(lineNo) || lineNo < 1) {
      throw new Error(`行号无效：'${token}'`);
    }
    if (seen.has(lineNo)) continue;
    seen.add(lineNo);
    parsed.push({ lineNo, hash: m[2]!.toLowerCase(), raw: token });
  }
  return parsed;
}

export function extractSelectedLines(
  memory: string,
  refsSpec: string,
): { selected: string[]; selectedIndices: number[]; remainingMemory: string; nonEmptyBefore: number } {
  const lines = splitContentLines(memory);
  const snapshot = memorySnapshot(memory);
  const refs = parseLineRefs(refsSpec);
  const byRef = new Map(snapshot.map((entry) => [entry.ref.toLowerCase(), entry]));
  const removeIndices = new Set<number>();
  const selected: string[] = [];
  const selectedIndices: number[] = [];

  for (const ref of refs) {
    const hit = byRef.get(ref.raw.toLowerCase());
    if (hit) {
      removeIndices.add(hit.lineIndex);
      selected.push(hit.raw);
      selectedIndices.push(hit.lineIndex);
      continue;
    }
    const atFact = snapshot[ref.lineNo - 1];
    if (atFact) {
      throw new Error(`行引用 ${ref.raw} 已过期（当前哈希 #${lineHash(atFact.raw)}），请先调用 memory_show 重新获取`);
    }
    throw new Error(`行引用 ${ref.raw} 超出范围（当前共 ${snapshot.length} 条记忆），请先调用 memory_show`);
  }

  const kept = lines.filter((_, idx) => !removeIndices.has(idx));
  const joined = kept.join("\n").trimEnd();
  return {
    selected,
    selectedIndices,
    remainingMemory: joined ? `${joined}\n` : "",
    nonEmptyBefore: snapshot.length,
  };
}

export function sanitizeTopicSlug(raw: string): string {
  const trimmed = raw.trim().replace(/\.md$/i, "").trim();
  if (!trimmed || trimmed === "." || trimmed === "..") {
    throw new Error("无效的专题名称");
  }
  if (!/^[A-Za-z0-9._\-\u4e00-\u9fff]{1,64}$/u.test(trimmed)) {
    throw new Error("专题名仅支持字母、数字、中文、'.'、'_' 或 '-'");
  }
  const lower = trimmed.toLowerCase();
  if (lower === "archive" || lower === "journal") {
    throw new Error(`专题名 '${trimmed}' 为系统保留名称`);
  }
  return trimmed;
}

export function normalizeMemoryFact(line: string): string {
  return line
    .trim()
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+\.\s+/, "")
    .replace(/^\[?(?:retired|readd-blocked)?\s*\d{4}-\d{2}-\d{2}\]?:?\s*/i, "")
    .toLowerCase()
    .replace(/[`"'“”‘’()（）[\]【】<>《》,，.。;；:：!?！？|/\\]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractGrams(norm: string): Set<string> {
  const grams = new Set<string>();
  if (!norm) return grams;
  for (const token of norm.split(" ")) {
    if (!token) continue;
    if (/^[a-z0-9._-]+$/i.test(token)) {
      grams.add(`w:${token}`);
    } else {
      const compact = token.replace(/\s+/g, "");
      if (compact.length === 1) {
        grams.add(`c:${compact}`);
      } else {
        for (let i = 0; i < compact.length - 1; i += 1) {
          grams.add(`g:${compact.slice(i, i + 2)}`);
        }
      }
    }
  }
  return grams;
}

export function similarityScore(aNorm: string, bNorm: string): number {
  if (!aNorm || !bNorm) return 0;
  if (aNorm === bNorm) return 1;
  const aGrams = extractGrams(aNorm);
  const bGrams = extractGrams(bNorm);
  if (aGrams.size === 0 || bGrams.size === 0) return aNorm === bNorm ? 1 : 0;
  let intersection = 0;
  for (const g of aGrams) {
    if (bGrams.has(g)) intersection += 1;
  }
  const union = aGrams.size + bGrams.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function recordForgottenDiff(
  prevMemory: string,
  nextMemory: string,
  existing: readonly ForgottenMemoryEntry[],
  now = Date.now(),
): ForgottenMemoryEntry[] {
  const active = existing.filter((e) => now - e.forgottenAt <= READD_GUARD_WINDOW_MS && e.norm.length > 0);
  const prevLines = splitContentLines(prevMemory).map((l) => l.trim()).filter(Boolean);
  const nextNorms = splitContentLines(nextMemory)
    .map((l) => normalizeMemoryFact(l))
    .filter(Boolean);

  const byNorm = new Map<string, ForgottenMemoryEntry>(active.map((e) => [e.norm, e]));
  for (const line of prevLines) {
    if (line.startsWith("#")) continue;
    const norm = normalizeMemoryFact(line);
    if (norm.length < 2) continue;
    const stillPresent = nextNorms.some((cand) => similarityScore(norm, cand) >= 0.8);
    if (!stillPresent) {
      byNorm.set(norm, { text: line.slice(0, 512), norm, forgottenAt: now });
    }
  }
  return [...byNorm.values()]
    .sort((a, b) => b.forgottenAt - a.forgottenAt)
    .slice(0, 200);
}

export function applyReaddGuard(params: {
  memory: string;
  forgotten: readonly ForgottenMemoryEntry[];
  now?: number;
}): {
  cleanedMemory: string;
  strippedLines: string[];
  nextForgotten: ForgottenMemoryEntry[];
} {
  const now = params.now ?? Date.now();
  const activeForgotten = params.forgotten.filter(
    (e) => now - e.forgottenAt <= READD_GUARD_WINDOW_MS && e.norm.length >= 2,
  );
  if (activeForgotten.length === 0) {
    return { cleanedMemory: params.memory, strippedLines: [], nextForgotten: [] };
  }
  const lines = splitContentLines(params.memory);
  const kept: string[] = [];
  const strippedLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      kept.push(line);
      continue;
    }
    const norm = normalizeMemoryFact(trimmed);
    if (norm.length >= 2 && activeForgotten.some((f) => similarityScore(norm, f.norm) >= 0.8)) {
      strippedLines.push(line);
    } else {
      kept.push(line);
    }
  }

  if (strippedLines.length === 0) {
    return { cleanedMemory: params.memory, strippedLines: [], nextForgotten: activeForgotten };
  }
  const joined = kept.join("\n").trimEnd();
  return {
    cleanedMemory: joined ? `${joined}\n` : "",
    strippedLines,
    nextForgotten: activeForgotten,
  };
}

/** Lightweight per-bot change history for Undo (no secret scanner or tamper-proofing overhead). */
export class BotMemoryHistoryStore {
  readonly #filePath: string;
  readonly #now: () => number;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(filePath: string, now: () => number = Date.now) {
    this.#filePath = filePath;
    this.#now = now;
  }

  #queued<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task);
    this.#queue = run.catch(() => {});
    return run;
  }

  async #readUnlocked(): Promise<BotMemoryHistoryRow[]> {
    const raw = await readFile(this.#filePath, "utf8").catch(() => null);
    if (!raw) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const cutoff = this.#now() - BOT_MEMORY_HISTORY_DAYS * 24 * 60 * 60 * 1000;
    return parsed
      .filter(
        (r): r is BotMemoryHistoryRow =>
          Boolean(
            r &&
              typeof r === "object" &&
              typeof (r as BotMemoryHistoryRow).id === "string" &&
              typeof (r as BotMemoryHistoryRow).at === "number" &&
              Array.isArray((r as BotMemoryHistoryRow).added) &&
              Array.isArray((r as BotMemoryHistoryRow).removed),
          ),
      )
      .filter((r) => r.at >= cutoff)
      .slice(0, BOT_MEMORY_HISTORY_MAX_ROWS);
  }

  list(): Promise<BotMemoryHistoryRow[]> {
    return this.#queued(() => this.#readUnlocked());
  }

  append(
    by: BotMemoryHistoryRow["by"],
    prevMemory: string,
    nextMemory: string,
  ): Promise<BotMemoryHistoryRow | null> {
    const prevLines = splitContentLines(prevMemory).filter((l) => l.trim());
    const nextLines = splitContentLines(nextMemory).filter((l) => l.trim());
    const prevSet = new Set(prevLines);
    const nextSet = new Set(nextLines);
    const added = nextLines.filter((l) => !prevSet.has(l));
    const removed = prevLines.filter((l) => !nextSet.has(l));
    if (added.length === 0 && removed.length === 0) return Promise.resolve(null);

    return this.#queued(async () => {
      const existing = await this.#readUnlocked();
      const row: BotMemoryHistoryRow = { id: randomUUID(), at: this.#now(), by, added, removed };
      const next = [row, ...existing].slice(0, BOT_MEMORY_HISTORY_MAX_ROWS);
      await writeAtomicText(this.#filePath, `${JSON.stringify(next, null, 2)}\n`);
      return row;
    });
  }

  clear(): Promise<void> {
    return this.#queued(async () => {
      await rm(this.#filePath, { force: true });
    });
  }
}

/** Reverts one history row against current MEMORY.md (skips lines already touched by newer rows). */
export function computeUndoMemory(
  currentMemory: string,
  rows: readonly BotMemoryHistoryRow[],
  rowId: string,
): { nextMemory: string; restored: string[]; removed: string[] } {
  const index = rows.findIndex((r) => r.id === rowId);
  const target = index >= 0 ? rows[index] : undefined;
  if (!target) throw new Error("未找到该记忆变更记录");

  const laterKeys = new Set<string>();
  for (const newer of rows.slice(0, index)) {
    for (const line of [...newer.added, ...newer.removed]) {
      laterKeys.add(memoryFactKey(line));
    }
  }

  const lines = splitContentLines(currentMemory);
  const presentKeys = new Set(lines.map(memoryFactKey));

  const toRemoveKeys = new Set<string>();
  const removed: string[] = [];
  for (const addedLine of target.added) {
    const key = memoryFactKey(addedLine);
    if (presentKeys.has(key) && !laterKeys.has(key)) {
      toRemoveKeys.add(key);
      removed.push(addedLine);
    }
  }

  const kept = lines.filter((l) => !toRemoveKeys.has(memoryFactKey(l)));
  const keptKeys = new Set(kept.map(memoryFactKey));
  const restored: string[] = [];
  for (const oldLine of target.removed) {
    const key = memoryFactKey(oldLine);
    if (!laterKeys.has(key) && !keptKeys.has(key)) {
      restored.push(oldLine);
      keptKeys.add(key);
    }
  }

  const firstBullet = kept.findIndex((l) => FACT_LINE.test(l));
  if (restored.length > 0) {
    if (firstBullet !== -1) kept.splice(firstBullet, 0, ...restored);
    else kept.push(...restored);
  }
  const joined = kept.join("\n").trimEnd();
  return {
    nextMemory: joined ? `${joined}\n` : "",
    restored,
    removed,
  };
}

/**
 * Extracts an explicit trigger/description for progressive disclosure (ADR-0116):
 * 1) YAML frontmatter `description` / `when` / `trigger`
 * 2) Explicit `Trigger:` / `When:` / `适用场景:` / `描述:` header line
 * 3) Fallback to first non-empty content line.
 */
export function extractTopicTriggerDescription(raw: string): { preview: string; trigger?: string } {
  const lines = splitContentLines(raw);
  let bodyStart = 0;
  if (lines[0]?.trim() === "---") {
    const closeIdx = lines.findIndex((l, idx) => idx > 0 && l.trim() === "---");
    if (closeIdx > 0) {
      bodyStart = closeIdx + 1;
      for (let i = 1; i < closeIdx; i += 1) {
        const m = /^(?:description|when|trigger|适用场景|描述)\s*[:：]\s*(.+)$/i.exec(lines[i]!.trim());
        if (m) {
          const val = m[1]!.trim().replace(/^["']|["']$/g, "").slice(0, 140);
          if (val) return { preview: val, trigger: val };
        }
      }
    }
  }
  const bodyLines = lines.slice(bodyStart).map((l) => l.trim()).filter(Boolean);
  for (const line of bodyLines.slice(0, 4)) {
    const m = /^(?:[-*+]\s+)?(?:description|when|trigger|适用场景|描述)\s*[:：]\s*(.+)$/i.exec(line);
    if (m) {
      const val = m[1]!.trim().slice(0, 140);
      if (val) return { preview: val, trigger: val };
    }
  }
  const firstLine = (bodyLines[0] ?? "(empty)").replace(/^#+\s*/, "").slice(0, 100);
  return { preview: firstLine };
}

export async function readTopicSummaries(homeDir: string): Promise<BotTopicSummary[]> {
  const memDir = join(homeDir, "memory");
  const dirents = await readdir(memDir, { withFileTypes: true }).catch(() => []);
  const mdFiles = dirents
    .filter((d) => d.isFile() && d.name.endsWith(".md") && d.name.toLowerCase() !== "archive.md")
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, BOT_MEMORY_TOPICS_LIMIT.files);

  const out: BotTopicSummary[] = [];
  for (const fileName of mdFiles) {
    const raw = await readFile(join(memDir, fileName), "utf8").catch(() => "");
    const lines = splitContentLines(raw);
    const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
    const { preview, trigger } = extractTopicTriggerDescription(raw);
    out.push({
      topic: fileName.slice(0, -3),
      fileName,
      lineCount: nonEmpty.length,
      sha256: createHash("sha256").update(raw).digest("hex").slice(0, 12),
      preview,
      ...(trigger ? { trigger } : {}),
    });
  }
  return out;
}

export async function readBotMemoryTopics(
  homeDir: string,
  maxContentLength = 65_536,
): Promise<Array<{ topic: string; content: string }>> {
  const memDir = join(homeDir, "memory");
  const dirents = await readdir(memDir, { withFileTypes: true }).catch(() => []);
  const mdFiles = dirents
    .filter((d) => d.isFile() && d.name.endsWith(".md") && d.name.toLowerCase() !== "archive.md")
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, BOT_MEMORY_TOPICS_LIMIT.files);

  const out: Array<{ topic: string; content: string }> = [];
  for (const fileName of mdFiles) {
    const rawName = fileName.slice(0, -3);
    let slug: string;
    try {
      slug = sanitizeTopicSlug(rawName);
    } catch {
      continue;
    }
    if (slug !== rawName) continue;
    const raw = await readFile(join(memDir, fileName), "utf8").catch(() => "");
    out.push({ topic: slug, content: raw.slice(0, maxContentLength) });
  }
  return out;
}

export function renderTopicIndexSection(topics: readonly BotTopicSummary[]): string[] {
  if (topics.length === 0) return [];
  const rows: string[] = [];
  let usedChars = 0;
  for (const t of topics) {
    const row = `- memory/${t.fileName}（${t.lineCount} 行）：${t.preview}`;
    if (usedChars + row.length > BOT_MEMORY_TOPICS_LIMIT.chars) {
      rows.push(`- ... 其余 ${topics.length - rows.length} 个专题文件已省略，请用 \`memory_search\` 检索`);
      break;
    }
    rows.push(row);
    usedChars += row.length + 1;
  }
  return [
    "",
    "## 专题记忆索引（`memory/*.md`，按需用 `memory_show` / `memory_search` 读取）",
    "```text",
    ...rows,
    "```",
  ];
}

export async function appendArchiveLines(
  homeDir: string,
  tag: "retired" | "readd-blocked" | "replaced" | "merged",
  lines: readonly string[],
  now = Date.now(),
  reason?: string,
): Promise<void> {
  const cleaned = lines.map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
  if (cleaned.length === 0) return;
  const archivePath = join(homeDir, "memory", "archive.md");
  const day = new Date(now).toISOString().slice(0, 10);
  const existing = await readFile(archivePath, "utf8").catch(() => "");
  const existingSet = new Set(splitContentLines(existing).map((l) => l.trim()));
  const label = reason ? `${tag} (${reason}) ${day}` : `${tag} ${day}`;
  const block = cleaned
    .map((l) => `${l} · ${label}`)
    .filter((l) => !existingSet.has(l.trim()));
  if (block.length === 0) return;
  const header = existing.trim() ? `${existing.trimEnd()}\n` : "# 归档记忆（不自动注入上下文）\n\n";
  await writeAtomicText(archivePath, `${header}${block.join("\n")}\n`);
}

function collapseOneLine(text: string): string {
  return text.replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
}

export async function appendJournalEntry(
  homeDir: string,
  item: BotDispatchItem,
  now = Date.now(),
): Promise<boolean> {
  if (item.status !== "completed" && item.status !== "failed") return false;
  const iso = new Date(now).toISOString();
  const ym = iso.slice(0, 7);
  const day = iso.slice(0, 10);
  const journalPath = join(homeDir, "memory", "journal", `${ym}.md`);
  const existing = await readFile(journalPath, "utf8").catch(() => "");
  if (existing.includes(`[${item.id}]`)) return false;
  const branchPart = item.branch ? ` (${collapseOneLine(item.branch)})` : "";
  const summaryPart = item.summary ? ` | ${collapseOneLine(item.summary).slice(0, 220)}` : "";
  const entry = `- ${day} | [${item.id}] | ${item.status} | ${collapseOneLine(item.title)} | ${item.repoPath}${branchPart}${summaryPart}`;
  const prefix = existing.trim() ? `${existing.trimEnd()}\n` : `# ${ym} 任务完成日志\n\n`;
  await writeAtomicText(journalPath, `${prefix}${entry}\n`);
  return true;
}

export async function searchBotMemory(
  homeDir: string,
  query: string,
  options?: { includeArchive?: boolean; limit?: number },
): Promise<{ hits: Array<{ file: string; line: number; text: string }>; text: string }> {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (terms.length === 0) {
    throw new Error("缺少检索关键词");
  }
  const limit = Math.max(1, Math.min(100, options?.limit ?? 30));
  const candidates: Array<{ rel: string; abs: string }> = [
    { rel: "MEMORY.md", abs: join(homeDir, "MEMORY.md") },
  ];

  const memDir = join(homeDir, "memory");
  const topicEntries = await readdir(memDir, { withFileTypes: true }).catch(() => []);
  for (const d of topicEntries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!d.isFile() || !d.name.endsWith(".md")) continue;
    if (!options?.includeArchive && d.name.toLowerCase() === "archive.md") continue;
    candidates.push({ rel: `memory/${d.name}`, abs: join(memDir, d.name) });
  }

  const journalDir = join(memDir, "journal");
  const journalEntries = await readdir(journalDir, { withFileTypes: true }).catch(() => []);
  for (const d of journalEntries.sort((a, b) => b.name.localeCompare(a.name))) {
    if (!d.isFile() || !d.name.endsWith(".md")) continue;
    candidates.push({ rel: `memory/journal/${d.name}`, abs: join(journalDir, d.name) });
  }

  const exactHits: Array<{ file: string; line: number; text: string }> = [];
  const partialHits: Array<{ file: string; line: number; text: string; score: number }> = [];
  const fuzzyHits: Array<{ file: string; line: number; text: string; score: number }> = [];
  const queryGrams = extractGrams(normalizeMemoryFact(query));

  for (const file of candidates) {
    const raw = await readFile(file.abs, "utf8").catch(() => "");
    if (!raw) continue;
    const lines = splitContentLines(raw);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx]!;
      const lower = line.toLowerCase();
      let matched = 0;
      for (const term of terms) {
        if (lower.includes(term)) matched += 1;
      }
      if (matched === terms.length) {
        exactHits.push({ file: file.rel, line: idx + 1, text: line.trim().slice(0, 300) });
      } else if (terms.length > 1 && matched > 0) {
        partialHits.push({ file: file.rel, line: idx + 1, text: line.trim().slice(0, 300), score: matched });
      } else if (queryGrams.size >= 2) {
        const lineGrams = extractGrams(normalizeMemoryFact(line));
        let overlap = 0;
        for (const g of queryGrams) {
          if (lineGrams.has(g)) overlap += 1;
        }
        if (overlap >= 2 && overlap / queryGrams.size >= 0.25) {
          fuzzyHits.push({ file: file.rel, line: idx + 1, text: line.trim().slice(0, 300), score: overlap });
        }
      }
    }
  }

  const hits =
    exactHits.length > 0
      ? exactHits.slice(0, limit)
      : partialHits.length > 0
        ? partialHits
            .sort((a, b) => b.score - a.score)
            .slice(0, limit)
            .map(({ file, line, text }) => ({ file, line, text }))
        : fuzzyHits
            .sort((a, b) => b.score - a.score)
            .slice(0, limit)
            .map(({ file, line, text }) => ({ file, line, text }));

  const text =
    hits.length > 0
      ? hits.map((h) => `${h.file}:${h.line}: ${h.text}`).join("\n")
      : `未在 MEMORY.md、专题或任务日志中找到与 "${query.trim()}" 相关的记录`;
  return { hits, text };
}

export function buildTurnContextDelta(
  prev: BotDeliveredBaseline,
  next: {
    soul: string;
    memory: string;
    topics: readonly BotTopicSummary[];
    allowApprovalDelegation: boolean;
  },
): string | null {
  const sections: string[] = [];

  if (prev.allowApprovalDelegation !== next.allowApprovalDelegation) {
    sections.push(
      next.allowApprovalDelegation
        ? "- 权限代批策略已更新：已开启审批委托，结合任务上下文调用 resolve_approval 处理工人请求，或交给用户决定。"
        : "- 权限代批策略已更新：已关闭自动代批，审批须由用户本人确认。",
    );
  }

  if (prev.soul.trim() !== next.soul.trim()) {
    sections.push(
      "- SOUL.md 已在外部更新为：",
      "```text",
      next.soul.trim().slice(0, 4_000) || "(empty)",
      "```",
    );
  }

  const prevMemLines = splitContentLines(prev.memory).map((l) => l.trim()).filter(Boolean);
  const nextMemLines = splitContentLines(next.memory).map((l) => l.trim()).filter(Boolean);
  const prevSet = new Set(prevMemLines);
  const nextSet = new Set(nextMemLines);
  const addedMem = nextMemLines.filter((l) => !prevSet.has(l));
  const removedMem = prevMemLines.filter((l) => !nextSet.has(l));
  if (addedMem.length > 0 || removedMem.length > 0) {
    sections.push("- MEMORY.md 在外部发生了变更：");
    if (addedMem.length > 0) {
      sections.push("  新增记录：");
      for (const l of addedMem.slice(0, 25)) sections.push(`  + ${l}`);
    }
    if (removedMem.length > 0) {
      sections.push("  已移除记录：");
      for (const l of removedMem.slice(0, 25)) sections.push(`  - ${l}`);
    }
  }

  const nextSha: Record<string, string> = Object.fromEntries(next.topics.map((t) => [t.fileName, t.sha256]));
  const changedTopics: string[] = [];
  for (const t of next.topics) {
    if (!prev.topicsSha[t.fileName]) changedTopics.push(`新增 memory/${t.fileName}`);
    else if (prev.topicsSha[t.fileName] !== t.sha256) changedTopics.push(`更新 memory/${t.fileName}`);
  }
  for (const oldFile of Object.keys(prev.topicsSha)) {
    if (!nextSha[oldFile]) changedTopics.push(`移除 memory/${oldFile}`);
  }
  if (changedTopics.length > 0) {
    sections.push(`- 专题记忆文件变更：${changedTopics.join("，")}（可按需用 memory_show 或 memory_search 检索）`);
  }

  if (sections.length === 0) return null;
  return ["[Orbis Bot 上下文更新]", ...sections, "[上下文更新结束]"].join("\n");
}

export async function writeAtomicText(path: string, content: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, content, { mode });
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmp, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (
        process.platform === "win32" &&
        (code === "EPERM" || code === "EBUSY" || code === "EACCES") &&
        attempt < 5
      ) {
        await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
        continue;
      }
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}
