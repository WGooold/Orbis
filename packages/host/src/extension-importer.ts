import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedExtensionTarget, ManagedSkillTarget } from "@orbis/protocol";
import {
  classifyMcpServerOrigin,
  classifySkillOrigin,
  readHermesBundledManifest,
} from "./extension-origin.js";
import {
  isDirectory,
  isRegularFile,
  MANAGED_EXTENSION_TARGETS,
  resolveAllBotSkillTargets,
  resolveAllTargetPaths,
  resolveCcSwitchDir,
  resolveSkillsSsotDir,
  type ExtensionPathsOptions,
} from "./extension-targets.js";
import {
  scanTargetNativeMcpServers,
  validateAndNormalizeMcpSpec,
  validateMcpServerId,
  type McpServerSpec,
} from "./mcp-native.js";
import {
  scanSkillsDirectory,
  stageSkillIntoSsot,
  validateSkillDirectory,
  type InstalledSkillInfo,
} from "./skill-library.js";

export type ImportedMcpCandidate = {
  id: string;
  name: string;
  spec: McpServerSpec;
  description?: string;
  homepage?: string;
  docs?: string;
  tags: string[];
  enabledTargets: Partial<Record<ManagedExtensionTarget, boolean>>;
  source: "native-import" | "cc-switch";
};

export type ImportedSkillCandidate = {
  directory: string;
  name: string;
  description?: string;
  contentHash: string;
  treeHash: string;
  repoUrl?: string;
  enabledTargets: Partial<Record<ManagedSkillTarget, boolean>>;
  source: "native-import" | "cc-switch";
};

export type ExtensionImportScanResult = {
  mcpServers: ImportedMcpCandidate[];
  skills: ImportedSkillCandidate[];
  warnings: string[];
};

async function readSkillLockUrls(ssotRoot: string): Promise<Map<string, string>> {
  const lockPath = join(ssotRoot, "..", ".skill-lock.json");
  const urls = new Map<string, string>();
  if (!(await isRegularFile(lockPath))) return urls;
  try {
    const raw = JSON.parse(await readFile(lockPath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return urls;
    const skillsNode = (raw as Record<string, unknown>)["skills"];
    const entries = skillsNode && typeof skillsNode === "object" && !Array.isArray(skillsNode)
      ? (skillsNode as Record<string, unknown>)
      : (raw as Record<string, unknown>);
    for (const [key, value] of Object.entries(entries)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const obj = value as Record<string, unknown>;
      const sourceUrl = typeof obj["sourceUrl"] === "string"
        ? obj["sourceUrl"].trim()
        : typeof obj["repoUrl"] === "string"
          ? obj["repoUrl"].trim()
          : "";
      if (sourceUrl) urls.set(key, sourceUrl.slice(0, 1_024));
    }
  } catch {
    // Optional lock metadata; ignore malformed files.
  }
  return urls;
}

/**
 * Scans native Agent MCP configs and skill directories (plus `~/.agents/skills`),
 * skipping Agent / Host built-ins so only user-imported / third-party extensions are staged into `~/.agents/skills`.
 */
export async function scanNativeExtensionsForImport(
  options: ExtensionPathsOptions = {},
  stateDir?: string,
): Promise<ExtensionImportScanResult> {
  const ssotRoot = resolveSkillsSsotDir(options);
  const targetPathsMap = await resolveAllTargetPaths(options);
  const hermesBundledNames = await readHermesBundledManifest(targetPathsMap.hermes.skillsDir);
  const warnings: string[] = [];

  const mcpById = new Map<string, ImportedMcpCandidate>();
  for (const target of MANAGED_EXTENSION_TARGETS) {
    const paths = targetPathsMap[target];
    try {
      const observations = await scanTargetNativeMcpServers(paths);
      for (const obs of observations) {
        if (obs.origin === "builtin") continue;
        const existing = mcpById.get(obs.id);
        if (!existing) {
          mcpById.set(obs.id, {
            id: obs.id,
            name: obs.id,
            spec: obs.spec,
            tags: [],
            enabledTargets: { [target]: obs.enabled },
            source: "native-import",
          });
        } else {
          existing.enabledTargets[target] = obs.enabled || existing.enabledTargets[target] === true;
        }
      }
    } catch (error) {
      warnings.push(`${target} MCP 扫描跳过：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const lockUrls = await readSkillLockUrls(ssotRoot);
  const skillsByDir = new Map<string, ImportedSkillCandidate>();

  const ssotSkills = await scanSkillsDirectory(ssotRoot);
  for (const info of ssotSkills) {
    const rawMarkdown = await readFile(join(info.ssotPath, "SKILL.md"), "utf8").catch(() => undefined);
    const origin = classifySkillOrigin({
      directory: info.directory,
      name: info.name,
      skillDir: info.ssotPath,
      ssotRoot,
      markdown: rawMarkdown,
      hermesSkillsDir: targetPathsMap.hermes.skillsDir,
      hermesBundledNames,
    });
    if (origin === "builtin") continue;

    const repoUrl = lockUrls.get(info.directory);
    skillsByDir.set(info.directory, {
      directory: info.directory,
      name: info.name,
      ...(info.description ? { description: info.description } : {}),
      contentHash: info.contentHash,
      treeHash: info.treeHash,
      ...(repoUrl ? { repoUrl } : {}),
      enabledTargets: {},
      source: "native-import",
    });
  }

  // Scan managed targets (never auto-manage ~/.openclaw/skills or Agent built-ins)
  for (const target of MANAGED_EXTENSION_TARGETS) {
    const paths = targetPathsMap[target];
    const discovered = await scanSkillsDirectory(paths.skillsDir);
    for (const item of discovered) {
      const realSkillDir = await realpath(item.ssotPath).catch(() => item.ssotPath);
      const rawMarkdown = await readFile(join(item.ssotPath, "SKILL.md"), "utf8").catch(() => undefined);
      const origin = classifySkillOrigin({
        directory: item.directory,
        name: item.name,
        skillDir: realSkillDir,
        ssotRoot,
        markdown: rawMarkdown,
        sourceTarget: target,
        hermesSkillsDir: targetPathsMap.hermes.skillsDir,
        hermesBundledNames,
      });
      if (origin === "builtin") continue;

      let current = skillsByDir.get(item.directory);
      if (!current) {
        try {
          const staged: InstalledSkillInfo = await stageSkillIntoSsot({
            ssotRoot,
            directory: item.directory,
            sourceDir: item.ssotPath,
            overwriteExisting: false,
          });
          const repoUrl = lockUrls.get(staged.directory);
          current = {
            directory: staged.directory,
            name: staged.name,
            ...(staged.description ? { description: staged.description } : {}),
            contentHash: staged.contentHash,
            treeHash: staged.treeHash,
            ...(repoUrl ? { repoUrl } : {}),
            enabledTargets: {},
            source: "native-import",
          };
          skillsByDir.set(staged.directory, current);
        } catch (error) {
          warnings.push(`导入技能 ${item.directory}（来自 ${target}）失败：${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
      }
      current.enabledTargets[target] = true;
    }
  }

  // Also scan per-Bot skill directories if stateDir / botStateDir / listBotTargets is provided
  if (stateDir || options.botStateDir || options.listBotTargets) {
    const botTargets = await resolveAllBotSkillTargets(stateDir ?? options.botStateDir ?? "", options).catch(() => []);
    for (const botTarget of botTargets) {
      const discovered = await scanSkillsDirectory(botTarget.skillsDir);
      for (const item of discovered) {
        const realSkillDir = await realpath(item.ssotPath).catch(() => item.ssotPath);
        const rawMarkdown = await readFile(join(item.ssotPath, "SKILL.md"), "utf8").catch(() => undefined);
        const origin = classifySkillOrigin({
          directory: item.directory,
          name: item.name,
          skillDir: realSkillDir,
          ssotRoot,
          markdown: rawMarkdown,
          hermesSkillsDir: targetPathsMap.hermes.skillsDir,
          hermesBundledNames,
        });
        if (origin === "builtin") continue;

        let current = skillsByDir.get(item.directory);
        if (!current) {
          try {
            const staged: InstalledSkillInfo = await stageSkillIntoSsot({
              ssotRoot,
              directory: item.directory,
              sourceDir: item.ssotPath,
              overwriteExisting: false,
            });
            const repoUrl = lockUrls.get(staged.directory);
            current = {
              directory: staged.directory,
              name: staged.name,
              ...(staged.description ? { description: staged.description } : {}),
              contentHash: staged.contentHash,
              treeHash: staged.treeHash,
              ...(repoUrl ? { repoUrl } : {}),
              enabledTargets: {},
              source: "native-import",
            };
            skillsByDir.set(staged.directory, current);
          } catch (error) {
            warnings.push(`导入技能 ${item.directory}（来自 ${botTarget.name}）失败：${error instanceof Error ? error.message : String(error)}`);
            continue;
          }
        }
        current.enabledTargets[botTarget.target] = true;
      }
    }
  }

  return {
    mcpServers: [...mcpById.values()],
    skills: [...skillsByDir.values()],
    warnings,
  };
}

function truthySqlFlag(value: unknown): boolean {
  return value === 1 || value === true || value === "1" || value === "true";
}

function buildRepoUrl(row: Record<string, unknown>): string | undefined {
  const readme = typeof row["readme_url"] === "string" ? row["readme_url"].trim() : "";
  if (readme) return readme.slice(0, 1_024);
  const owner = typeof row["repo_owner"] === "string" ? row["repo_owner"].trim() : "";
  const name = typeof row["repo_name"] === "string" ? row["repo_name"].trim() : "";
  if (!owner || !name) return undefined;
  const host = typeof row["repo_host"] === "string" && row["repo_host"].trim()
    ? row["repo_host"].trim().replace(/^https?:\/\//u, "").replace(/\/+$/u, "")
    : "github.com";
  return `https://${host}/${owner}/${name}`.slice(0, 1_024);
}

/**
 * Reads `~/.cc-switch/cc-switch.db` via Node's built-in read-only `node:sqlite` (`DatabaseSync`),
 * filtering out Agent built-in entries (e.g. Codex `node_repl`) and staging user skills into `~/.agents/skills`.
 */
export async function scanCcSwitchForImport(
  options: ExtensionPathsOptions = {},
): Promise<ExtensionImportScanResult> {
  const ccSwitchDir = resolveCcSwitchDir(options);
  const dbPath = join(ccSwitchDir, "cc-switch.db");
  const ssotRoot = resolveSkillsSsotDir(options);
  const targetPathsMap = await resolveAllTargetPaths(options);
  const hermesBundledNames = await readHermesBundledManifest(targetPathsMap.hermes.skillsDir);
  const warnings: string[] = [];

  if (!(await isRegularFile(dbPath))) {
    return { mcpServers: [], skills: [], warnings: [] };
  }

  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(dbPath, { open: true, readOnly: true });
  const mcpServers: ImportedMcpCandidate[] = [];
  const skills: ImportedSkillCandidate[] = [];

  try {
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
        .map((row) => row.name),
    );

    if (tables.has("mcp_servers")) {
      const rows = db.prepare("SELECT * FROM mcp_servers").all() as Record<string, unknown>[];
      for (const row of rows) {
        try {
          const id = validateMcpServerId(String(row["id"] ?? ""));
          const rawConfigText = typeof row["server_config"] === "string" ? row["server_config"] : "";
          const rawConfig = JSON.parse(rawConfigText) as unknown;
          const spec = validateAndNormalizeMcpSpec(rawConfig);
          if (classifyMcpServerOrigin({ id, spec, rawConfig }) === "builtin") {
            continue;
          }
          let tags: string[] = [];
          if (typeof row["tags"] === "string" && row["tags"].trim()) {
            try {
              const parsedTags = JSON.parse(row["tags"]) as unknown;
              if (Array.isArray(parsedTags)) {
                tags = parsedTags.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 32);
              }
            } catch { /* ignore invalid tags JSON */ }
          }
          const enabledTargets: Partial<Record<ManagedExtensionTarget, boolean>> = {
            claude: truthySqlFlag(row["enabled_claude"]),
            codex: truthySqlFlag(row["enabled_codex"]),
            opencode: truthySqlFlag(row["enabled_opencode"]),
            agy: truthySqlFlag(row["enabled_agy"]),
            kimiCode: truthySqlFlag(row["enabled_kimi"]),
            dsh: truthySqlFlag(row["enabled_dsh"]),
            hermes: truthySqlFlag(row["enabled_hermes"]),
            pi: truthySqlFlag(row["enabled_pi"]),
          };
          const name = typeof row["name"] === "string" && row["name"].trim() ? row["name"].trim().slice(0, 256) : id;
          const description = typeof row["description"] === "string" && row["description"].trim()
            ? row["description"].trim().slice(0, 2_000)
            : undefined;
          const homepage = typeof row["homepage"] === "string" && row["homepage"].trim()
            ? row["homepage"].trim().slice(0, 1_024)
            : undefined;
          const docs = typeof row["docs"] === "string" && row["docs"].trim()
            ? row["docs"].trim().slice(0, 1_024)
            : undefined;

          mcpServers.push({
            id,
            name,
            spec,
            ...(description ? { description } : {}),
            ...(homepage ? { homepage } : {}),
            ...(docs ? { docs } : {}),
            tags,
            enabledTargets,
            source: "cc-switch",
          });
        } catch (error) {
          warnings.push(`跳过无效的 cc-switch MCP 记录 ${String(row["id"] ?? "")}：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    if (tables.has("skills")) {
      const rows = db.prepare("SELECT * FROM skills").all() as Record<string, unknown>[];
      const legacyCcSwitchSkillsDir = join(ccSwitchDir, "skills");

      for (const row of rows) {
        try {
          const rawDirectory = typeof row["directory"] === "string" && row["directory"].trim()
            ? row["directory"].trim()
            : String(row["id"] ?? "").split("/").pop() ?? "";
          const directory = validateSkillDirectory(rawDirectory);

          const ssotCandidate = join(ssotRoot, directory);
          const legacyCandidate = join(legacyCcSwitchSkillsDir, directory);
          const sourceDir = (await isDirectory(ssotCandidate))
            ? ssotCandidate
            : (await isDirectory(legacyCandidate))
              ? legacyCandidate
              : undefined;

          if (!sourceDir) {
            warnings.push(`cc-switch 技能 '${directory}' 在磁盘中不存在，已跳过`);
            continue;
          }

          const rawMarkdown = await readFile(join(sourceDir, "SKILL.md"), "utf8").catch(() => undefined);
          const candidateName = typeof row["name"] === "string" && row["name"].trim() ? row["name"].trim() : undefined;
          if (
            classifySkillOrigin({
              directory,
              name: candidateName,
              skillDir: sourceDir,
              ssotRoot,
              markdown: rawMarkdown,
              hermesSkillsDir: targetPathsMap.hermes.skillsDir,
              hermesBundledNames,
            }) === "builtin"
          ) {
            continue;
          }

          const staged = await stageSkillIntoSsot({
            ssotRoot,
            directory,
            sourceDir,
            overwriteExisting: false,
          });

          const piPresent = await isDirectory(join(targetPathsMap.pi.skillsDir, directory));
          const enabledTargets: Partial<Record<ManagedExtensionTarget, boolean>> = {
            claude: truthySqlFlag(row["enabled_claude"]),
            codex: truthySqlFlag(row["enabled_codex"]),
            opencode: truthySqlFlag(row["enabled_opencode"]),
            agy: truthySqlFlag(row["enabled_agy"]),
            kimiCode: truthySqlFlag(row["enabled_kimi"]),
            dsh: truthySqlFlag(row["enabled_dsh"]),
            hermes: truthySqlFlag(row["enabled_hermes"]),
            pi: truthySqlFlag(row["enabled_pi"]) || piPresent,
          };

          const dbName = candidateName ? candidateName.slice(0, 256) : staged.name;
          const dbDesc = typeof row["description"] === "string" && row["description"].trim()
            ? row["description"].trim().slice(0, 2_000)
            : staged.description;
          const repoUrl = buildRepoUrl(row);

          skills.push({
            directory,
            name: dbName,
            ...(dbDesc ? { description: dbDesc } : {}),
            contentHash: staged.contentHash,
            treeHash: staged.treeHash,
            ...(repoUrl ? { repoUrl } : {}),
            enabledTargets,
            source: "cc-switch",
          });
        } catch (error) {
          warnings.push(`跳过无效的 cc-switch 技能记录：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  } finally {
    db.close();
  }

  return { mcpServers, skills, warnings };
}
