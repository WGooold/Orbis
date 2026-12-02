import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { AgentExtensionOrigin, AgentExtensionTarget } from "@orbis/protocol";
import { isDirectory, isRegularFile, type ExtensionPathsOptions, type ResolvedTargetPaths } from "./extension-targets.js";
import type { McpServerSpec } from "./mcp-native.js";
import { parseSkillMarkdown } from "./skill-library.js";

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const ORCA_LAUNCHER_PATTERN = /(^|[\\/])orca(-[a-z]+)?(\.(cmd|exe|bat))?$/iu;

const AGENT_APP_BUNDLE_PATTERN = /(?:\/Applications\/(?:ChatGPT|Codex|Codex Computer Use|Claude|Cursor|DeepSeek|Kimi[^/]*|Antigravity|Orca|Orbis)\.app\/|\\AppData\\Local\\Programs\\(?:ChatGPT|Codex|Claude|Cursor|DeepSeek|Kimi[^\\]*|Antigravity|Orca|Orbis)\\)/iu;

const BUILTIN_MCP_RUNTIME_PATH_PATTERNS: readonly RegExp[] = [
  AGENT_APP_BUNDLE_PATTERN,
  /(?:^|[\\/])\.codex[\\/]computer-use(?:[\\/]|$)/iu,
  /(?:^|[\\/])\.codex[\\/]plugins[\\/]cache[\\/](?:openai-bundled|openai-primary-runtime)(?:[\\/]|$)/iu,
  /(?:^|[\\/])\.claude[\\/]plugins[\\/]cache[\\/]claude-plugins-official(?:[\\/]|$)/iu,
  /(?:^|[\\/])\.claude[\\/]plugins[\\/][^\\/]*orbis-host/iu,
  /(?:^|[\\/])\.openclaw[\\/](?:plugin-skills|control)(?:[\\/]|$)/iu,
];

const BUILTIN_SKILL_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|[\\/])\.system(?:[\\/]|$)/iu,
  /(?:^|[\\/])\.codex[\\/]plugins[\\/]cache[\\/](?:openai-bundled|openai-primary-runtime)(?:[\\/]|$)/iu,
  /(?:^|[\\/])\.openclaw[\\/]plugin-skills(?:[\\/]|$)/iu,
  /(?:^|[\\/])\.claude[\\/]skills[\\/]synced(?:[\\/]|$)/iu,
  /(?:^|[\\/])\.claude[\\/]plugins[\\/]cache[\\/]claude-plugins-official(?:[\\/]|$)/iu,
  /(?:^|[\\/])\.claude[\\/]plugins[\\/][^\\/]*orbis-host/iu,
  /(?:^|[\\/])\.cursor[\\/]skills-cursor(?:[\\/]|$)/iu,
  /(?:^|[\\/])\.gemini[\\/]antigravity-cli[\\/]skills(?:[\\/]|$)/iu,
];

const ORCA_BUNDLED_SKILL_NAMES = new Set([
  "orca-cli",
  "orca-computer-use",
  "orca-emulator",
  "orca-emulator-android",
  "orca-jira",
  "orca-linear",
  "orca-per-workspace-env",
  "orca-plugin-authoring",
  "orca-chat-visuals",
  "orchestration",
  "jira-tickets",
  "linear-tickets",
  "computer-use",
]);

const CLI_BUNDLED_SKILL_DIRECTORIES = new Set([
  "agy-customizations",
]);

function hasExplicitBuiltinMarker(raw: unknown): boolean {
  if (!isObject(raw)) return false;
  if (raw["builtin"] === true || raw["isBuiltin"] === true || raw["origin"] === "builtin") {
    return true;
  }
  if (isObject(raw["metadata"])) {
    const meta = raw["metadata"];
    if (meta["builtin"] === true || meta["isBuiltin"] === true || meta["origin"] === "builtin") {
      return true;
    }
  }
  return false;
}

/**
 * Classifies whether an MCP server entry is an Agent / Host built-in ("builtin")
 * or a user-configured / third-party imported server ("user").
 *
 * Aligns with Orca's `isOrcaOwnedAgentMcpServer` and Codex / Desktop runtime built-in rules
 * (e.g., ChatGPT / Codex Desktop's `cua_node/bin/node_repl`, Orca `orca mcp connect|exec` bridges,
 * Orbis internal host bridges, and Agent app-bundle internal MCP binaries).
 */
export function classifyMcpServerOrigin(input: {
  id: string;
  spec: McpServerSpec;
  rawConfig?: unknown;
  sourceTarget?: AgentExtensionTarget | undefined;
}): AgentExtensionOrigin {
  if (hasExplicitBuiltinMarker(input.rawConfig)) {
    return "builtin";
  }

  if (input.id === "orbis-host-session-link") {
    return "builtin";
  }

  if (input.spec.type !== "stdio") {
    return "user";
  }

  const command: string = input.spec.command;
  const args = input.spec.args ?? [];
  const env = input.spec.env ?? {};
  // Orca host-owned MCP bridge (`orca mcp connect` / `orca mcp exec` / `ORCA_USER_DATA_PATH`)
  if (env["ORCA_USER_DATA_PATH"] !== undefined) {
    return "builtin";
  }
  // Orbis internal host bridge markers
  if (env["ORBIS_HOST_DATA_DIR"] !== undefined || env["ORBIS_INTERNAL_MCP"] === "1") {
    return "builtin";
  }

  const words = [command, ...args];
  if (
    words.some(
      (word, index) =>
        ORCA_LAUNCHER_PATTERN.test(word) &&
        words[index + 1] === "mcp" &&
        (words[index + 2] === "connect" || words[index + 2] === "exec"),
    )
  ) {
    return "builtin";
  }

  // Codex / ChatGPT Desktop internal CUA & browser runtime MCP (`node_repl`)
  const envKeys = Object.keys(env);
  if (
    envKeys.some(
      (key) =>
        key.startsWith("NODE_REPL_") ||
        key.startsWith("BROWSER_USE_CODEX_APP_") ||
        key === "SKY_CUA_SERVICE_PATH",
    )
  ) {
    return "builtin";
  }

  if (
    input.id === "node_repl" &&
    (command.includes("node_repl") ||
      command.includes("cua_node") ||
      (isObject(input.rawConfig) && Array.isArray(input.rawConfig["env_vars"])))
  ) {
    return "builtin";
  }

  const candidatePaths = [
    command,
    ...args,
    ...Object.values(env),
  ];
  for (const value of candidatePaths) {
    if (BUILTIN_MCP_RUNTIME_PATH_PATTERNS.some((pattern) => pattern.test(value))) {
      if (
        value === command ||
        AGENT_APP_BUNDLE_PATTERN.test(command) ||
        input.id === "node_repl"
      ) {
        return "builtin";
      }
    }
  }

  if (BUILTIN_MCP_RUNTIME_PATH_PATTERNS.some((pattern) => pattern.test(command))) {
    return "builtin";
  }

  return "user";
}

function hasSkillMarkdownBuiltinFrontmatter(markdown: string): boolean {
  const normalized = markdown.replace(/^\uFEFF/u, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(normalized);
  if (!match) return false;
  try {
    const parsed: unknown = parseYaml(match[1]!);
    return hasExplicitBuiltinMarker(parsed);
  } catch {
    return false;
  }
}

function isOrcaBundledSkillStub(directory: string, name: string | undefined, markdown: string | undefined): boolean {
  const candidateNames = [directory.trim().toLowerCase(), (name ?? "").trim().toLowerCase()].filter(Boolean);
  if (!candidateNames.some((n) => ORCA_BUNDLED_SKILL_NAMES.has(n))) {
    return false;
  }
  if (!markdown) {
    return directory.toLowerCase().startsWith("orca-");
  }
  return (
    markdown.includes("ORCA_CLI_COMMAND") ||
    markdown.includes("ORCA skills get ") ||
    markdown.includes("This discovery stub loads the version-matched guide from the Orca executable")
  );
}

/** Reads `<hermesSkillsDir>/.bundled_manifest` (`<skill-name>:<md5>` per line). */
export async function readHermesBundledManifest(hermesSkillsDir: string): Promise<Set<string>> {
  const manifestPath = join(hermesSkillsDir, ".bundled_manifest");
  const names = new Set<string>();
  if (!(await isRegularFile(manifestPath))) return names;
  try {
    const text = await readFile(manifestPath, "utf8");
    for (const rawLine of text.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const colonIdx = line.indexOf(":");
      const skillName = (colonIdx > 0 ? line.slice(0, colonIdx) : line).trim();
      if (skillName) names.add(skillName);
    }
  } catch {
    // Ignore unreadable manifest.
  }
  return names;
}

function isPathInside(parentDir: string, childPath: string): boolean {
  const parentNorm = resolve(parentDir).replace(/[\\/]+$/u, "");
  const childNorm = resolve(childPath);
  return childNorm === parentNorm || childNorm.startsWith(`${parentNorm}/`) || childNorm.startsWith(`${parentNorm}\\`);
}

/**
 * Classifies whether a Skill is an Agent / Host built-in ("builtin") or a user / third-party skill ("user").
 */
export function classifySkillOrigin(input: {
  directory: string;
  name?: string | undefined;
  skillDir?: string | undefined;
  ssotRoot?: string | undefined;
  markdown?: string | undefined;
  sourceTarget?: AgentExtensionTarget | undefined;
  hermesSkillsDir?: string | undefined;
  hermesBundledNames?: ReadonlySet<string> | undefined;
}): AgentExtensionOrigin {
  const dirLower = input.directory.trim().toLowerCase();
  if (CLI_BUNDLED_SKILL_DIRECTORIES.has(dirLower)) {
    return "builtin";
  }

  if (input.markdown && hasSkillMarkdownBuiltinFrontmatter(input.markdown)) {
    return "builtin";
  }

  if (isOrcaBundledSkillStub(input.directory, input.name, input.markdown)) {
    return "builtin";
  }

  if (input.skillDir && BUILTIN_SKILL_PATH_PATTERNS.some((pattern) => pattern.test(input.skillDir!))) {
    return "builtin";
  }

  if (
    input.hermesBundledNames &&
    input.hermesBundledNames.size > 0 &&
    (input.sourceTarget === "hermes" ||
      (input.skillDir && input.hermesSkillsDir && isPathInside(input.hermesSkillsDir, input.skillDir)))
  ) {
    // User-deployed symlinks pointing into `~/.agents/skills` stay "user".
    if (input.skillDir && input.ssotRoot && isPathInside(input.ssotRoot, input.skillDir)) {
      return "user";
    }
    if (
      input.hermesBundledNames.has(input.directory) ||
      (input.name && input.hermesBundledNames.has(input.name))
    ) {
      return "builtin";
    }
  }

  return "user";
}

export type DiscoveredBuiltinSkill = {
  target: AgentExtensionTarget;
  id: string;
  name: string;
  description?: string;
};

const MAX_BUILTIN_DESCRIPTION_CHARS = 160;

async function readConciseSkillMeta(skillDir: string, fallbackId: string): Promise<{ name: string; description?: string } | undefined> {
  const skillMd = join(skillDir, "SKILL.md");
  try {
    const info = await stat(skillMd);
    if (!info.isFile()) return undefined;
    const raw = await readFile(skillMd, "utf8");
    const parsed = parseSkillMarkdown(raw, fallbackId);
    const shortDesc = parsed.description
      ? parsed.description.replace(/\s+/gu, " ").trim().slice(0, MAX_BUILTIN_DESCRIPTION_CHARS)
      : undefined;
    return {
      name: parsed.name,
      ...(shortDesc ? { description: shortDesc } : {}),
    };
  } catch {
    return undefined;
  }
}

async function scanFlatBuiltinSkillRoot(
  target: AgentExtensionTarget,
  rootDir: string,
): Promise<DiscoveredBuiltinSkill[]> {
  if (!(await isDirectory(rootDir))) return [];
  const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const out: DiscoveredBuiltinSkill[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = join(rootDir, entry.name);
    const meta = await readConciseSkillMeta(full, entry.name);
    if (!meta) continue;
    out.push({
      target,
      id: entry.name,
      name: meta.name,
      ...(meta.description ? { description: meta.description } : {}),
    });
  }
  return out;
}

/**
 * Discovers Agent built-in / bundled skills stored outside flat user skill folders
 * (such as Codex `.system` & bundled runtime plugins, Hermes `.bundled_manifest` category folders,
 * OpenClaw `plugin-skills`, and Antigravity CLI built-in skills) so UIs can hide them by default
 * and optionally inspect them when the built-in filter is toggled on.
 */
export async function scanTargetBuiltinSkills(input: {
  target: AgentExtensionTarget;
  paths: ResolvedTargetPaths;
  ssotRoot: string;
  options?: ExtensionPathsOptions | undefined;
  hermesBundledNames?: ReadonlySet<string> | undefined;
}): Promise<DiscoveredBuiltinSkill[]> {
  const home = input.options?.homeDir ?? homedir();
  const seen = new Set<string>();
  const results: DiscoveredBuiltinSkill[] = [];
  const pushUnique = (item: DiscoveredBuiltinSkill): void => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    results.push(item);
  };

  if (input.target === "codex") {
    for (const item of await scanFlatBuiltinSkillRoot("codex", join(input.paths.skillsDir, ".system"))) {
      pushUnique(item);
    }
    for (const marketplace of ["openai-bundled", "openai-primary-runtime"]) {
      const mktDir = join(input.paths.rootDir, "plugins", "cache", marketplace);
      if (!(await isDirectory(mktDir))) continue;
      const plugins = await readdir(mktDir, { withFileTypes: true }).catch(() => []);
      plugins.sort((a, b) => a.name.localeCompare(b.name));
      for (const plugin of plugins) {
        if (plugin.name.startsWith(".") || !plugin.isDirectory()) continue;
        const pluginDir = join(mktDir, plugin.name);
        const versions = await readdir(pluginDir, { withFileTypes: true }).catch(() => []);
        versions.sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: "base" }));
        const latestVer = versions.find((v) => !v.name.startsWith(".") && v.isDirectory());
        if (!latestVer) continue;
        const skillsRoot = join(pluginDir, latestVer.name, "skills");
        for (const item of await scanFlatBuiltinSkillRoot("codex", skillsRoot)) {
          pushUnique(item);
        }
      }
    }
  } else if (input.target === "hermes") {
    if (await isDirectory(input.paths.skillsDir)) {
      const bundled = input.hermesBundledNames ?? await readHermesBundledManifest(input.paths.skillsDir);
      const canonicalSsot = await realpath(input.ssotRoot).catch(() => resolve(input.ssotRoot));
      const categories = await readdir(input.paths.skillsDir, { withFileTypes: true }).catch(() => []);
      categories.sort((a, b) => a.name.localeCompare(b.name));
      for (const cat of categories) {
        if (cat.name.startsWith(".")) continue;
        const catPath = join(input.paths.skillsDir, cat.name);
        const catLstat = await lstat(catPath).catch(() => undefined);
        if (!catLstat || catLstat.isSymbolicLink() || !catLstat.isDirectory()) continue;
        if (await isRegularFile(join(catPath, "SKILL.md"))) continue;
        const hasCategoryDesc = await isRegularFile(join(catPath, "DESCRIPTION.md"));
        const subEntries = await readdir(catPath, { withFileTypes: true }).catch(() => []);
        subEntries.sort((a, b) => a.name.localeCompare(b.name));
        for (const sub of subEntries) {
          if (sub.name.startsWith(".")) continue;
          const skillPath = join(catPath, sub.name);
          const realSkillPath = await realpath(skillPath).catch(() => resolve(skillPath));
          if (isPathInside(canonicalSsot, realSkillPath)) continue;
          if (!hasCategoryDesc && !bundled.has(sub.name)) continue;
          const meta = await readConciseSkillMeta(skillPath, sub.name);
          if (!meta) continue;
          pushUnique({
            target: "hermes",
            id: sub.name,
            name: meta.name,
            ...(meta.description ? { description: meta.description } : {}),
          });
        }
      }
    }
  } else if (input.target === "openclaw") {
    for (const item of await scanFlatBuiltinSkillRoot("openclaw", join(input.paths.rootDir, "plugin-skills"))) {
      pushUnique(item);
    }
  } else if (input.target === "agy") {
    const agyCliSkills = join(dirname(input.paths.rootDir), "antigravity-cli", "skills");
    const fallbackAgyCliSkills = join(home, ".gemini", "antigravity-cli", "skills");
    for (const root of new Set([agyCliSkills, fallbackAgyCliSkills])) {
      for (const item of await scanFlatBuiltinSkillRoot("agy", root)) {
        pushUnique(item);
      }
    }
  } else if (input.target === "claude") {
    const syncedRoot = join(input.paths.skillsDir, "synced");
    if (await isDirectory(syncedRoot)) {
      const buckets = await readdir(syncedRoot, { withFileTypes: true }).catch(() => []);
      buckets.sort((a, b) => a.name.localeCompare(b.name));
      for (const bucket of buckets) {
        if (bucket.name.startsWith(".") || !bucket.isDirectory()) continue;
        for (const item of await scanFlatBuiltinSkillRoot("claude", join(syncedRoot, bucket.name))) {
          pushUnique(item);
        }
      }
    }
  }

  return results;
}
