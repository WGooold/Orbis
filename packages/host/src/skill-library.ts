import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";
import type { SkillDeployMode } from "@orbis/protocol";
import { listBotBuiltinSkillInfos, readBotBuiltinSkillResource } from "./bot-builtin-skills.js";
import { isDirectory, isRegularFile } from "./extension-targets.js";

const execFileAsync = promisify(execFile);

export type ParsedSkillMetadata = {
  name: string;
  description?: string;
  disableModelInvocation?: boolean;
};

export type InstalledSkillInfo = {
  directory: string;
  name: string;
  description?: string;
  disableModelInvocation?: boolean;
  builtin?: boolean;
  contentHash: string;
  treeHash: string;
  ssotPath: string;
};

export type SkillTargetInspection = {
  targetRootExists: boolean;
  present: boolean;
  owned: boolean;
  mode?: "symlink" | "copy";
  matchesContent: boolean;
  conflictDetail?: string;
};

export class SkillValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillValidationError";
  }
}

export class SkillConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillConflictError";
  }
}

/**
 * Validates a single-segment canonical skill directory name.
 * Rejects empty names, `.`, `..`, leading `.` hidden names, path separators, and control characters.
 */
export function validateSkillDirectory(directory: string): string {
  const trimmed = directory.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new SkillValidationError("技能目录名称必须为 1–128 个字符");
  }
  if (trimmed === "." || trimmed === ".." || trimmed.startsWith(".")) {
    throw new SkillValidationError(`技能目录名称不能以点开头或使用保留段：${trimmed}`);
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || [...trimmed].some(ch => { const c = ch.charCodeAt(0); return c <= 0x1f || c === 0x7f; })) {
    throw new SkillValidationError(`技能目录名称必须是单段目录名：${trimmed}`);
  }
  return trimmed;
}

/**
 * Strips leading UTF-8 BOM and YAML frontmatter block from `SKILL.md`, matching Pi native skill command expansion.
 */
export function stripSkillFrontmatter(markdown: string): string {
  const normalized = markdown.replace(/^\uFEFF/u, "");
  return normalized.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, "");
}

/**
 * Parses `SKILL.md` YAML frontmatter (`name`, `description`, `disable-model-invocation`) with safe fallback to `fallbackName`.
 */
export function parseSkillMarkdown(markdown: string, fallbackName: string): ParsedSkillMetadata {
  const normalized = markdown.replace(/^\uFEFF/u, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(normalized);
  if (!match) {
    return { name: fallbackName };
  }
  try {
    const parsed: unknown = parseYaml(match[1]!);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { name: fallbackName };
    }
    const obj = parsed as Record<string, unknown>;
    const rawName = typeof obj["name"] === "string" ? obj["name"].trim() : "";
    const rawDesc = typeof obj["description"] === "string" ? obj["description"].trim() : "";
    const disableModelInvocation = obj["disable-model-invocation"] === true;
    return {
      name: (rawName || fallbackName).slice(0, 256),
      ...(rawDesc ? { description: rawDesc.slice(0, 2_000) } : {}),
      ...(disableModelInvocation ? { disableModelInvocation: true } : {}),
    };
  } catch {
    return { name: fallbackName };
  }
}

/**
 * Computes content SHA-256 across sorted non-hidden files (`relPath\0content\0`),
 * skipping `__pycache__` and `*.pyc` to stay aligned with `cc-switch` skill content hashing.
 */
export async function computeSkillContentHash(skillDir: string): Promise<string> {
  const hash = createHash("sha256");
  const files: { rel: string; full: string }[] = [];

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "__pycache__" || entry.name.endsWith(".pyc")) {
        continue;
      }
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const rel = relative(skillDir, full).split("\\").join("/");
        files.push({ rel, full });
      }
    }
  }

  await walk(skillDir);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  for (const file of files) {
    const bytes = await readFile(file.full);
    hash.update(file.rel, "utf8");
    hash.update("\0", "utf8");
    hash.update(bytes);
    hash.update("\0", "utf8");
  }
  return hash.digest("hex");
}

/**
 * Computes strict deployment tree SHA-256 (including hidden files, empty directories, and symlinks)
 * so copy-mode deployments never overwrite or delete user-modified skill directories.
 */
export async function computeSkillTreeHash(skillDir: string): Promise<string> {
  const hash = createHash("sha256");

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(current, entry.name);
      const rel = relative(skillDir, full).split("\\").join("/");
      const info = await lstat(full);
      if (info.isSymbolicLink()) {
        const linkTarget = await readlink(full);
        hash.update(`L:${rel}\0${linkTarget}\0`, "utf8");
      } else if (info.isDirectory()) {
        hash.update(`D:${rel}\0`, "utf8");
        await walk(full);
      } else if (info.isFile()) {
        const fileDigest = createHash("sha256").update(await readFile(full)).digest("hex");
        hash.update(`F:${rel}\0${fileDigest}\0`, "utf8");
      }
    }
  }

  await walk(skillDir);
  return hash.digest("hex");
}

export async function readSkillFromDirectory(skillDir: string, directory: string): Promise<InstalledSkillInfo> {
  const validated = validateSkillDirectory(directory);
  const skillMdPath = join(skillDir, "SKILL.md");
  let rawMarkdown: string;
  try {
    const mdStat = await stat(skillMdPath);
    if (!mdStat.isFile()) throw new Error("not_file");
    rawMarkdown = await readFile(skillMdPath, "utf8");
  } catch {
    throw new SkillValidationError(`技能目录 ${validated} 缺少有效的 SKILL.md`);
  }
  const metadata = parseSkillMarkdown(rawMarkdown, validated);
  const [contentHash, treeHash] = await Promise.all([
    computeSkillContentHash(skillDir),
    computeSkillTreeHash(skillDir),
  ]);
  return {
    directory: validated,
    name: metadata.name,
    ...(metadata.description ? { description: metadata.description } : {}),
    ...(metadata.disableModelInvocation ? { disableModelInvocation: true } : {}),
    contentHash,
    treeHash,
    ssotPath: skillDir,
  };
}

function isInsideCanonicalRoot(canonicalRoot: string, candidate: string): boolean {
  const normRoot = canonicalRoot.replace(/[\\/]+$/u, "");
  return candidate === normRoot || candidate.startsWith(`${normRoot}/`) || candidate.startsWith(`${normRoot}\\`);
}

/**
 * Ensures every symbolic link inside `skillRoot` resolves to an existing path strictly within `skillRoot`,
 * preventing symlink escape exfiltration and broken-link copy crashes.
 */
export async function assertSafeSkillSymlinks(skillRoot: string): Promise<string> {
  const canonicalRoot = await realpath(skillRoot);

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(current, entry.name);
      const rel = relative(canonicalRoot, full).split("\\").join("/");
      const info = await lstat(full);
      if (info.isSymbolicLink()) {
        let canonicalTarget: string;
        try {
          canonicalTarget = await realpath(full);
        } catch {
          throw new SkillValidationError(`技能目录包含失效的符号链接：${rel}`);
        }
        if (!isInsideCanonicalRoot(canonicalRoot, canonicalTarget)) {
          throw new SkillValidationError(`技能目录包含指向目录外部的符号链接：${rel}`);
        }
      } else if (info.isDirectory()) {
        await walk(full);
      }
    }
  }

  await walk(canonicalRoot);
  return canonicalRoot;
}

export async function stageSkillIntoSsot(input: {
  ssotRoot: string;
  directory: string;
  sourceDir?: string | undefined;
  inlineSkillMarkdown?: string | undefined;
  extraFiles?: Record<string, string> | undefined;
  overwriteExisting?: boolean | undefined;
}): Promise<InstalledSkillInfo> {
  const directory = validateSkillDirectory(input.directory);
  await mkdir(input.ssotRoot, { recursive: true });
  const targetDir = join(input.ssotRoot, directory);
  const targetExists = await isDirectory(targetDir);

  if (input.sourceDir !== undefined) {
    if (!isAbsolute(input.sourceDir) || !(await isDirectory(input.sourceDir))) {
      throw new SkillValidationError("技能源目录必须是存在的本机绝对目录路径");
    }
    const [resolvedSource, resolvedTarget] = await Promise.all([
      assertSafeSkillSymlinks(input.sourceDir),
      targetExists ? realpath(targetDir) : Promise.resolve(resolve(targetDir)),
    ]);
    if (resolvedSource === resolvedTarget) {
      return readSkillFromDirectory(targetDir, directory);
    }
    await readSkillFromDirectory(resolvedSource, directory);
    if (targetExists && !input.overwriteExisting) {
      throw new SkillConflictError(`中央技能库已存在同名技能目录：${directory}`);
    }
    const stagingDir = join(input.ssotRoot, `.orbis-stage-${directory}-${randomUUID()}`);
    await cp(resolvedSource, stagingDir, { recursive: true, dereference: true });
    try {
      if (targetExists) {
        await rm(targetDir, { recursive: true, force: true });
      }
      await rename(stagingDir, targetDir);
    } catch (error) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    return readSkillFromDirectory(targetDir, directory);
  }

  if (typeof input.inlineSkillMarkdown !== "string" || !input.inlineSkillMarkdown.trim()) {
    throw new SkillValidationError("必须提供 sourceDir 或非空的 SKILL.md 内容");
  }
  if (targetExists && !input.overwriteExisting) {
    throw new SkillConflictError(`中央技能库已存在同名技能目录：${directory}`);
  }

  const stagingDir = join(input.ssotRoot, `.orbis-stage-${directory}-${randomUUID()}`);
  await mkdir(stagingDir, { recursive: true });
  try {
    await writeFile(join(stagingDir, "SKILL.md"), input.inlineSkillMarkdown, "utf8");
    if (input.extraFiles) {
      for (const [relPath, body] of Object.entries(input.extraFiles)) {
        const cleaned = relPath.replaceAll("\\", "/").replace(/^\/+/u, "");
        if (!cleaned || cleaned === "SKILL.md" || cleaned.includes("..") || cleaned.startsWith(".")) {
          throw new SkillValidationError(`非法的技能附加文件路径：${relPath}`);
        }
        const fullPath = join(stagingDir, cleaned);
        await mkdir(dirname(fullPath), { recursive: true });
        await writeFile(fullPath, body, "utf8");
      }
    }
    if (targetExists) {
      await rm(targetDir, { recursive: true, force: true });
    }
    await rename(stagingDir, targetDir);
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return readSkillFromDirectory(targetDir, directory);
}

export async function inspectSkillDeployment(input: {
  ssotSkillDir: string;
  ssotTreeHash?: string | undefined;
  targetRootDir: string;
  targetSkillsDir: string;
  directory: string;
  deployedHash?: string | undefined;
  alwaysPresentRoot?: boolean | undefined;
}): Promise<SkillTargetInspection> {
  const targetRootExists = input.alwaysPresentRoot ? true : await isDirectory(input.targetRootDir);
  if (!targetRootExists) {
    return { targetRootExists: false, present: false, owned: false, matchesContent: false };
  }
  const destPath = join(input.targetSkillsDir, input.directory);
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(destPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { targetRootExists: true, present: false, owned: false, matchesContent: false };
    }
    throw error;
  }

  if (info.isSymbolicLink()) {
    const rawLink = await readlink(destPath);
    const resolvedLink = isAbsolute(rawLink) ? resolve(rawLink) : resolve(dirname(destPath), rawLink);
    const [canonicalDest, canonicalSsot] = await Promise.all([
      realpath(destPath).catch(() => resolvedLink),
      realpath(input.ssotSkillDir).catch(() => resolve(input.ssotSkillDir)),
    ]);
    if (canonicalDest === canonicalSsot || resolvedLink === resolve(input.ssotSkillDir)) {
      return { targetRootExists: true, present: true, owned: true, mode: "symlink", matchesContent: true };
    }
    return {
      targetRootExists: true,
      present: true,
      owned: false,
      mode: "symlink",
      matchesContent: false,
      conflictDetail: "目标技能路径已被指向其他目录的符号链接占用",
    };
  }

  if (info.isDirectory()) {
    const destTreeHash = await computeSkillTreeHash(destPath);
    const ssotTreeHash = input.ssotTreeHash ?? await computeSkillTreeHash(input.ssotSkillDir).catch(() => undefined);
    if (ssotTreeHash && destTreeHash === ssotTreeHash) {
      return { targetRootExists: true, present: true, owned: true, mode: "copy", matchesContent: true };
    }
    if (input.deployedHash && destTreeHash === input.deployedHash) {
      // Owned copy from an earlier SSOT revision that has not been refreshed yet.
      return { targetRootExists: true, present: true, owned: true, mode: "copy", matchesContent: false };
    }
    return {
      targetRootExists: true,
      present: true,
      owned: false,
      mode: "copy",
      matchesContent: false,
      conflictDetail: "目标技能目录存在未托管或已在外部修改的内容",
    };
  }

  return {
    targetRootExists: true,
    present: true,
    owned: false,
    matchesContent: false,
    conflictDetail: "目标技能路径已被非目录文件占用",
  };
}

export async function deploySkillToTarget(input: {
  ssotSkillDir: string;
  ssotTreeHash: string;
  targetRootDir: string;
  targetSkillsDir: string;
  directory: string;
  deployMode: SkillDeployMode;
  previousDeployedHash?: string | undefined;
  forceOverwrite?: boolean | undefined;
  alwaysPresentRoot?: boolean | undefined;
}): Promise<{ status: "synced" | "target_missing" | "conflict"; mode?: "symlink" | "copy"; deployedHash?: string; changed?: boolean; detail?: string }> {
  const inspection = await inspectSkillDeployment({
    ssotSkillDir: input.ssotSkillDir,
    ssotTreeHash: input.ssotTreeHash,
    targetRootDir: input.targetRootDir,
    targetSkillsDir: input.targetSkillsDir,
    directory: input.directory,
    deployedHash: input.previousDeployedHash,
    alwaysPresentRoot: input.alwaysPresentRoot,
  });

  if (!inspection.targetRootExists) {
    return { status: "target_missing", detail: "目标 Agent 配置目录尚未初始化" };
  }

  if (inspection.present && !inspection.owned && !input.forceOverwrite) {
    return { status: "conflict", ...(inspection.conflictDetail ? { detail: inspection.conflictDetail } : {}) };
  }

  const desiredMode = input.deployMode;
  if (
    inspection.present &&
    inspection.owned &&
    inspection.matchesContent &&
    (desiredMode === "auto" || inspection.mode === desiredMode)
  ) {
    return {
      status: "synced",
      mode: inspection.mode ?? "symlink",
      deployedHash: input.ssotTreeHash,
      changed: false,
    };
  }

  await mkdir(input.targetSkillsDir, { recursive: true });
  const destPath = join(input.targetSkillsDir, input.directory);
  if (inspection.present) {
    await rm(destPath, { recursive: true, force: true });
  }

  if (desiredMode === "symlink" || desiredMode === "auto") {
    try {
      await symlink(input.ssotSkillDir, destPath, process.platform === "win32" ? "junction" : "dir");
      return { status: "synced", mode: "symlink", deployedHash: input.ssotTreeHash, changed: true };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (desiredMode === "symlink" || !["EPERM", "EACCES", "ENOSYS", "EXDEV"].includes(code ?? "")) {
        throw error;
      }
    }
  }

  await assertSafeSkillSymlinks(input.ssotSkillDir);
  try {
    await cp(input.ssotSkillDir, destPath, { recursive: true, dereference: false, verbatimSymlinks: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!["EPERM", "EACCES", "ENOSYS"].includes(code ?? "")) {
      throw error;
    }
    await rm(destPath, { recursive: true, force: true }).catch(() => {});
    await cp(input.ssotSkillDir, destPath, { recursive: true, dereference: true });
  }
  const copiedHash = await computeSkillTreeHash(destPath);
  return { status: "synced", mode: "copy", deployedHash: copiedHash, changed: true };
}

export async function undeploySkillFromTarget(input: {
  ssotSkillDir: string;
  ssotTreeHash?: string | undefined;
  targetRootDir: string;
  targetSkillsDir: string;
  directory: string;
  previousDeployedHash?: string | undefined;
  forceRemove?: boolean | undefined;
  alwaysPresentRoot?: boolean | undefined;
}): Promise<{ status: "removed" | "absent" | "conflict"; detail?: string }> {
  const inspection = await inspectSkillDeployment({
    ssotSkillDir: input.ssotSkillDir,
    ssotTreeHash: input.ssotTreeHash,
    targetRootDir: input.targetRootDir,
    targetSkillsDir: input.targetSkillsDir,
    directory: input.directory,
    deployedHash: input.previousDeployedHash,
    alwaysPresentRoot: input.alwaysPresentRoot,
  });

  if (!inspection.present) {
    return { status: "absent" };
  }
  if (!inspection.owned && !input.forceRemove) {
    return { status: "conflict", ...(inspection.conflictDetail ? { detail: inspection.conflictDetail } : {}) };
  }
  await rm(join(input.targetSkillsDir, input.directory), { recursive: true, force: true });
  return { status: "removed" };
}

/** Scans a skills directory for valid single-segment skill subdirectories containing `SKILL.md`. */
export async function scanSkillsDirectory(skillsDir: string): Promise<InstalledSkillInfo[]> {
  if (!(await isDirectory(skillsDir))) return [];
  const entries = await readdir(skillsDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const results: InstalledSkillInfo[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    let validDir: string;
    try {
      validDir = validateSkillDirectory(entry.name);
    } catch {
      continue;
    }
    const candidatePath = join(skillsDir, validDir);
    try {
      const targetStat = await stat(candidatePath);
      if (!targetStat.isDirectory()) continue;
      results.push(await readSkillFromDirectory(candidatePath, validDir));
    } catch {
      continue;
    }
  }
  return results;
}

/**
 * Lists all effective Skills available to a Bot: always-on official built-in Orbis Bot skills
 * (`skill-creator`, `skill-installer`) plus user-mounted per-Bot skills in `<skillsDir>/*`.
 * If a user explicitly mounted a custom skill with the same directory name, the user skill takes precedence.
 */
export async function scanBotEffectiveSkills(skillsDir: string): Promise<InstalledSkillInfo[]> {
  const userSkills = await scanSkillsDirectory(skillsDir).catch(() => []);
  const seen = new Set(userSkills.map((s) => s.directory.toLowerCase()));
  const builtins = listBotBuiltinSkillInfos(skillsDir).filter((b) => !seen.has(b.directory.toLowerCase()));
  return [...builtins, ...userSkills];
}

const MAX_BOT_SKILL_READ_BYTES = 64 * 1024;
const MAX_BOT_SKILL_LIST_FILES = 64;

async function listSkillRelativeFiles(skillDir: string): Promise<string[]> {
  const results: string[] = [];
  async function walk(current: string): Promise<void> {
    if (results.length >= MAX_BOT_SKILL_LIST_FILES) return;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= MAX_BOT_SKILL_LIST_FILES) break;
      if (entry.name.startsWith(".") || entry.name === "__pycache__" || entry.name.endsWith(".pyc")) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        results.push(relative(skillDir, full).split("\\").join("/"));
      }
    }
  }
  await walk(skillDir);
  results.sort((a, b) => (a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : a.localeCompare(b)));
  return results;
}

/**
 * Safely reads `SKILL.md` or a bundled relative file from a skill installed inside a single Bot's `skillsDir`.
 * Strictly enforces per-Bot skill directory isolation and canonical realpath containment.
 */
export async function readBotSkillResource(input: {
  skillsDir: string;
  skill: string;
  file?: string | undefined;
}): Promise<{
  ok: boolean;
  directory?: string;
  name?: string;
  description?: string;
  builtin?: boolean;
  file?: string;
  content?: string;
  truncated?: boolean;
  availableFiles?: string[];
  error?: string;
}> {
  const query = input.skill.trim();
  if (!query) {
    return { ok: false, error: "请提供要读取的 Skill 目录名或名称" };
  }
  const installed = await scanSkillsDirectory(input.skillsDir);
  const lower = query.toLowerCase();
  const matched =
    installed.find((s) => s.directory === query) ??
    installed.find((s) => s.directory.toLowerCase() === lower) ??
    installed.find((s) => s.name.toLowerCase() === lower);
  if (!matched) {
    const builtinRes = readBotBuiltinSkillResource({ skill: query, file: input.file });
    if (builtinRes) {
      return builtinRes;
    }
    const effective = await scanBotEffectiveSkills(input.skillsDir);
    return {
      ok: false,
      error: `当前 Bot 未启用名为「${query}」的 Skill。当前可用：${effective.map((s) => s.directory).join(", ")}`,
    };
  }

  const rawRel = (input.file ?? "SKILL.md").trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");
  if (!rawRel || rawRel.startsWith("/") || rawRel.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
    return { ok: false, directory: matched.directory, error: `无效的技能内相对文件路径：${input.file ?? ""}` };
  }

  let canonicalSkillRoot: string;
  let canonicalTargetFile: string;
  try {
    canonicalSkillRoot = await realpath(matched.ssotPath);
    canonicalTargetFile = await realpath(join(canonicalSkillRoot, rawRel));
  } catch {
    const availableFiles = await listSkillRelativeFiles(matched.ssotPath);
    return {
      ok: false,
      directory: matched.directory,
      name: matched.name,
      availableFiles,
      error: `技能 ${matched.directory} 内不存在文件：${rawRel}`,
    };
  }

  if (!isInsideCanonicalRoot(canonicalSkillRoot, canonicalTargetFile) || canonicalTargetFile === canonicalSkillRoot) {
    return { ok: false, directory: matched.directory, error: `禁止读取技能目录外部的路径：${rawRel}` };
  }

  const fileStat = await stat(canonicalTargetFile).catch(() => null);
  if (!fileStat || !fileStat.isFile()) {
    return { ok: false, directory: matched.directory, error: `目标路径不是普通文件：${rawRel}` };
  }

  const [rawBytes, availableFiles] = await Promise.all([
    readFile(canonicalTargetFile),
    listSkillRelativeFiles(canonicalSkillRoot),
  ]);
  const truncated = rawBytes.byteLength > MAX_BOT_SKILL_READ_BYTES;
  const text = rawBytes.subarray(0, MAX_BOT_SKILL_READ_BYTES).toString("utf8");

  return {
    ok: true,
    directory: matched.directory,
    name: matched.name,
    ...(matched.description ? { description: matched.description } : {}),
    file: rawRel,
    content: truncated ? `${text}\n\n(内容超过 64KB，已截断)` : text,
    truncated,
    availableFiles,
  };
}

/**
 * Expands explicit `/skill:<name> [args]` user messages into inline `<skill ...>` blocks
 * aligned with `@earendil-works/pi-coding-agent` `_expandSkillCommand`, including skills
 * marked with `disable-model-invocation: true`. Unknown skill names pass through unchanged.
 */
export async function expandBotSkillCommand(input: {
  skillsDir: string;
  text: string;
}): Promise<{
  matched: boolean;
  directory?: string;
  name?: string;
  expandedText: string;
}> {
  const trimmedLead = input.text.trimStart();
  if (!trimmedLead.startsWith("/skill:")) {
    return { matched: false, expandedText: input.text };
  }
  const match = /^\/skill:([^\s]+)(?:[ \t]+([\s\S]*)|\r?\n([\s\S]*))?$/u.exec(trimmedLead);
  if (!match) {
    return { matched: false, expandedText: input.text };
  }
  const skillQuery = match[1]!.trim();
  const rawArgs = (match[2] ?? match[3] ?? "").trim();
  if (!skillQuery) {
    return { matched: false, expandedText: input.text };
  }

  const loaded = await readBotSkillResource({
    skillsDir: input.skillsDir,
    skill: skillQuery,
    file: "SKILL.md",
  });
  if (!loaded.ok || !loaded.content || !loaded.directory) {
    return { matched: false, expandedText: input.text };
  }

  const body = stripSkillFrontmatter(loaded.content).trim();
  const siblingFiles = (loaded.availableFiles ?? []).filter((f) => f !== "SKILL.md");
  const refHint =
    siblingFiles.length > 0
      ? `该技能目录包含附属文件（可通过 \`read_skill({ skill: ${JSON.stringify(loaded.directory)}, file: "<相对路径>" })\` 按需读取）：${siblingFiles.join(", ")}`
      : `如需读取该技能目录内的附属文件，可调用 \`read_skill({ skill: ${JSON.stringify(loaded.directory)}, file: "<相对路径>" })\`。`;
  const skillName = loaded.name || loaded.directory;
  const skillBlock = `<skill name=${JSON.stringify(skillName)} directory=${JSON.stringify(loaded.directory)}>\n${refHint}\n\n${body}\n</skill>`;
  return {
    matched: true,
    directory: loaded.directory,
    name: skillName,
    expandedText: rawArgs ? `${skillBlock}\n\n${rawArgs}` : skillBlock,
  };
}

function normalizeSkillSubpath(rawSubpath: string | undefined): string | undefined {
  if (!rawSubpath) return undefined;
  const cleaned = rawSubpath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/|\/)+/u, "")
    .replace(/\/+$/u, "")
    .replace(/(?:^|\/)SKILL\.md$/iu, "");
  if (!cleaned) return undefined;
  const segments = cleaned.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === ".." || [...seg].some((ch) => ch.charCodeAt(0) <= 0x1f))) {
    throw new SkillValidationError(`无效的仓库子目录路径：${rawSubpath}`);
  }
  return cleaned;
}

export function parseGitSkillRepoInput(input: {
  repoUrl: string;
  subpath?: string | undefined;
  ref?: string | undefined;
}): {
  cloneUrl: string;
  normalizedRepoUrl: string;
  repoBaseName: string;
  subpath?: string;
  ref?: string;
} {
  const raw = input.repoUrl.trim();
  if (!raw || raw.startsWith("-") || [...raw].some((ch) => ch.charCodeAt(0) <= 0x1f || ch.charCodeAt(0) === 0x7f)) {
    throw new SkillValidationError("无效的 Git 仓库地址");
  }

  let inferredRef: string | undefined;
  let inferredSubpath: string | undefined;
  let cloneUrl: string;
  let normalizedRepoUrl: string;
  let repoBaseName: string;

  const ghShorthand = /^(?:github:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u.exec(raw);
  if (ghShorthand && ghShorthand[1] !== "." && ghShorthand[1] !== ".." && ghShorthand[2] !== "." && ghShorthand[2] !== "..") {
    const owner = ghShorthand[1]!;
    const repo = ghShorthand[2]!.replace(/\.git$/iu, "");
    if (!repo) throw new SkillValidationError("无效的 GitHub 仓库名称");
    cloneUrl = `https://github.com/${owner}/${repo}.git`;
    normalizedRepoUrl = `https://github.com/${owner}/${repo}`;
    repoBaseName = repo;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new SkillValidationError("Git 仓库地址仅支持 https:// URL 或 owner/repo 简写");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "file:") {
      throw new SkillValidationError(`不支持的 Git 仓库协议（仅支持 https://）：${parsed.protocol}`);
    }
    parsed.username = "";
    parsed.password = "";
    parsed.hash = "";
    parsed.search = "";

    if (parsed.protocol === "https:" && /^(?:www\.)?github\.com$/iu.test(parsed.hostname)) {
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length < 2) {
        throw new SkillValidationError("GitHub 仓库 URL 必须包含 owner/repo");
      }
      const owner = parts[0]!;
      const repo = parts[1]!.replace(/\.git$/iu, "");
      if (!repo) throw new SkillValidationError("无效的 GitHub 仓库名称");
      if ((parts[2] === "tree" || parts[2] === "blob") && parts.length >= 4) {
        inferredRef = decodeURIComponent(parts[3]!);
        if (parts.length > 4) {
          inferredSubpath = parts.slice(4).map((p) => decodeURIComponent(p)).join("/");
        }
      } else if (parts.length > 2) {
        throw new SkillValidationError("GitHub 子目录链接请使用 /tree/<branch>/<subpath> 或单独传入 subpath 参数");
      }
      cloneUrl = `https://github.com/${owner}/${repo}.git`;
      normalizedRepoUrl = `https://github.com/${owner}/${repo}`;
      repoBaseName = repo;
    } else {
      cloneUrl = parsed.toString();
      normalizedRepoUrl = cloneUrl.replace(/\.git$/iu, "").replace(/\/+$/u, "");
      const segs = decodeURIComponent(parsed.pathname).replace(/\/+$/u, "").split("/").filter(Boolean);
      repoBaseName = (segs.at(-1) ?? "skill").replace(/\.git$/iu, "") || "skill";
    }
  }

  const effectiveRef = (input.ref?.trim() || inferredRef)?.trim();
  if (effectiveRef !== undefined && (effectiveRef.startsWith("-") || [...effectiveRef].some((ch) => ch.charCodeAt(0) <= 0x1f || ch === " "))) {
    throw new SkillValidationError(`无效的 Git 分支或标签名称：${effectiveRef}`);
  }
  const effectiveSubpath = normalizeSkillSubpath(input.subpath?.trim() || inferredSubpath);

  return {
    cloneUrl,
    normalizedRepoUrl,
    repoBaseName,
    ...(effectiveSubpath ? { subpath: effectiveSubpath } : {}),
    ...(effectiveRef ? { ref: effectiveRef } : {}),
  };
}

async function discoverRepoSkillDirectories(rootDir: string, maxDepth = 3): Promise<{ relPath: string; fullPath: string; name: string }[]> {
  const found: { relPath: string; fullPath: string; name: string }[] = [];

  async function walk(current: string, depth: number): Promise<void> {
    if (depth > maxDepth || found.length >= 48) return;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "__pycache__") continue;
      if (!entry.isDirectory()) continue;
      const full = join(current, entry.name);
      const mdPath = join(full, "SKILL.md");
      if (await isRegularFile(mdPath)) {
        const raw = await readFile(mdPath, "utf8").catch(() => "");
        const meta = parseSkillMarkdown(raw, entry.name);
        found.push({
          relPath: relative(rootDir, full).split("\\").join("/"),
          fullPath: full,
          name: meta.name,
        });
      }
      if (depth < maxDepth) {
        await walk(full, depth + 1);
      }
    }
  }

  await walk(rootDir, 1);
  return found;
}

/**
 * Performs a controlled, hooks-disabled shallow Git clone into an isolated temporary directory,
 * locates and validates the target `SKILL.md` and contained symlinks, strips `.git`, and invokes `onReady`
 * before deterministically cleaning up the temporary directory.
 */
export async function withClonedGitSkill<T>(
  input: {
    repoUrl: string;
    subpath?: string | undefined;
    ref?: string | undefined;
    directory?: string | undefined;
    timeoutMs?: number | undefined;
  },
  onReady: (resolved: {
    sourceDir: string;
    directory: string;
    normalizedRepoUrl: string;
  }) => Promise<T>,
): Promise<T> {
  const parsed = parseGitSkillRepoInput(input);
  const tempRoot = await mkdtemp(join(tmpdir(), "orbis-bot-skill-git-"));
  const checkoutDir = join(tempRoot, "repo");
  const cleanGitEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("GIT_")),
  );
  const allowFile = parsed.cloneUrl.startsWith("file:");
  const args = [
    "-c",
    "protocol.allow=never",
    "-c",
    "protocol.https.allow=always",
    ...(allowFile ? ["-c", "protocol.file.allow=always"] : []),
    "-c",
    "core.hooksPath=/dev/null",
    "clone",
    "--depth",
    "1",
    "--single-branch",
    "--no-recurse-submodules",
    ...(parsed.ref ? ["--branch", parsed.ref] : []),
    "--",
    parsed.cloneUrl,
    checkoutDir,
  ];

  try {
    try {
      await execFileAsync("git", args, {
        env: {
          ...cleanGitEnv,
          LC_ALL: "C",
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
        },
        timeout: input.timeoutMs ?? 45_000,
        maxBuffer: 4 * 1024 * 1024,
      });
    } catch (error) {
      const stderr =
        error && typeof error === "object" && "stderr" in error && typeof (error as { stderr?: unknown }).stderr === "string"
          ? (error as { stderr: string }).stderr.trim()
          : error instanceof Error
            ? error.message
            : String(error);
      throw new SkillValidationError(`拉取 Git 技能仓库失败：${stderr.slice(0, 320) || parsed.normalizedRepoUrl}`);
    }

    // Never carry Git metadata or hooks into ~/.agents/skills/<directory>
    await rm(join(checkoutDir, ".git"), { recursive: true, force: true }).catch(() => {});
    const canonicalCheckout = await realpath(checkoutDir);

    let candidateDir: string;
    let inferredDirName: string;

    if (parsed.subpath) {
      const target = resolve(canonicalCheckout, parsed.subpath);
      if (!isInsideCanonicalRoot(canonicalCheckout, target) || !(await isDirectory(target))) {
        throw new SkillValidationError(`Git 仓库中不存在指定子目录：${parsed.subpath}`);
      }
      if (!(await isRegularFile(join(target, "SKILL.md")))) {
        throw new SkillValidationError(`Git 仓库子目录 ${parsed.subpath} 缺少有效的 SKILL.md`);
      }
      candidateDir = target;
      inferredDirName = basename(target);
    } else if (await isRegularFile(join(canonicalCheckout, "SKILL.md"))) {
      candidateDir = canonicalCheckout;
      inferredDirName = parsed.repoBaseName;
    } else {
      const discovered = await discoverRepoSkillDirectories(canonicalCheckout, 3);
      const hint = input.directory?.trim().toLowerCase();
      const hintedMatches = hint
        ? discovered.filter(
            (d) =>
              basename(d.fullPath).toLowerCase() === hint ||
              d.name.toLowerCase() === hint,
          )
        : [];
      if (hintedMatches.length === 1) {
        candidateDir = hintedMatches[0]!.fullPath;
        inferredDirName = basename(candidateDir);
      } else if (discovered.length === 1) {
        candidateDir = discovered[0]!.fullPath;
        inferredDirName = basename(candidateDir);
      } else if (discovered.length > 1) {
        throw new SkillValidationError(
          `该 Git 仓库包含多个 Skill 子目录，请传入 subpath 指定其一：${discovered.map((d) => d.relPath).slice(0, 16).join(", ")}`,
        );
      } else {
        throw new SkillValidationError("Git 仓库中未找到任何包含 SKILL.md 的技能目录");
      }
    }

    const safeSourceDir = await assertSafeSkillSymlinks(candidateDir);
    const directory = validateSkillDirectory(input.directory?.trim() || inferredDirName);
    await readSkillFromDirectory(safeSourceDir, directory);
    return await onReady({
      sourceDir: safeSourceDir,
      directory,
      normalizedRepoUrl: parsed.normalizedRepoUrl,
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}
