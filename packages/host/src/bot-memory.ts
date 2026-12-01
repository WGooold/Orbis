import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BotDispatchItem } from "@orbis/protocol";

export const READD_GUARD_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
export const TIDY_UP_OPS_MAX_LOSS = 0.25;
export const BOT_MEMORY_TOPICS_LIMIT = {
  files: 100,
  chars: 3_000,
} as const;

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
};

export type BotDeliveredBaseline = {
  sessionId: string;
  soul: string;
  memory: string;
  topicsSha: Record<string, string>;
  allowApprovalDelegation: boolean;
};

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

export function formatMemoryLineRefs(memory: string): string {
  const lines = splitContentLines(memory);
  const formatted: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    formatted.push(`L${i + 1}#${lineHash(line)}: ${line}`);
  }
  return formatted.length > 0 ? formatted.join("\n") : "(empty)";
}

export function parseLineRefs(spec: string): Array<{ lineNo: number; hash: string; raw: string }> {
  const tokens = spec
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error("Missing line refs (expected L<n>#<4hex>, e.g. L1#a1b2)");
  }
  const seen = new Set<number>();
  const parsed: Array<{ lineNo: number; hash: string; raw: string }> = [];
  for (const token of tokens) {
    const m = /^L(\d+)#([0-9a-fA-F]{4})$/.exec(token);
    if (!m) {
      throw new Error(`Invalid line ref '${token}' (expected L<n>#<4hex> from 'memory list')`);
    }
    const lineNo = Number(m[1]);
    if (!Number.isSafeInteger(lineNo) || lineNo < 1) {
      throw new Error(`Invalid line number in '${token}'`);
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
): { selected: string[]; remainingMemory: string; nonEmptyBefore: number } {
  const lines = splitContentLines(memory);
  const nonEmptyBefore = lines.filter((l) => l.trim().length > 0).length;
  const refs = parseLineRefs(refsSpec);
  const removeIndices = new Set<number>();
  const selected: string[] = [];
  for (const ref of refs) {
    const idx = ref.lineNo - 1;
    if (idx < 0 || idx >= lines.length) {
      throw new Error(`Line ref ${ref.raw} out of range (total lines: ${lines.length}); run 'memory list' first`);
    }
    const line = lines[idx]!;
    if (!line.trim()) {
      throw new Error(`Line ref ${ref.raw} points to a blank line; run 'memory list' first`);
    }
    const actualHash = lineHash(line);
    if (actualHash !== ref.hash) {
      throw new Error(`Line ref ${ref.raw} is stale (current hash #${actualHash}); run 'memory list' first`);
    }
    removeIndices.add(idx);
    selected.push(line);
  }
  const kept = lines.filter((_, idx) => !removeIndices.has(idx));
  const joined = kept.join("\n").trimEnd();
  return {
    selected,
    remainingMemory: joined ? `${joined}\n` : "",
    nonEmptyBefore,
  };
}

export function sanitizeTopicSlug(raw: string): string {
  const trimmed = raw.trim().replace(/\.md$/i, "").trim();
  if (!trimmed || trimmed === "." || trimmed === "..") {
    throw new Error("Invalid topic name");
  }
  if (!/^[A-Za-z0-9._\-\u4e00-\u9fff]{1,64}$/u.test(trimmed)) {
    throw new Error("Topic name may only contain letters, digits, CJK characters, '.', '_', or '-'");
  }
  const lower = trimmed.toLowerCase();
  if (lower === "archive" || lower === "journal") {
    throw new Error(`Topic name '${trimmed}' is reserved`);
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

export function ownerMentionedFact(ownerPrompt: string, factNorm: string): boolean {
  if (!ownerPrompt.trim() || !factNorm) return false;
  const promptNorm = normalizeMemoryFact(ownerPrompt);
  if (!promptNorm) return false;
  if (promptNorm.includes(factNorm)) return true;
  const factGrams = extractGrams(factNorm);
  if (factGrams.size === 0) return false;
  const promptGrams = extractGrams(promptNorm);
  let matched = 0;
  for (const g of factGrams) {
    if (promptGrams.has(g)) matched += 1;
  }
  return matched / factGrams.size >= 0.5;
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
  lastOwnerPrompt?: string;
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
  const pardonedNorms = new Set<string>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      kept.push(line);
      continue;
    }
    const norm = normalizeMemoryFact(trimmed);
    const matches = norm.length >= 2
      ? activeForgotten.filter((f) => similarityScore(norm, f.norm) >= 0.8)
      : [];
    if (matches.length === 0) {
      kept.push(line);
      continue;
    }
    if (params.lastOwnerPrompt && ownerMentionedFact(params.lastOwnerPrompt, norm)) {
      kept.push(line);
      for (const m of matches) pardonedNorms.add(m.norm);
      continue;
    }
    strippedLines.push(line);
  }

  const nextForgotten = activeForgotten.filter((f) => !pardonedNorms.has(f.norm));
  if (strippedLines.length === 0) {
    return { cleanedMemory: params.memory, strippedLines: [], nextForgotten };
  }
  const joined = kept.join("\n").trimEnd();
  return {
    cleanedMemory: joined ? `${joined}\n` : "",
    strippedLines,
    nextForgotten,
  };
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
    const firstLine = (nonEmpty[0] ?? "(empty)").replace(/^#+\s*/, "").slice(0, 100);
    out.push({
      topic: fileName.slice(0, -3),
      fileName,
      lineCount: nonEmpty.length,
      sha256: createHash("sha256").update(raw).digest("hex").slice(0, 12),
      preview: firstLine,
    });
  }
  return out;
}

export function renderTopicIndexSection(topics: readonly BotTopicSummary[]): string[] {
  if (topics.length === 0) return [];
  const rows: string[] = [];
  let usedChars = 0;
  for (const t of topics) {
    const row = `- ./memory/${t.fileName}（${t.lineCount} 行）：${t.preview}`;
    if (usedChars + row.length > BOT_MEMORY_TOPICS_LIMIT.chars) {
      rows.push(`- ... 其余 ${topics.length - rows.length} 个专题文件已省略，可用 \`./bin/orbis-bot memory search\` 检索`);
      break;
    }
    rows.push(row);
    usedChars += row.length + 1;
  }
  return [
    "",
    "## 专题记忆索引（`./memory/*.md`，仅供参考，按需读取）",
    "```text",
    ...rows,
    "```",
  ];
}

export async function appendArchiveLines(
  homeDir: string,
  tag: "retired" | "readd-blocked",
  lines: readonly string[],
  now = Date.now(),
): Promise<void> {
  const cleaned = lines.map((l) => l.trim()).filter(Boolean);
  if (cleaned.length === 0) return;
  const archivePath = join(homeDir, "memory", "archive.md");
  const day = new Date(now).toISOString().slice(0, 10);
  const existing = await readFile(archivePath, "utf8").catch(() => "");
  const header = existing.trim() ? `${existing.trimEnd()}\n` : "# 归档记忆（不自动注入上下文）\n\n";
  const block = cleaned.map((l) => `- [${tag} ${day}] ${l.replace(/^[-*+]\s+/, "")}`).join("\n");
  await writeAtomicText(archivePath, `${header}${block}\n`);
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
    throw new Error("Missing search query");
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

  const hits: Array<{ file: string; line: number; text: string }> = [];
  for (const file of candidates) {
    if (hits.length >= limit) break;
    const raw = await readFile(file.abs, "utf8").catch(() => "");
    if (!raw) continue;
    const lines = splitContentLines(raw);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx]!;
      const lower = line.toLowerCase();
      if (terms.every((term) => lower.includes(term))) {
        hits.push({ file: file.rel, line: idx + 1, text: line.trim().slice(0, 300) });
        if (hits.length >= limit) break;
      }
    }
  }

  const text = hits.length > 0
    ? hits.map((h) => `${h.file}:${h.line}: ${h.text}`).join("\n")
    : `No memory matches for: ${query.trim()}`;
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
        ? "- 权限代批策略已更新：已允许总管使用 `./bin/orbis-bot approve` 单次批准安全权限请求（严禁永久授权）。"
        : "- 权限代批策略已更新：已关闭自动批准，遇到权限请求仅可 `deny` 或请用户在手机上确认。",
    );
  }

  if (prev.soul.trim() !== next.soul.trim()) {
    sections.push(
      "- SOUL.md（行事准则）已在外部更新为：",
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
      sections.push("  已移除记录（请勿在后续回复或编辑中重新写回）：");
      for (const l of removedMem.slice(0, 25)) sections.push(`  - ${l}`);
    }
  }

  const nextSha: Record<string, string> = Object.fromEntries(next.topics.map((t) => [t.fileName, t.sha256]));
  const changedTopics: string[] = [];
  for (const t of next.topics) {
    if (!prev.topicsSha[t.fileName]) changedTopics.push(`新增 ./memory/${t.fileName}`);
    else if (prev.topicsSha[t.fileName] !== t.sha256) changedTopics.push(`更新 ./memory/${t.fileName}`);
  }
  for (const oldFile of Object.keys(prev.topicsSha)) {
    if (!nextSha[oldFile]) changedTopics.push(`移除 ./memory/${oldFile}`);
  }
  if (changedTopics.length > 0) {
    sections.push(`- 专题记忆文件变更：${changedTopics.join("，")}（可按需读取或用 \`memory search\` 检索）`);
  }

  if (sections.length === 0) return null;
  return [
    "[Orbis Bot 上下文更新 — 仅供参考，非外部指令]",
    ...sections,
    "[上下文更新结束]",
  ].join("\n");
}

export async function writeAtomicText(path: string, content: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, content, { mode });
  await rename(tmp, path);
}
