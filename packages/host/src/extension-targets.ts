import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  AGENT_EXTENSION_TARGET_META,
  ALL_AGENT_EXTENSION_TARGETS,
  botSkillTargetId,
  MANAGED_AGENT_EXTENSION_TARGETS,
  ORBIS_DEFAULT_BOT_ID,
  type AgentExtensionBotTargetInfo,
  type AgentExtensionReloadEffect,
  type AgentExtensionTarget,
  type AgentExtensionTargetInfo,
  type AgentKind,
  type BotSkillTarget,
  type ManagedExtensionTarget,
  type McpTransportKind,
} from "@orbis/protocol";

export const ALL_EXTENSION_TARGETS: readonly AgentExtensionTarget[] = ALL_AGENT_EXTENSION_TARGETS;

export const MANAGED_EXTENSION_TARGETS: readonly ManagedExtensionTarget[] = MANAGED_AGENT_EXTENSION_TARGETS;

export function isManagedExtensionTarget(value: string): value is ManagedExtensionTarget {
  return (MANAGED_EXTENSION_TARGETS as readonly string[]).includes(value);
}

export type BotSkillTargetDescriptor = {
  botId: string;
  name: string;
  avatarId?: string | null | undefined;
  specialty?: string | null | undefined;
  isDefault?: boolean | undefined;
  enabled?: boolean | undefined;
  homeDir: string;
};

export type ResolvedBotSkillTarget = {
  target: BotSkillTarget;
  botId: string;
  name: string;
  avatarId: string | null;
  specialty: string | null;
  isDefault: boolean;
  enabled: boolean;
  rootDir: string;
  skillsDir: string;
  skillReloadEffect: "immediate";
};

export type ExtensionPathsOptions = {
  homeDir?: string;
  skillsDir?: string;
  ccSwitchDir?: string;
  claudeDir?: string;
  claudeMcpPath?: string;
  piAgentDir?: string;
  codexDir?: string;
  dshDir?: string;
  opencodeDir?: string;
  kimiCodeDir?: string;
  hermesDir?: string;
  agyDir?: string;
  openclawDir?: string;
  botStateDir?: string;
  listBotTargets?: () => Promise<readonly BotSkillTargetDescriptor[]> | readonly BotSkillTargetDescriptor[];
  env?: NodeJS.ProcessEnv;
  isHermesRemote?: () => Promise<boolean> | boolean;
  isOpenClawRemote?: () => Promise<boolean> | boolean;
};

export type ResolvedTargetPaths = {
  target: AgentExtensionTarget;
  agentKinds: readonly AgentKind[];
  rootDir: string;
  skillsDir: string;
  mcpConfigPath?: string;
  /** Used for Claude where ~/.claude.json may exist before ~/.claude directory. */
  alternateInstallProbePath?: string;
  supportsMcp: boolean;
  supportsSkills: boolean;
  supportsSseMcp: boolean;
  mcpReloadEffect: AgentExtensionReloadEffect;
  skillReloadEffect: AgentExtensionReloadEffect;
};

export function resolveSkillsSsotDir(options: ExtensionPathsOptions = {}): string {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  return options.skillsDir ?? env["ORBIS_SKILLS_DIR"] ?? join(home, ".agents", "skills");
}

export function resolveCcSwitchDir(options: ExtensionPathsOptions = {}): string {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  return options.ccSwitchDir ?? env["CC_SWITCH_DIR"] ?? join(home, ".cc-switch");
}

export async function resolveAllTargetPaths(
  options: ExtensionPathsOptions = {},
): Promise<Record<AgentExtensionTarget, ResolvedTargetPaths>> {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();

  const piRoot = options.piAgentDir ?? (env["PI_CODING_AGENT_DIR"]?.trim() || join(home, ".pi", "agent"));
  const claudeRoot = options.claudeDir ?? (env["CLAUDE_CONFIG_DIR"]?.trim() || join(home, ".claude"));
  const claudeMcpPath = options.claudeMcpPath ?? (
    env["CLAUDE_CONFIG_DIR"]?.trim()
      ? join(env["CLAUDE_CONFIG_DIR"].trim(), ".claude.json")
      : join(home, ".claude.json")
  );
  const codexRoot = options.codexDir ?? (env["CODEX_HOME"]?.trim() || join(home, ".codex"));
  const dshRoot = options.dshDir ?? (env["DSH_HOME"]?.trim() || join(home, ".dsh"));
  const opencodeRoot = options.opencodeDir ?? (env["OPENCODE_CONFIG_DIR"]?.trim() || join(home, ".config", "opencode"));
  const opencodeJsonc = join(opencodeRoot, "opencode.jsonc");
  const opencodeMcpPath = await pathExists(opencodeJsonc) ? opencodeJsonc : join(opencodeRoot, "opencode.json");
  const kimiRoot = options.kimiCodeDir ?? (env["KIMI_CODE_HOME"]?.trim() || join(home, ".kimi-code"));
  const hermesRoot = options.hermesDir ?? (env["HERMES_HOME"]?.trim() || join(home, ".hermes"));
  const agyRoot = options.agyDir ?? join(home, ".gemini", "config");
  const openclawRoot = options.openclawDir ?? (env["OPENCLAW_STATE_DIR"]?.trim() || join(home, ".openclaw"));

  return {
    pi: {
      target: "pi",
      agentKinds: AGENT_EXTENSION_TARGET_META.pi.agentKinds,
      rootDir: piRoot,
      skillsDir: join(piRoot, "skills"),
      mcpConfigPath: join(piRoot, "mcp.json"),
      supportsMcp: true,
      supportsSkills: true,
      supportsSseMcp: false,
      mcpReloadEffect: "next_session",
      skillReloadEffect: "next_session",
    },
    claude: {
      target: "claude",
      agentKinds: AGENT_EXTENSION_TARGET_META.claude.agentKinds,
      rootDir: claudeRoot,
      skillsDir: join(claudeRoot, "skills"),
      mcpConfigPath: claudeMcpPath,
      alternateInstallProbePath: claudeMcpPath,
      supportsMcp: true,
      supportsSkills: true,
      supportsSseMcp: true,
      mcpReloadEffect: "next_session",
      skillReloadEffect: "next_session",
    },
    codex: {
      target: "codex",
      agentKinds: AGENT_EXTENSION_TARGET_META.codex.agentKinds,
      rootDir: codexRoot,
      skillsDir: join(codexRoot, "skills"),
      mcpConfigPath: join(codexRoot, "config.toml"),
      supportsMcp: true,
      supportsSkills: true,
      supportsSseMcp: true,
      mcpReloadEffect: "restart_required",
      skillReloadEffect: "next_session",
    },
    dsh: {
      target: "dsh",
      agentKinds: AGENT_EXTENSION_TARGET_META.dsh.agentKinds,
      rootDir: dshRoot,
      skillsDir: join(dshRoot, "skills"),
      mcpConfigPath: join(dshRoot, "profiles", "web", "cordis.patch.yml"),
      supportsMcp: true,
      supportsSkills: true,
      supportsSseMcp: false,
      mcpReloadEffect: "restart_required",
      skillReloadEffect: "next_session",
    },
    opencode: {
      target: "opencode",
      agentKinds: AGENT_EXTENSION_TARGET_META.opencode.agentKinds,
      rootDir: opencodeRoot,
      skillsDir: join(opencodeRoot, "skills"),
      mcpConfigPath: opencodeMcpPath,
      supportsMcp: true,
      supportsSkills: true,
      supportsSseMcp: true,
      mcpReloadEffect: "restart_required",
      skillReloadEffect: "next_session",
    },
    kimiCode: {
      target: "kimiCode",
      agentKinds: AGENT_EXTENSION_TARGET_META.kimiCode.agentKinds,
      rootDir: kimiRoot,
      skillsDir: join(kimiRoot, "skills"),
      mcpConfigPath: join(kimiRoot, "mcp.json"),
      supportsMcp: true,
      supportsSkills: true,
      supportsSseMcp: true,
      mcpReloadEffect: "restart_required",
      skillReloadEffect: "next_session",
    },
    hermes: {
      target: "hermes",
      agentKinds: AGENT_EXTENSION_TARGET_META.hermes.agentKinds,
      rootDir: hermesRoot,
      skillsDir: join(hermesRoot, "skills"),
      mcpConfigPath: join(hermesRoot, "config.yaml"),
      supportsMcp: true,
      supportsSkills: true,
      supportsSseMcp: true,
      mcpReloadEffect: "restart_required",
      skillReloadEffect: "next_session",
    },
    agy: {
      target: "agy",
      agentKinds: AGENT_EXTENSION_TARGET_META.agy.agentKinds,
      rootDir: agyRoot,
      skillsDir: join(agyRoot, "skills"),
      mcpConfigPath: join(agyRoot, "mcp_config.json"),
      supportsMcp: true,
      supportsSkills: true,
      supportsSseMcp: false,
      mcpReloadEffect: "next_session",
      skillReloadEffect: "next_session",
    },
    openclaw: {
      target: "openclaw",
      agentKinds: AGENT_EXTENSION_TARGET_META.openclaw.agentKinds,
      rootDir: openclawRoot,
      skillsDir: join(openclawRoot, "skills"),
      supportsMcp: false,
      supportsSkills: false,
      supportsSseMcp: false,
      mcpReloadEffect: "restart_required",
      skillReloadEffect: "next_session",
    },
  };
}

export async function inspectTargetInfo(
  resolved: ResolvedTargetPaths,
  options: ExtensionPathsOptions = {},
): Promise<AgentExtensionTargetInfo> {
  const rootExists = await isDirectory(resolved.rootDir);
  const altExists = resolved.alternateInstallProbePath
    ? await isRegularFile(resolved.alternateInstallProbePath)
    : false;
  const installed = rootExists || altExists;
  const remote = resolved.target === "hermes"
    ? Boolean(await options.isHermesRemote?.())
    : resolved.target === "openclaw"
      ? Boolean(await options.isOpenClawRemote?.())
      : false;

  return {
    target: resolved.target,
    agentKinds: [...resolved.agentKinds],
    installed,
    remote,
    supportsMcp: resolved.supportsMcp,
    supportsSkills: resolved.supportsSkills,
    supportsSseMcp: resolved.supportsSseMcp,
    mcpReloadEffect: resolved.mcpReloadEffect,
    skillReloadEffect: resolved.skillReloadEffect,
  };
}

const VALID_BOT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

async function readBotLedgerMeta(
  ledgerPath: string,
  fallbackName: string,
  fallbackAvatarId: string | null,
): Promise<{ name: string; avatarId: string | null; enabled: boolean; specialty: string | null }> {
  try {
    const raw = JSON.parse(await readFile(ledgerPath, "utf8")) as Record<string, unknown>;
    const name = typeof raw["name"] === "string" && raw["name"].trim()
      ? raw["name"].trim().slice(0, 128)
      : fallbackName;
    const avatarId = typeof raw["avatarId"] === "string" && raw["avatarId"].trim()
      ? raw["avatarId"].trim().slice(0, 32)
      : fallbackAvatarId;
    const enabled = raw["enabled"] !== false;
    const dirs = Array.isArray(raw["projectDirs"])
      ? raw["projectDirs"].filter((d): d is string => typeof d === "string" && d.trim().length > 0)
      : [];
    const specialty = dirs.length > 0
      ? dirs.map((d) => basename(d.replace(/[\\/]+$/, "")) || d).slice(0, 3).join("、").slice(0, 256)
      : null;
    return { name, avatarId, enabled, specialty };
  } catch {
    return { name: fallbackName, avatarId: fallbackAvatarId, enabled: true, specialty: null };
  }
}

export async function resolveAllBotSkillTargets(
  stateDir: string,
  options: ExtensionPathsOptions = {},
): Promise<ResolvedBotSkillTarget[]> {
  if (options.listBotTargets) {
    const items = await options.listBotTargets();
    const out: ResolvedBotSkillTarget[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      const botId = item.botId.trim() || ORBIS_DEFAULT_BOT_ID;
      if (!VALID_BOT_ID_RE.test(botId) || seen.has(botId)) continue;
      seen.add(botId);
      const target = botSkillTargetId(botId);
      out.push({
        target,
        botId,
        name: (item.name.trim() || (botId === ORBIS_DEFAULT_BOT_ID ? "Orbis Bot" : botId)).slice(0, 128),
        avatarId: item.avatarId?.trim() ? item.avatarId.trim().slice(0, 32) : "mochi",
        specialty: item.specialty?.trim() ? item.specialty.trim().slice(0, 256) : null,
        isDefault: item.isDefault ?? botId === ORBIS_DEFAULT_BOT_ID,
        enabled: item.enabled !== false,
        rootDir: item.homeDir,
        skillsDir: join(item.homeDir, "skills"),
        skillReloadEffect: "immediate",
      });
    }
    if (out.length > 0) return out;
  }

  const botRoot = options.botStateDir ?? stateDir;
  const defaultMeta = await readBotLedgerMeta(join(botRoot, "orbis-bot.json"), "Orbis Bot", "mochi");
  const defaultHome = join(botRoot, "bot", "home");
  const results: ResolvedBotSkillTarget[] = [
    {
      target: botSkillTargetId(ORBIS_DEFAULT_BOT_ID),
      botId: ORBIS_DEFAULT_BOT_ID,
      name: defaultMeta.name,
      avatarId: defaultMeta.avatarId ?? "mochi",
      specialty: defaultMeta.specialty,
      isDefault: true,
      enabled: defaultMeta.enabled,
      rootDir: defaultHome,
      skillsDir: join(defaultHome, "skills"),
      skillReloadEffect: "immediate",
    },
  ];

  const seen = new Set<string>([ORBIS_DEFAULT_BOT_ID]);
  try {
    const rawRegistry = JSON.parse(await readFile(join(botRoot, "bots-registry.json"), "utf8")) as {
      bots?: Array<{ id?: unknown; avatarId?: unknown }>;
    };
    const entries = Array.isArray(rawRegistry?.bots) ? rawRegistry.bots : [];
    for (const entry of entries) {
      const botId = typeof entry?.id === "string" ? entry.id.trim() : "";
      if (!botId || !VALID_BOT_ID_RE.test(botId) || seen.has(botId)) continue;
      seen.add(botId);
      const fallbackAvatar = typeof entry?.avatarId === "string" && entry.avatarId.trim()
        ? entry.avatarId.trim().slice(0, 32)
        : "pixel";
      const subRoot = join(botRoot, "bots", botId);
      const subHome = join(subRoot, "home");
      const meta = await readBotLedgerMeta(join(subRoot, "orbis-bot.json"), botId, fallbackAvatar);
      results.push({
        target: botSkillTargetId(botId),
        botId,
        name: meta.name,
        avatarId: meta.avatarId ?? fallbackAvatar,
        specialty: meta.specialty,
        isDefault: false,
        enabled: meta.enabled,
        rootDir: subHome,
        skillsDir: join(subHome, "skills"),
        skillReloadEffect: "immediate",
      });
    }
  } catch {
    // No secondary bots registered yet
  }

  return results;
}

export function toBotTargetInfo(resolved: ResolvedBotSkillTarget): AgentExtensionBotTargetInfo {
  return {
    target: resolved.target,
    botId: resolved.botId,
    name: resolved.name,
    avatarId: resolved.avatarId,
    specialty: resolved.specialty,
    isDefault: resolved.isDefault,
    enabled: resolved.enabled,
    skillReloadEffect: resolved.skillReloadEffect,
  };
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

export async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/**
 * Creates a one-time `<file>.orbis.bak` backup before Orbis mutates an existing native config file.
 * Existing backups are never overwritten so the original pre-Orbis state remains recoverable.
 */
export async function ensureFirstWriteBackup(filePath: string): Promise<void> {
  if (!(await isRegularFile(filePath))) return;
  const backupPath = `${filePath}.orbis.bak`;
  if (await pathExists(backupPath)) return;
  await copyFile(filePath, backupPath);
}

export async function atomicWriteText(
  filePath: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tempPath, content, { encoding: "utf8", mode });
  await rename(tempPath, filePath);
}

/**
 * Produces a non-secret endpoint summary safe for mobile wire projection:
 * - `stdio`: command executable basename only (never arguments or inline tokens)
 * - `http` / `sse`: scheme + host + port + pathname only (never userinfo, query string, or hash)
 */
export function sanitizeEndpointSummary(input: {
  transport: McpTransportKind;
  command?: string | undefined;
  url?: string | undefined;
}): string {
  if (input.transport === "stdio") {
    const raw = (input.command ?? "").trim();
    if (!raw) return "stdio";
    const normalized = raw.replaceAll("\\", "/");
    const base = basename(normalized) || raw;
    return [...base].filter(ch => { const c = ch.charCodeAt(0); return c > 0x1f && c !== 0x7f; }).join("").slice(0, 512) || "stdio";
  }
  const rawUrl = (input.url ?? "").trim();
  if (!rawUrl) return input.transport;
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`.slice(0, 512);
  } catch {
    return rawUrl.split(/[?#]/u)[0]!.replace(/\/\/[^/@]+@/u, "//").slice(0, 512) || input.transport;
  }
}
