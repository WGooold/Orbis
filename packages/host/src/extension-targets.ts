import { randomUUID } from "node:crypto";
import { copyFile, mkdir, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  AGENT_EXTENSION_TARGET_META,
  ALL_AGENT_EXTENSION_TARGETS,
  MANAGED_AGENT_EXTENSION_TARGETS,
  type AgentExtensionReloadEffect,
  type AgentExtensionTarget,
  type AgentExtensionTargetInfo,
  type AgentKind,
  type ManagedExtensionTarget,
  type McpTransportKind,
} from "@orbis/protocol";

export const ALL_EXTENSION_TARGETS: readonly AgentExtensionTarget[] = ALL_AGENT_EXTENSION_TARGETS;

export const MANAGED_EXTENSION_TARGETS: readonly ManagedExtensionTarget[] = MANAGED_AGENT_EXTENSION_TARGETS;

export function isManagedExtensionTarget(value: string): value is ManagedExtensionTarget {
  return (MANAGED_EXTENSION_TARGETS as readonly string[]).includes(value);
}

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
