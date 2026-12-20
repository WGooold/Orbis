import { readFile, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  botSkillTargetId,
  isBotSkillTarget,
  type AgentExtensionOrigin,
  type AgentExtensionSource,
  type AgentExtensionsResultStatus,
  type AgentExtensionsSnapshot,
  type AgentExtensionTargetBinding,
  type AgentMcpServerSummary,
  type AgentSkillSummary,
  type AgentSkillTargetBinding,
  type AgentUnmanagedExtensionItem,
  type BotSkillTarget,
  type ManagedExtensionTarget,
  type ManagedSkillTarget,
  type SkillDeployMode,
} from "@orbis/protocol";
import {
  ALL_EXTENSION_TARGETS,
  atomicWriteText,
  inspectTargetInfo,
  isManagedExtensionTarget,
  MANAGED_EXTENSION_TARGETS,
  pathExists,
  resolveAllBotSkillTargets,
  resolveAllTargetPaths,
  resolveSkillsSsotDir,
  sanitizeEndpointSummary,
  toBotTargetInfo,
  type ExtensionPathsOptions,
  type ResolvedBotSkillTarget,
  type ResolvedTargetPaths,
} from "./extension-targets.js";
import { BOT_BUILTIN_SKILLS } from "./bot-builtin-skills.js";
import {
  classifyMcpServerOrigin,
  classifySkillOrigin,
  readHermesBundledManifest,
  scanTargetBuiltinSkills,
} from "./extension-origin.js";
import { scanCcSwitchForImport, scanNativeExtensionsForImport } from "./extension-importer.js";
import {
  applyTargetMcpServer,
  checkTargetMcpCompatibility,
  computeMcpFingerprint,
  inspectTargetMcpState,
  scanTargetNativeMcpServers,
  validateAndNormalizeMcpSpec,
  validateMcpServerId,
  type McpServerSpec,
} from "./mcp-native.js";
import {
  deploySkillToTarget,
  inspectSkillDeployment,
  readSkillFromDirectory,
  scanSkillsDirectory,
  stageSkillIntoSsot,
  undeploySkillFromTarget,
  validateSkillDirectory,
} from "./skill-library.js";

export const AGENT_EXTENSIONS_LEDGER_FILE = "agent-extensions.json";

export class ExtensionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ExtensionError";
  }
}

export type StoredMcpTargetState = {
  enabled: boolean;
  baselineFingerprint?: string;
  updatedAt: number;
};

export type StoredMcpServer = {
  id: string;
  name: string;
  spec: McpServerSpec;
  description?: string;
  homepage?: string;
  docs?: string;
  tags: string[];
  source: AgentExtensionSource;
  origin?: AgentExtensionOrigin;
  createdAt: number;
  updatedAt: number;
  targets: Partial<Record<ManagedExtensionTarget, StoredMcpTargetState>>;
};

export type StoredSkillTargetState = {
  enabled: boolean;
  deployedHash?: string;
  deployMode?: "symlink" | "copy";
  updatedAt: number;
};

export type StoredSkill = {
  id: string;
  directory: string;
  name: string;
  description?: string;
  contentHash: string;
  treeHash: string;
  repoUrl?: string;
  source: AgentExtensionSource;
  origin?: AgentExtensionOrigin;
  installedAt: number;
  updatedAt: number;
  targets: Partial<Record<ManagedSkillTarget, StoredSkillTargetState>>;
};

type StoredLedger = {
  version: 1;
  revision: number;
  skillDeployMode: SkillDeployMode;
  mcpServers: Record<string, StoredMcpServer>;
  skills: Record<string, StoredSkill>;
};

export type DesktopMcpServerDetail = {
  id: string;
  name: string;
  spec: McpServerSpec;
  description?: string;
  homepage?: string;
  docs?: string;
  tags: string[];
  source: AgentExtensionSource;
  origin?: AgentExtensionOrigin;
  createdAt: number;
  updatedAt: number;
  targets: Partial<Record<ManagedExtensionTarget, StoredMcpTargetState>>;
};

export type ExtensionMutationResult = {
  status: AgentExtensionsResultStatus;
  message?: string;
  snapshot: AgentExtensionsSnapshot;
};

export type SaveMcpServerInput = {
  id: string;
  name?: string | undefined;
  spec: unknown;
  description?: string | undefined;
  homepage?: string | undefined;
  docs?: string | undefined;
  tags?: string[] | undefined;
  enabledTargets?: Partial<Record<ManagedExtensionTarget, boolean>> | undefined;
  create?: boolean | undefined;
  expectedRevision?: number | undefined;
};

export type InstallSkillInput = {
  directory: string;
  sourceDir?: string | undefined;
  markdown?: string | undefined;
  extraFiles?: Record<string, string> | undefined;
  name?: string | undefined;
  description?: string | undefined;
  repoUrl?: string | undefined;
  overwriteExisting?: boolean | undefined;
  enabledTargets?: Partial<Record<ManagedSkillTarget, boolean>> | undefined;
  expectedRevision?: number | undefined;
};

export type ImportExtensionsOptions = {
  sources?: readonly ("native" | "cc-switch")[];
  syncAfterImport?: boolean;
  expectedRevision?: number;
};

export type ImportExtensionsResult = {
  status: AgentExtensionsResultStatus;
  importedMcpIds: string[];
  updatedMcpIds: string[];
  importedSkillIds: string[];
  updatedSkillIds: string[];
  warnings: string[];
  snapshot: AgentExtensionsSnapshot;
};

function emptyLedger(): StoredLedger {
  return {
    version: 1,
    revision: 0,
    skillDeployMode: "auto",
    mcpServers: {},
    skills: {},
  };
}

export class ExtensionManager {
  readonly #stateDir: string;
  readonly #paths: ExtensionPathsOptions;
  readonly #listeners = new Set<(snapshot: AgentExtensionsSnapshot) => void>();
  #queue: Promise<void> = Promise.resolve();
  #cachedLedger: StoredLedger | undefined;
  #cachedLedgerSig: string | undefined;

  constructor(
    stateDir: string,
    paths: ExtensionPathsOptions = {},
    onUpdate?: (snapshot: AgentExtensionsSnapshot) => void,
  ) {
    this.#stateDir = stateDir;
    this.#paths = paths;
    if (onUpdate) this.#listeners.add(onUpdate);
  }

  get skillsSsotDir(): string {
    return resolveSkillsSsotDir(this.#paths);
  }

  subscribe(listener: (snapshot: AgentExtensionsSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #publish(snapshot: AgentExtensionsSnapshot): void {
    for (const listener of this.#listeners) {
      listener(snapshot);
    }
  }

  #ledgerPath(): string {
    return join(this.#stateDir, AGENT_EXTENSIONS_LEDGER_FILE);
  }

  #serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work);
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #loadLedger(): Promise<StoredLedger> {
    const file = this.#ledgerPath();
    const st = await stat(file).catch(() => undefined);
    const sig = st ? `${st.mtimeMs}:${st.size}` : "missing";
    if (this.#cachedLedger && this.#cachedLedgerSig === sig) {
      return this.#cachedLedger;
    }
    if (!st) {
      this.#cachedLedger = emptyLedger();
      this.#cachedLedgerSig = "missing";
      return this.#cachedLedger;
    }
    const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<StoredLedger>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== 1 ||
      typeof parsed.revision !== "number" ||
      !Number.isSafeInteger(parsed.revision) ||
      parsed.revision < 0
    ) {
      throw new ExtensionError("invalid_ledger", "统一扩展台账文件格式无效");
    }
    const mode = parsed.skillDeployMode === "symlink" || parsed.skillDeployMode === "copy" ? parsed.skillDeployMode : "auto";
    this.#cachedLedger = {
      version: 1,
      revision: parsed.revision,
      skillDeployMode: mode,
      mcpServers: parsed.mcpServers && typeof parsed.mcpServers === "object" ? { ...parsed.mcpServers } : {},
      skills: parsed.skills && typeof parsed.skills === "object" ? { ...parsed.skills } : {},
    };
    this.#cachedLedgerSig = sig;
    return this.#cachedLedger;
  }

  async #saveLedger(ledger: StoredLedger): Promise<void> {
    const file = this.#ledgerPath();
    this.#cachedLedger = ledger;
    await atomicWriteText(file, `${JSON.stringify(ledger, null, 2)}\n`, 0o600);
    const st = await stat(file).catch(() => undefined);
    this.#cachedLedgerSig = st ? `${st.mtimeMs}:${st.size}` : undefined;
  }

  #resolveMcpOrigin(server: StoredMcpServer): AgentExtensionOrigin {
    if (server.origin === "builtin") return "builtin";
    return classifyMcpServerOrigin({ id: server.id, spec: server.spec });
  }

  #resolveSkillOrigin(input: {
    skill: StoredSkill;
    ssotRoot: string;
    hermesSkillsDir: string;
    hermesBundledNames: ReadonlySet<string>;
    liveName?: string | undefined;
    markdown?: string | undefined;
  }): AgentExtensionOrigin {
    if (input.skill.origin === "builtin") return "builtin";
    return classifySkillOrigin({
      directory: input.skill.directory,
      name: input.liveName ?? input.skill.name,
      skillDir: join(input.ssotRoot, input.skill.directory),
      ssotRoot: input.ssotRoot,
      markdown: input.markdown,
      hermesSkillsDir: input.hermesSkillsDir,
      hermesBundledNames: input.hermesBundledNames,
    });
  }

  async #resolveSkillTargetsContext(): Promise<{
    targetPathsMap: Record<
      (typeof ALL_EXTENSION_TARGETS)[number],
      ResolvedTargetPaths
    >;
    botTargets: ResolvedBotSkillTarget[];
    allManagedSkillTargets: Array<{
      target: ManagedSkillTarget;
      rootDir: string;
      skillsDir: string;
      remote: boolean;
      alwaysPresentRoot: boolean;
    }>;
    byTarget: Map<
      ManagedSkillTarget,
      {
        target: ManagedSkillTarget;
        rootDir: string;
        skillsDir: string;
        remote: boolean;
        alwaysPresentRoot: boolean;
      }
    >;
  }> {
    const [targetPathsMap, botTargets] = await Promise.all([
      resolveAllTargetPaths(this.#paths),
      resolveAllBotSkillTargets(this.#stateDir, this.#paths),
    ]);
    const agentInfos = await Promise.all(
      MANAGED_EXTENSION_TARGETS.map((t) => inspectTargetInfo(targetPathsMap[t], this.#paths)),
    );
    const remoteByTarget = new Map(agentInfos.map((i) => [i.target, i.remote]));
    const allManagedSkillTargets: Array<{
      target: ManagedSkillTarget;
      rootDir: string;
      skillsDir: string;
      remote: boolean;
      alwaysPresentRoot: boolean;
    }> = [
      ...MANAGED_EXTENSION_TARGETS.map((target) => ({
        target: target as ManagedSkillTarget,
        rootDir: targetPathsMap[target].rootDir,
        skillsDir: targetPathsMap[target].skillsDir,
        remote: remoteByTarget.get(target) === true,
        alwaysPresentRoot: false,
      })),
      ...botTargets.map((b) => ({
        target: b.target as ManagedSkillTarget,
        rootDir: b.rootDir,
        skillsDir: b.skillsDir,
        remote: false,
        alwaysPresentRoot: true,
      })),
    ];
    return {
      targetPathsMap,
      botTargets,
      allManagedSkillTargets,
      byTarget: new Map(allManagedSkillTargets.map((item) => [item.target, item])),
    };
  }

  async #buildSnapshot(ledger: StoredLedger): Promise<AgentExtensionsSnapshot> {
    const ssotRoot = resolveSkillsSsotDir(this.#paths);
    const [targetPathsMap, botTargetsList] = await Promise.all([
      resolveAllTargetPaths(this.#paths),
      resolveAllBotSkillTargets(this.#stateDir, this.#paths),
    ]);
    const [targetInfos, hermesBundledNames] = await Promise.all([
      Promise.all(ALL_EXTENSION_TARGETS.map((target) => inspectTargetInfo(targetPathsMap[target], this.#paths))),
      readHermesBundledManifest(targetPathsMap.hermes.skillsDir),
    ]);
    const infoByTarget = new Map(targetInfos.map((info) => [info.target, info]));
    const allSkillTargets: Array<{
      target: ManagedSkillTarget;
      rootDir: string;
      skillsDir: string;
      remote: boolean;
      alwaysPresentRoot: boolean;
    }> = [
      ...MANAGED_EXTENSION_TARGETS.map((target) => ({
        target: target as ManagedSkillTarget,
        rootDir: targetPathsMap[target].rootDir,
        skillsDir: targetPathsMap[target].skillsDir,
        remote: infoByTarget.get(target)?.remote === true,
        alwaysPresentRoot: false,
      })),
      ...botTargetsList.map((b) => ({
        target: b.target as ManagedSkillTarget,
        rootDir: b.rootDir,
        skillsDir: b.skillsDir,
        remote: false,
        alwaysPresentRoot: true,
      })),
    ];

    // Build Skills summaries (passive read — never mutates native files)
    const skillSummaries: AgentSkillSummary[] = [];
    const sortedSkills = Object.values(ledger.skills).sort((a, b) => a.id.localeCompare(b.id));
    for (const skill of sortedSkills) {
      const ssotSkillDir = join(ssotRoot, skill.directory);
      const [liveSkill, liveMarkdown] = await Promise.all([
        readSkillFromDirectory(ssotSkillDir, skill.directory).catch(() => undefined),
        readFile(join(ssotSkillDir, "SKILL.md"), "utf8").catch(() => undefined),
      ]);
      const skillOrigin = this.#resolveSkillOrigin({
        skill,
        ssotRoot,
        hermesSkillsDir: targetPathsMap.hermes.skillsDir,
        hermesBundledNames,
        liveName: liveSkill?.name,
        markdown: liveMarkdown,
      });
      const contentHash = liveSkill?.contentHash ?? skill.contentHash;
      const treeHash = liveSkill?.treeHash ?? skill.treeHash;
      const ssotMissing = liveSkill === undefined;

      const bindings: AgentSkillTargetBinding[] = [];
      for (const desc of allSkillTargets) {
        const { target } = desc;
        const desired = skill.targets[target]?.enabled === true;
        if (desc.remote) {
          bindings.push({
            target,
            enabled: desired,
            state: desired ? "remote_skipped" : "disabled",
            ...(desired ? { detail: "当前目标连接到远程主机，本机文件不同步" } : {}),
          });
          continue;
        }
        if (ssotMissing) {
          bindings.push({
            target,
            enabled: desired,
            state: desired ? "drifted" : "disabled",
            ...(desired ? { detail: `中央技能目录 ~/.agents/skills/${skill.directory} 缺失` } : {}),
          });
          continue;
        }
        const inspection = await inspectSkillDeployment({
          ssotSkillDir,
          ssotTreeHash: treeHash,
          targetRootDir: desc.rootDir,
          targetSkillsDir: desc.skillsDir,
          directory: skill.directory,
          deployedHash: skill.targets[target]?.deployedHash,
          alwaysPresentRoot: desc.alwaysPresentRoot,
        });
        let state: AgentSkillTargetBinding["state"];
        let detail: string | undefined;
        if (!inspection.targetRootExists) {
          state = desired ? "target_missing" : "disabled";
          if (desired) detail = "目标 Agent 配置目录尚未初始化";
        } else if (desired) {
          if (!inspection.present) {
            state = "drifted";
            detail = "目标技能目录缺失，待重新同步";
          } else if (!inspection.owned) {
            state = "conflict";
            detail = inspection.conflictDetail ?? "目标技能目录被非托管内容占用";
          } else if (!inspection.matchesContent) {
            state = "drifted";
            detail = "技能内容已更新，待重新同步";
          } else {
            state = "synced";
          }
        } else {
          if (!inspection.present) {
            state = "disabled";
          } else if (inspection.owned) {
            state = "drifted";
            detail = "目标技能目录仍保留托管部署，待清理";
          } else {
            state = "conflict";
            detail = inspection.conflictDetail ?? "目标技能目录存在未托管同名内容";
          }
        }
        bindings.push({
          target,
          enabled: desired,
          state,
          ...(detail ? { detail } : {}),
        });
      }

      skillSummaries.push({
        id: skill.id,
        directory: skill.directory,
        name: liveSkill?.name ?? skill.name,
        ...((liveSkill?.description ?? skill.description) ? { description: liveSkill?.description ?? skill.description } : {}),
        contentHash,
        source: skill.source,
        origin: skillOrigin,
        ...(skill.repoUrl ? { repoUrl: skill.repoUrl } : {}),
        installedAt: skill.installedAt,
        updatedAt: skill.updatedAt,
        targets: bindings,
      });
    }

    // Build sanitized MCP summaries (never includes secret values)
    const mcpSummaries: AgentMcpServerSummary[] = [];
    const sortedMcp = Object.values(ledger.mcpServers).sort((a, b) => a.id.localeCompare(b.id));
    for (const server of sortedMcp) {
      const bindings: AgentExtensionTargetBinding[] = [];
      for (const target of MANAGED_EXTENSION_TARGETS) {
        const desired = server.targets[target]?.enabled === true;
        const tInfo = infoByTarget.get(target)!;
        const inspected = await inspectTargetMcpState({
          targetPaths: targetPathsMap[target],
          target,
          isRemote: tInfo.remote,
          id: server.id,
          desiredEnabled: desired,
          spec: server.spec,
        });
        bindings.push({
          target,
          enabled: desired,
          state: inspected.state,
          ...(inspected.detail ? { detail: inspected.detail } : {}),
        });
      }

      const envKeys = server.spec.type === "stdio" && server.spec.env
        ? Object.keys(server.spec.env).sort()
        : [];
      const headerKeys = server.spec.type !== "stdio" && server.spec.headers
        ? Object.keys(server.spec.headers).sort()
        : [];
      const endpointSummary = sanitizeEndpointSummary({
        transport: server.spec.type,
        ...(server.spec.type === "stdio" ? { command: server.spec.command } : { url: server.spec.url }),
      });

      mcpSummaries.push({
        id: server.id,
        name: server.name,
        transport: server.spec.type,
        endpointSummary,
        envKeys,
        headerKeys,
        ...(server.description ? { description: server.description } : {}),
        ...(server.homepage ? { homepage: server.homepage } : {}),
        ...(server.docs ? { docs: server.docs } : {}),
        tags: [...server.tags],
        source: server.source,
        origin: this.#resolveMcpOrigin(server),
        updatedAt: server.updatedAt,
        targets: bindings,
      });
    }

    // Discover unmanaged native Skills (including read-only ~/.openclaw/skills) & MCP servers,
    // prioritizing user/third-party entries ahead of Agent built-in entries under the 500-item wire cap.
    const userUnmanaged: AgentUnmanagedExtensionItem[] = [];
    const builtinUnmanaged: AgentUnmanagedExtensionItem[] = [];
    const seenUnmanagedKeys = new Set<string>();

    for (const target of ALL_EXTENSION_TARGETS) {
      const tInfo = infoByTarget.get(target)!;
      if (tInfo.remote) continue;
      const paths = targetPathsMap[target];
      const nativeSkills = await scanSkillsDirectory(paths.skillsDir).catch(() => []);
      for (const nativeSkill of nativeSkills) {
        if (Object.hasOwn(ledger.skills, nativeSkill.directory)) continue;
        const dedupKey = `skill:${target}:${nativeSkill.directory}`;
        if (seenUnmanagedKeys.has(dedupKey)) continue;
        const [realSkillPath, rawMarkdown] = await Promise.all([
          realpath(nativeSkill.ssotPath).catch(() => nativeSkill.ssotPath),
          readFile(join(nativeSkill.ssotPath, "SKILL.md"), "utf8").catch(() => undefined),
        ]);
        const origin = classifySkillOrigin({
          directory: nativeSkill.directory,
          name: nativeSkill.name,
          skillDir: realSkillPath,
          ssotRoot,
          markdown: rawMarkdown,
          sourceTarget: target,
          hermesSkillsDir: targetPathsMap.hermes.skillsDir,
          hermesBundledNames,
        });
        seenUnmanagedKeys.add(dedupKey);
        const descLimit = origin === "builtin" ? 160 : 1_024;
        const entry: AgentUnmanagedExtensionItem = {
          kind: "skill",
          target,
          id: nativeSkill.directory,
          name: nativeSkill.name,
          origin,
          ...(nativeSkill.description ? { description: nativeSkill.description.slice(0, descLimit) } : {}),
        };
        if (origin === "builtin") {
          builtinUnmanaged.push(entry);
        } else {
          userUnmanaged.push(entry);
        }
      }

      if (isManagedExtensionTarget(target)) {
        const nativeMcps = await scanTargetNativeMcpServers(paths).catch(() => []);
        for (const nativeMcp of nativeMcps) {
          if (!nativeMcp.enabled || Object.hasOwn(ledger.mcpServers, nativeMcp.id)) continue;
          const dedupKey = `mcp:${target}:${nativeMcp.id}`;
          if (seenUnmanagedKeys.has(dedupKey)) continue;
          seenUnmanagedKeys.add(dedupKey);
          const entry: AgentUnmanagedExtensionItem = {
            kind: "mcp",
            target,
            id: nativeMcp.id,
            name: nativeMcp.id,
            origin: nativeMcp.origin,
            transport: nativeMcp.spec.type,
          };
          if (nativeMcp.origin === "builtin") {
            builtinUnmanaged.push(entry);
          } else {
            userUnmanaged.push(entry);
          }
        }
      }

      if (tInfo.installed) {
        const builtinSkills = await scanTargetBuiltinSkills({
          target,
          paths,
          ssotRoot,
          options: this.#paths,
          hermesBundledNames,
        }).catch(() => []);
        for (const builtinSkill of builtinSkills) {
          if (Object.hasOwn(ledger.skills, builtinSkill.id)) continue;
          const dedupKey = `skill:${target}:${builtinSkill.id}`;
          if (seenUnmanagedKeys.has(dedupKey)) continue;
          seenUnmanagedKeys.add(dedupKey);
          builtinUnmanaged.push({
            kind: "skill",
            target,
            id: builtinSkill.id,
            name: builtinSkill.name,
            origin: "builtin",
            ...(builtinSkill.description ? { description: builtinSkill.description } : {}),
          });
        }
      }
    }

    for (const botTarget of botTargetsList) {
      const nativeSkills = await scanSkillsDirectory(botTarget.skillsDir).catch(() => []);
      for (const nativeSkill of nativeSkills) {
        if (Object.hasOwn(ledger.skills, nativeSkill.directory)) continue;
        const dedupKey = `skill:${botTarget.target}:${nativeSkill.directory}`;
        if (seenUnmanagedKeys.has(dedupKey)) continue;
        seenUnmanagedKeys.add(dedupKey);
        userUnmanaged.push({
          kind: "skill",
          target: botTarget.target,
          id: nativeSkill.directory,
          name: nativeSkill.name,
          origin: "user",
          ...(nativeSkill.description ? { description: nativeSkill.description.slice(0, 1_024) } : {}),
        });
      }
      for (const builtinDef of BOT_BUILTIN_SKILLS) {
        if (Object.hasOwn(ledger.skills, builtinDef.directory)) continue;
        const dedupKey = `skill:${botTarget.target}:${builtinDef.directory}`;
        if (seenUnmanagedKeys.has(dedupKey)) continue;
        seenUnmanagedKeys.add(dedupKey);
        builtinUnmanaged.push({
          kind: "skill",
          target: botTarget.target,
          id: builtinDef.directory,
          name: builtinDef.name,
          origin: "builtin",
          description: builtinDef.description.slice(0, 160),
        });
      }
    }

    const unmanaged = [...userUnmanaged, ...builtinUnmanaged].slice(0, 500);

    return {
      revision: ledger.revision,
      skillDeployMode: ledger.skillDeployMode,
      targets: targetInfos,
      botTargets: botTargetsList.map(toBotTargetInfo),
      skills: skillSummaries.slice(0, 500),
      mcpServers: mcpSummaries.slice(0, 500),
      unmanaged,
    };
  }

  /** Passive read: inspects SSOT and native files without mutating any native Agent config. */
  read(): Promise<AgentExtensionsSnapshot> {
    return this.#serialize(async () => {
      const ledger = await this.#loadLedger();
      return this.#buildSnapshot(ledger);
    });
  }

  /** Desktop-only: reads full editable MCP server configuration (including env & headers). */
  getMcpServer(id: string): Promise<DesktopMcpServerDetail> {
    return this.#serialize(async () => {
      const ledger = await this.#loadLedger();
      const server = ledger.mcpServers[id];
      if (!server) {
        throw new ExtensionError("mcp_not_found", `未找到 MCP 服务：${id}`);
      }
      return structuredClone(server);
    });
  }

  /** Paired-device & Desktop safe per-target MCP toggle with optimistic concurrency. */
  toggleMcp(input: {
    serverId: string;
    target: ManagedExtensionTarget;
    enabled: boolean;
    expectedRevision?: number | undefined;
  }): Promise<ExtensionMutationResult> {
    return this.#serialize(async () => {
      const ledger = await this.#loadLedger();
      if (input.expectedRevision !== undefined && ledger.revision !== input.expectedRevision) {
        return {
          status: "conflict",
          message: "扩展配置已在其他设备或桌面端更新，请刷新后重试",
          snapshot: await this.#buildSnapshot(ledger),
        };
      }

      const server = ledger.mcpServers[input.serverId];
      if (!server) {
        throw new ExtensionError("mcp_not_found", `未找到已登记的 MCP 服务：${input.serverId}`);
      }
      if (this.#resolveMcpOrigin(server) === "builtin") {
        return {
          status: "conflict",
          message: "Agent 自带 MCP 服务受保护，不支持跨 Agent 覆盖或停用",
          snapshot: await this.#buildSnapshot(ledger),
        };
      }

      const targetPathsMap = await resolveAllTargetPaths(this.#paths);
      const tInfo = await inspectTargetInfo(targetPathsMap[input.target], this.#paths);

      if (input.enabled) {
        const compat = checkTargetMcpCompatibility(input.target, server.id, server.spec);
        if (!compat.compatible) {
          return {
            status: "conflict",
            message: compat.detail,
            snapshot: await this.#buildSnapshot(ledger),
          };
        }
      }

      const currentState = await inspectTargetMcpState({
        targetPaths: targetPathsMap[input.target],
        target: input.target,
        isRemote: tInfo.remote,
        id: server.id,
        desiredEnabled: input.enabled,
        spec: server.spec,
      });

      const previousDesired = server.targets[input.target]?.enabled === true;
      if (
        previousDesired === input.enabled &&
        ((input.enabled && currentState.state === "synced") || (!input.enabled && currentState.state === "disabled"))
      ) {
        return { status: "unchanged", snapshot: await this.#buildSnapshot(ledger) };
      }

      const writeOutcome = await applyTargetMcpServer({
        targetPaths: targetPathsMap[input.target],
        target: input.target,
        isRemote: tInfo.remote,
        id: server.id,
        action: input.enabled ? { mode: "enable", spec: server.spec } : { mode: "disable", spec: server.spec },
      });

      if (writeOutcome.status === "conflict" || writeOutcome.status === "unsupported") {
        return {
          status: "conflict",
          ...(writeOutcome.detail ? { message: writeOutcome.detail } : {}),
          snapshot: await this.#buildSnapshot(ledger),
        };
      }

      const now = Date.now();
      const fp = computeMcpFingerprint(server.spec, input.target);
      const nextServer: StoredMcpServer = {
        ...server,
        updatedAt: now,
        targets: {
          ...server.targets,
          [input.target]: {
            enabled: input.enabled,
            ...(input.enabled && writeOutcome.status === "synced" ? { baselineFingerprint: fp } : {}),
            updatedAt: now,
          },
        },
      };
      const nextLedger: StoredLedger = {
        ...ledger,
        revision: ledger.revision + 1,
        mcpServers: {
          ...ledger.mcpServers,
          [server.id]: nextServer,
        },
      };
      await this.#saveLedger(nextLedger);
      const snapshot = await this.#buildSnapshot(nextLedger);
      this.#publish(snapshot);
      return {
        status: "applied",
        ...(writeOutcome.detail ? { message: writeOutcome.detail } : {}),
        snapshot,
      };
    });
  }

  /** Paired-device & Desktop safe per-target Skill toggle with non-destructive collision guard (supports per-Bot targets `bot:<id>`). */
  toggleSkill(input: {
    skillId: string;
    target: ManagedSkillTarget;
    enabled: boolean;
    expectedRevision?: number | undefined;
  }): Promise<ExtensionMutationResult> {
    return this.#serialize(async () => {
      const ledger = await this.#loadLedger();
      if (input.expectedRevision !== undefined && ledger.revision !== input.expectedRevision) {
        return {
          status: "conflict",
          message: "扩展配置已在其他设备或桌面端更新，请刷新后重试",
          snapshot: await this.#buildSnapshot(ledger),
        };
      }

      const skill = ledger.skills[input.skillId];
      if (!skill) {
        throw new ExtensionError("skill_not_found", `未找到已登记的技能：${input.skillId}`);
      }

      const ssotRoot = resolveSkillsSsotDir(this.#paths);
      const ssotSkillDir = join(ssotRoot, skill.directory);
      const [liveInfo, liveMarkdown, ctx] = await Promise.all([
        readSkillFromDirectory(ssotSkillDir, skill.directory).catch(() => undefined),
        readFile(join(ssotSkillDir, "SKILL.md"), "utf8").catch(() => undefined),
        this.#resolveSkillTargetsContext(),
      ]);
      const targetDesc = ctx.byTarget.get(input.target);
      if (!targetDesc) {
        return {
          status: "conflict",
          message: `未找到目标 Bot 或 Agent：${input.target}`,
          snapshot: await this.#buildSnapshot(ledger),
        };
      }
      const hermesBundledNames = await readHermesBundledManifest(ctx.targetPathsMap.hermes.skillsDir);
      if (
        this.#resolveSkillOrigin({
          skill,
          ssotRoot,
          hermesSkillsDir: ctx.targetPathsMap.hermes.skillsDir,
          hermesBundledNames,
          liveName: liveInfo?.name,
          markdown: liveMarkdown,
        }) === "builtin"
      ) {
        return {
          status: "conflict",
          message: "Agent 自带技能受保护，不支持跨 Agent 同步修改",
          snapshot: await this.#buildSnapshot(ledger),
        };
      }
      if (!liveInfo && input.enabled) {
        return {
          status: "conflict",
          message: `中央技能目录 ~/.agents/skills/${skill.directory} 缺失，无法启用；请重新安装或删除该条目`,
          snapshot: await this.#buildSnapshot(ledger),
        };
      }

      if (targetDesc.remote) {
        if (input.enabled) {
          return {
            status: "conflict",
            message: "当前目标连接到远程主机，无法从本机同步技能目录",
            snapshot: await this.#buildSnapshot(ledger),
          };
        }
      }

      const effectiveTreeHash = liveInfo?.treeHash ?? skill.treeHash;
      const previousTarget = skill.targets[input.target];
      const inspection = await inspectSkillDeployment({
        ssotSkillDir,
        ssotTreeHash: effectiveTreeHash,
        targetRootDir: targetDesc.rootDir,
        targetSkillsDir: targetDesc.skillsDir,
        directory: skill.directory,
        deployedHash: previousTarget?.deployedHash,
        alwaysPresentRoot: targetDesc.alwaysPresentRoot,
      });

      if (
        previousTarget?.enabled === input.enabled &&
        ((input.enabled && inspection.present && inspection.owned && inspection.matchesContent) ||
          (!input.enabled && !inspection.present))
      ) {
        return { status: "unchanged", snapshot: await this.#buildSnapshot(ledger) };
      }

      const now = Date.now();
      let deployedHash: string | undefined;
      let deployModeUsed: "symlink" | "copy" | undefined;
      let detailMessage: string | undefined;

      if (input.enabled && liveInfo) {
        const deployed = await deploySkillToTarget({
          ssotSkillDir,
          ssotTreeHash: liveInfo.treeHash,
          targetRootDir: targetDesc.rootDir,
          targetSkillsDir: targetDesc.skillsDir,
          directory: skill.directory,
          deployMode: ledger.skillDeployMode,
          previousDeployedHash: previousTarget?.deployedHash,
          forceOverwrite: false,
          alwaysPresentRoot: targetDesc.alwaysPresentRoot,
        });
        if (deployed.status === "conflict") {
          return {
            status: "conflict",
            ...(deployed.detail ? { message: deployed.detail } : {}),
            snapshot: await this.#buildSnapshot(ledger),
          };
        }
        deployedHash = deployed.deployedHash;
        deployModeUsed = deployed.mode;
        detailMessage = deployed.detail;
      } else {
        const removed = await undeploySkillFromTarget({
          ssotSkillDir,
          ssotTreeHash: effectiveTreeHash,
          targetRootDir: targetDesc.rootDir,
          targetSkillsDir: targetDesc.skillsDir,
          directory: skill.directory,
          previousDeployedHash: previousTarget?.deployedHash,
          forceRemove: false,
          alwaysPresentRoot: targetDesc.alwaysPresentRoot,
        });
        if (removed.status === "conflict") {
          return {
            status: "conflict",
            ...(removed.detail ? { message: removed.detail } : {}),
            snapshot: await this.#buildSnapshot(ledger),
          };
        }
      }

      const nextSkill: StoredSkill = {
        ...skill,
        name: liveInfo?.name ?? skill.name,
        ...((liveInfo?.description ?? skill.description) ? { description: liveInfo?.description ?? skill.description } : {}),
        contentHash: liveInfo?.contentHash ?? skill.contentHash,
        treeHash: effectiveTreeHash,
        updatedAt: now,
        targets: {
          ...skill.targets,
          [input.target]: {
            enabled: input.enabled,
            ...(deployedHash ? { deployedHash } : {}),
            ...(deployModeUsed ? { deployMode: deployModeUsed } : {}),
            updatedAt: now,
          },
        },
      };

      const nextLedger: StoredLedger = {
        ...ledger,
        revision: ledger.revision + 1,
        skills: {
          ...ledger.skills,
          [skill.id]: nextSkill,
        },
      };
      await this.#saveLedger(nextLedger);
      const snapshot = await this.#buildSnapshot(nextLedger);
      this.#publish(snapshot);
      return {
        status: "applied",
        ...(detailMessage ? { message: detailMessage } : {}),
        snapshot,
      };
    });
  }

  /** Explicit reconciliation: re-projects managed desired states onto native files without clobbering conflicts. */
  resync(input: {
    expectedRevision?: number | undefined;
    target?: ManagedSkillTarget | undefined;
  } = {}): Promise<ExtensionMutationResult> {
    return this.#serialize(async () => {
      const ledger = await this.#loadLedger();
      if (input.expectedRevision !== undefined && ledger.revision !== input.expectedRevision) {
        return {
          status: "conflict",
          message: "扩展配置已在其他设备或桌面端更新，请刷新后重试",
          snapshot: await this.#buildSnapshot(ledger),
        };
      }

      const ctx = await this.#resolveSkillTargetsContext();
      const mcpTargets: ManagedExtensionTarget[] = input.target
        ? (isBotSkillTarget(input.target) ? [] : [input.target])
        : [...MANAGED_EXTENSION_TARGETS];
      const skillTargets = input.target
        ? (ctx.byTarget.has(input.target) ? [ctx.byTarget.get(input.target)!] : [])
        : ctx.allManagedSkillTargets;
      const ssotRoot = resolveSkillsSsotDir(this.#paths);
      const targetPathsMap = ctx.targetPathsMap;
      const now = Date.now();
      let mutated = false;
      const conflicts: string[] = [];

      const hermesBundledNames = await readHermesBundledManifest(targetPathsMap.hermes.skillsDir);
      const nextMcpServers: Record<string, StoredMcpServer> = { ...ledger.mcpServers };
      for (const server of Object.values(ledger.mcpServers)) {
        if (this.#resolveMcpOrigin(server) === "builtin") continue;
        const updatedTargets = { ...server.targets };
        let serverTouched = false;
        for (const target of mcpTargets) {
          const desired = server.targets[target]?.enabled === true;
          const tInfo = await inspectTargetInfo(targetPathsMap[target], this.#paths);
          if (tInfo.remote) continue;
          const current = await inspectTargetMcpState({
            targetPaths: targetPathsMap[target],
            target,
            isRemote: false,
            id: server.id,
            desiredEnabled: desired,
            spec: server.spec,
          });
          if (current.state === "synced" || current.state === "disabled" || current.state === "target_missing") {
            continue;
          }
          if (current.state === "unsupported" || current.state === "conflict") {
            if (desired) conflicts.push(`${target}:${server.id}`);
            continue;
          }
          const outcome = await applyTargetMcpServer({
            targetPaths: targetPathsMap[target],
            target,
            isRemote: false,
            id: server.id,
            action: desired ? { mode: "enable", spec: server.spec } : { mode: "disable", spec: server.spec },
          });
          if (outcome.status === "conflict") {
            conflicts.push(`${target}:${server.id}`);
            continue;
          }
          mutated = true;
          serverTouched = true;
          updatedTargets[target] = {
            enabled: desired,
            ...(desired && outcome.status === "synced" ? { baselineFingerprint: computeMcpFingerprint(server.spec, target) } : {}),
            updatedAt: now,
          };
        }
        if (serverTouched) {
          nextMcpServers[server.id] = { ...server, updatedAt: now, targets: updatedTargets };
        }
      }

      const nextSkills: Record<string, StoredSkill> = { ...ledger.skills };
      for (const skill of Object.values(ledger.skills)) {
        const ssotSkillDir = join(ssotRoot, skill.directory);
        const [live, liveMarkdown] = await Promise.all([
          readSkillFromDirectory(ssotSkillDir, skill.directory).catch(() => undefined),
          readFile(join(ssotSkillDir, "SKILL.md"), "utf8").catch(() => undefined),
        ]);
        if (
          this.#resolveSkillOrigin({
            skill,
            ssotRoot,
            hermesSkillsDir: targetPathsMap.hermes.skillsDir,
            hermesBundledNames,
            liveName: live?.name,
            markdown: liveMarkdown,
          }) === "builtin"
        ) {
          continue;
        }
        if (!live) {
          // If the skill was manually deleted from both SSOT and all local Agent/Bot directories
          // (leaving only absent paths or dangling symlinks to the deleted SSOT), prune the orphaned ledger record.
          let hasLiveTargetFiles = false;
          const danglingTargets: typeof ctx.allManagedSkillTargets = [];
          for (const desc of ctx.allManagedSkillTargets) {
            if (desc.remote) {
              if (skill.targets[desc.target]?.enabled === true) {
                hasLiveTargetFiles = true;
              }
              continue;
            }
            const inspection = await inspectSkillDeployment({
              ssotSkillDir,
              ssotTreeHash: skill.treeHash,
              targetRootDir: desc.rootDir,
              targetSkillsDir: desc.skillsDir,
              directory: skill.directory,
              deployedHash: skill.targets[desc.target]?.deployedHash,
              alwaysPresentRoot: desc.alwaysPresentRoot,
            });
            if (!inspection.present) continue;
            if (inspection.owned && inspection.mode === "symlink") {
              danglingTargets.push(desc);
            } else {
              hasLiveTargetFiles = true;
            }
          }
          if (!hasLiveTargetFiles) {
            for (const desc of danglingTargets) {
              await undeploySkillFromTarget({
                ssotSkillDir,
                ssotTreeHash: skill.treeHash,
                targetRootDir: desc.rootDir,
                targetSkillsDir: desc.skillsDir,
                directory: skill.directory,
                previousDeployedHash: skill.targets[desc.target]?.deployedHash,
                forceRemove: false,
                alwaysPresentRoot: desc.alwaysPresentRoot,
              }).catch(() => {});
            }
            delete nextSkills[skill.id];
            mutated = true;
            continue;
          }
          conflicts.push(`skill:${skill.directory}`);
          continue;
        }
        const updatedTargets = { ...skill.targets };
        let skillTouched = live.contentHash !== skill.contentHash || live.treeHash !== skill.treeHash;
        for (const desc of skillTargets) {
          const { target } = desc;
          const desired = skill.targets[target]?.enabled === true;
          if (desc.remote) continue;

          if (desired) {
            const outcome = await deploySkillToTarget({
              ssotSkillDir,
              ssotTreeHash: live.treeHash,
              targetRootDir: desc.rootDir,
              targetSkillsDir: desc.skillsDir,
              directory: skill.directory,
              deployMode: ledger.skillDeployMode,
              previousDeployedHash: skill.targets[target]?.deployedHash,
              forceOverwrite: false,
              alwaysPresentRoot: desc.alwaysPresentRoot,
            });
            if (outcome.status === "conflict") {
              conflicts.push(`${target}:${skill.directory}`);
              continue;
            }
            if (
              outcome.status === "synced" &&
              (outcome.changed ||
                skill.targets[target]?.deployedHash !== outcome.deployedHash ||
                skill.targets[target]?.deployMode !== outcome.mode)
            ) {
              mutated = true;
              skillTouched = true;
              updatedTargets[target] = {
                enabled: true,
                ...(outcome.deployedHash ? { deployedHash: outcome.deployedHash } : {}),
                ...(outcome.mode ? { deployMode: outcome.mode } : {}),
                updatedAt: now,
              };
            }
          } else {
            const outcome = await undeploySkillFromTarget({
              ssotSkillDir,
              ssotTreeHash: live.treeHash,
              targetRootDir: desc.rootDir,
              targetSkillsDir: desc.skillsDir,
              directory: skill.directory,
              previousDeployedHash: skill.targets[target]?.deployedHash,
              forceRemove: false,
              alwaysPresentRoot: desc.alwaysPresentRoot,
            });
            if (outcome.status === "conflict") {
              conflicts.push(`${target}:${skill.directory}`);
              continue;
            }
            if (outcome.status === "removed") {
              mutated = true;
              skillTouched = true;
              updatedTargets[target] = { enabled: false, updatedAt: now };
            }
          }
        }
        if (skillTouched) {
          mutated = true;
          nextSkills[skill.id] = {
            ...skill,
            name: live.name,
            ...(live.description ? { description: live.description } : {}),
            contentHash: live.contentHash,
            treeHash: live.treeHash,
            updatedAt: now,
            targets: updatedTargets,
          };
        }
      }

      if (!mutated) {
        const snapshot = await this.#buildSnapshot(ledger);
        return {
          status: conflicts.length > 0 ? "conflict" : "unchanged",
          ...(conflicts.length > 0 ? { message: `存在冲突未能自动覆盖：${conflicts.slice(0, 6).join(", ")}` } : {}),
          snapshot,
        };
      }

      const nextLedger: StoredLedger = {
        ...ledger,
        revision: ledger.revision + 1,
        mcpServers: nextMcpServers,
        skills: nextSkills,
      };
      await this.#saveLedger(nextLedger);
      const snapshot = await this.#buildSnapshot(nextLedger);
      this.#publish(snapshot);
      return {
        status: conflicts.length > 0 ? "conflict" : "applied",
        ...(conflicts.length > 0 ? { message: `部分条目存在冲突未能覆盖：${conflicts.slice(0, 6).join(", ")}` } : {}),
        snapshot,
      };
    });
  }

  /** Desktop-only full CRUD: create or update an MCP server definition and project to targets. */
  saveMcpServer(input: SaveMcpServerInput): Promise<ExtensionMutationResult> {
    return this.#serialize(async () => {
      const ledger = await this.#loadLedger();
      if (input.expectedRevision !== undefined && ledger.revision !== input.expectedRevision) {
        return {
          status: "conflict",
          message: "扩展配置已被并发修改，请刷新后重试",
          snapshot: await this.#buildSnapshot(ledger),
        };
      }

      const id = validateMcpServerId(input.id);
      const existing = ledger.mcpServers[id];
      if (input.create === true && existing) {
        throw new ExtensionError("mcp_already_exists", `MCP 服务 '${id}' 已存在`);
      }

      const spec = validateAndNormalizeMcpSpec(input.spec);
      const now = Date.now();
      const desiredMap: Partial<Record<ManagedExtensionTarget, boolean>> = {};
      for (const target of MANAGED_EXTENSION_TARGETS) {
        if (input.enabledTargets && Object.hasOwn(input.enabledTargets, target)) {
          desiredMap[target] = input.enabledTargets[target] === true;
        } else {
          desiredMap[target] = existing?.targets[target]?.enabled === true;
        }
      }

      const targetPathsMap = await resolveAllTargetPaths(this.#paths);
      const targetStates: Partial<Record<ManagedExtensionTarget, StoredMcpTargetState>> = { ...(existing?.targets ?? {}) };
      const warnings: string[] = [];

      for (const target of MANAGED_EXTENSION_TARGETS) {
        const wantEnabled = desiredMap[target] === true;
        const wasEnabled = existing?.targets[target]?.enabled === true;
        if (!wantEnabled && !wasEnabled) continue;

        const tInfo = await inspectTargetInfo(targetPathsMap[target], this.#paths);
        const outcome = await applyTargetMcpServer({
          targetPaths: targetPathsMap[target],
          target,
          isRemote: tInfo.remote,
          id,
          action: wantEnabled ? { mode: "enable", spec } : { mode: "disable", spec },
        });
        if (outcome.status === "conflict" || outcome.status === "unsupported") {
          warnings.push(`${target}: ${outcome.detail ?? outcome.status}`);
        }
        targetStates[target] = {
          enabled: wantEnabled,
          ...(wantEnabled && outcome.status === "synced" ? { baselineFingerprint: computeMcpFingerprint(spec, target) } : {}),
          updatedAt: now,
        };
      }

      const name = (input.name?.trim() || existing?.name || id).slice(0, 256);
      const description = input.description !== undefined
        ? (input.description.trim() ? input.description.trim().slice(0, 2_000) : undefined)
        : existing?.description;
      const homepage = input.homepage !== undefined
        ? (input.homepage.trim() ? input.homepage.trim().slice(0, 1_024) : undefined)
        : existing?.homepage;
      const docs = input.docs !== undefined
        ? (input.docs.trim() ? input.docs.trim().slice(0, 1_024) : undefined)
        : existing?.docs;
      const tags = input.tags !== undefined
        ? input.tags.map((t) => t.trim()).filter(Boolean).slice(0, 32)
        : existing?.tags ?? [];

      const record: StoredMcpServer = {
        id,
        name,
        spec,
        ...(description ? { description } : {}),
        ...(homepage ? { homepage } : {}),
        ...(docs ? { docs } : {}),
        tags,
        source: existing?.source ?? "manual",
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        targets: targetStates,
      };

      const nextLedger: StoredLedger = {
        ...ledger,
        revision: ledger.revision + 1,
        mcpServers: {
          ...ledger.mcpServers,
          [id]: record,
        },
      };
      await this.#saveLedger(nextLedger);
      const snapshot = await this.#buildSnapshot(nextLedger);
      this.#publish(snapshot);
      return {
        status: "applied",
        ...(warnings.length ? { message: warnings.join("；").slice(0, 512) } : {}),
        snapshot,
      };
    });
  }

  /** Desktop-only: removes a managed MCP server from native configs and ledger. */
  deleteMcpServer(id: string, expectedRevision?: number): Promise<ExtensionMutationResult> {
    return this.#serialize(async () => {
      const ledger = await this.#loadLedger();
      if (expectedRevision !== undefined && ledger.revision !== expectedRevision) {
        return {
          status: "conflict",
          message: "扩展配置已被并发修改，请刷新后重试",
          snapshot: await this.#buildSnapshot(ledger),
        };
      }
      const existing = ledger.mcpServers[id];
      if (!existing) {
        return { status: "unchanged", snapshot: await this.#buildSnapshot(ledger) };
      }

      // Never delete native Agent built-in entries (e.g. Codex node_repl) from native config files;
      // only clean up Orbis's own ledger if a built-in was previously recorded.
      if (this.#resolveMcpOrigin(existing) !== "builtin") {
        const targetPathsMap = await resolveAllTargetPaths(this.#paths);
        for (const target of MANAGED_EXTENSION_TARGETS) {
          const tInfo = await inspectTargetInfo(targetPathsMap[target], this.#paths);
          await applyTargetMcpServer({
            targetPaths: targetPathsMap[target],
            target,
            isRemote: tInfo.remote,
            id,
            action: { mode: "delete", spec: existing.spec },
          }).catch(() => {});
        }
      }

      const nextMcpServers = { ...ledger.mcpServers };
      delete nextMcpServers[id];
      const nextLedger: StoredLedger = {
        ...ledger,
        revision: ledger.revision + 1,
        mcpServers: nextMcpServers,
      };
      await this.#saveLedger(nextLedger);
      const snapshot = await this.#buildSnapshot(nextLedger);
      this.#publish(snapshot);
      return { status: "applied", snapshot };
    });
  }

  /** Desktop-only: installs or updates a Skill into `~/.agents/skills` and deploys to selected targets. */
  installSkill(input: InstallSkillInput): Promise<ExtensionMutationResult> {
    return this.#serialize(async () => {
      const ledger = await this.#loadLedger();
      if (input.expectedRevision !== undefined && ledger.revision !== input.expectedRevision) {
        return {
          status: "conflict",
          message: "扩展配置已被并发修改，请刷新后重试",
          snapshot: await this.#buildSnapshot(ledger),
        };
      }

      const directory = validateSkillDirectory(input.directory);
      const ssotRoot = resolveSkillsSsotDir(this.#paths);
      const existing = ledger.skills[directory];

      const staged = await stageSkillIntoSsot({
        ssotRoot,
        directory,
        sourceDir: input.sourceDir,
        inlineSkillMarkdown: input.markdown,
        extraFiles: input.extraFiles,
        overwriteExisting: input.overwriteExisting ?? Boolean(existing),
      });

      const now = Date.now();
      const ctx = await this.#resolveSkillTargetsContext();
      const targetStates: Partial<Record<ManagedSkillTarget, StoredSkillTargetState>> = { ...(existing?.targets ?? {}) };
      const warnings: string[] = [];

      for (const desc of ctx.allManagedSkillTargets) {
        const { target } = desc;
        const wantEnabled = input.enabledTargets && Object.hasOwn(input.enabledTargets, target)
          ? input.enabledTargets[target] === true
          : existing?.targets[target]?.enabled === true;
        const wasEnabled = existing?.targets[target]?.enabled === true;
        if (!wantEnabled && !wasEnabled) continue;

        if (desc.remote) {
          targetStates[target] = { enabled: wantEnabled, updatedAt: now };
          continue;
        }

        if (wantEnabled) {
          const outcome = await deploySkillToTarget({
            ssotSkillDir: staged.ssotPath,
            ssotTreeHash: staged.treeHash,
            targetRootDir: desc.rootDir,
            targetSkillsDir: desc.skillsDir,
            directory,
            deployMode: ledger.skillDeployMode,
            previousDeployedHash: existing?.targets[target]?.deployedHash,
            forceOverwrite: false,
            alwaysPresentRoot: desc.alwaysPresentRoot,
          });
          if (outcome.status === "conflict") {
            warnings.push(`${target}: ${outcome.detail ?? "目标路径冲突"}`);
          }
          targetStates[target] = {
            enabled: true,
            ...(outcome.deployedHash ? { deployedHash: outcome.deployedHash } : {}),
            ...(outcome.mode ? { deployMode: outcome.mode } : {}),
            updatedAt: now,
          };
        } else {
          await undeploySkillFromTarget({
            ssotSkillDir: staged.ssotPath,
            ssotTreeHash: staged.treeHash,
            targetRootDir: desc.rootDir,
            targetSkillsDir: desc.skillsDir,
            directory,
            previousDeployedHash: existing?.targets[target]?.deployedHash,
            forceRemove: false,
            alwaysPresentRoot: desc.alwaysPresentRoot,
          });
          targetStates[target] = { enabled: false, updatedAt: now };
        }
      }

      const name = (input.name?.trim() || staged.name).slice(0, 256);
      const description = input.description !== undefined
        ? (input.description.trim() ? input.description.trim().slice(0, 2_000) : undefined)
        : staged.description ?? existing?.description;
      const repoUrl = input.repoUrl !== undefined
        ? (input.repoUrl.trim() ? input.repoUrl.trim().slice(0, 1_024) : undefined)
        : existing?.repoUrl;

      const record: StoredSkill = {
        id: directory,
        directory,
        name,
        ...(description ? { description } : {}),
        contentHash: staged.contentHash,
        treeHash: staged.treeHash,
        ...(repoUrl ? { repoUrl } : {}),
        source: existing?.source ?? "manual",
        installedAt: existing?.installedAt ?? now,
        updatedAt: now,
        targets: targetStates,
      };

      const nextLedger: StoredLedger = {
        ...ledger,
        revision: ledger.revision + 1,
        skills: {
          ...ledger.skills,
          [directory]: record,
        },
      };
      await this.#saveLedger(nextLedger);
      const snapshot = await this.#buildSnapshot(nextLedger);
      this.#publish(snapshot);
      return {
        status: "applied",
        ...(warnings.length ? { message: warnings.join("；").slice(0, 512) } : {}),
        snapshot,
      };
    });
  }

  /** Desktop-only: removes a Skill from owned Agent directories (never deleting unmanaged OpenClaw/user files) and optionally removes SSOT folder. */
  deleteSkill(
    skillId: string,
    options: { keepSsotFiles?: boolean | undefined; expectedRevision?: number | undefined } = {},
  ): Promise<ExtensionMutationResult> {
    return this.#serialize(async () => {
      const ledger = await this.#loadLedger();
      if (options.expectedRevision !== undefined && ledger.revision !== options.expectedRevision) {
        return {
          status: "conflict",
          message: "扩展配置已被并发修改，请刷新后重试",
          snapshot: await this.#buildSnapshot(ledger),
        };
      }
      const existing = ledger.skills[skillId];
      if (!existing) {
        return { status: "unchanged", snapshot: await this.#buildSnapshot(ledger) };
      }

      const ssotRoot = resolveSkillsSsotDir(this.#paths);
      const ssotSkillDir = join(ssotRoot, existing.directory);
      const [ctx, liveMarkdown] = await Promise.all([
        this.#resolveSkillTargetsContext(),
        readFile(join(ssotSkillDir, "SKILL.md"), "utf8").catch(() => undefined),
      ]);
      const hermesBundledNames = await readHermesBundledManifest(ctx.targetPathsMap.hermes.skillsDir);
      const isBuiltin =
        this.#resolveSkillOrigin({
          skill: existing,
          ssotRoot,
          hermesSkillsDir: ctx.targetPathsMap.hermes.skillsDir,
          hermesBundledNames,
          markdown: liveMarkdown,
        }) === "builtin";

      if (!isBuiltin) {
        for (const desc of ctx.allManagedSkillTargets) {
          if (desc.remote) continue;
          await undeploySkillFromTarget({
            ssotSkillDir,
            ssotTreeHash: existing.treeHash,
            targetRootDir: desc.rootDir,
            targetSkillsDir: desc.skillsDir,
            directory: existing.directory,
            previousDeployedHash: existing.targets[desc.target]?.deployedHash,
            forceRemove: false,
            alwaysPresentRoot: desc.alwaysPresentRoot,
          }).catch(() => {});
        }

        if (!options.keepSsotFiles) {
          await rm(ssotSkillDir, { recursive: true, force: true }).catch(() => {});
        }
      }

      const nextSkills = { ...ledger.skills };
      delete nextSkills[skillId];
      const nextLedger: StoredLedger = {
        ...ledger,
        revision: ledger.revision + 1,
        skills: nextSkills,
      };
      await this.#saveLedger(nextLedger);
      const snapshot = await this.#buildSnapshot(nextLedger);
      this.#publish(snapshot);
      return { status: "applied", snapshot };
    });
  }

  /** Desktop-only: updates global skill deployment mode (`auto` | `symlink` | `copy`). */
  setSkillDeployMode(mode: SkillDeployMode, expectedRevision?: number): Promise<ExtensionMutationResult> {
    return this.#serialize(async () => {
      const ledger = await this.#loadLedger();
      if (expectedRevision !== undefined && ledger.revision !== expectedRevision) {
        return {
          status: "conflict",
          message: "扩展配置已被并发修改，请刷新后重试",
          snapshot: await this.#buildSnapshot(ledger),
        };
      }
      if (ledger.skillDeployMode === mode) {
        return { status: "unchanged", snapshot: await this.#buildSnapshot(ledger) };
      }
      const nextLedger: StoredLedger = {
        ...ledger,
        revision: ledger.revision + 1,
        skillDeployMode: mode,
      };
      await this.#saveLedger(nextLedger);
      const snapshot = await this.#buildSnapshot(nextLedger);
      this.#publish(snapshot);
      return { status: "applied", snapshot };
    });
  }

  /**
   * Desktop-only one-click import from existing native Agent configs/directories and/or `cc-switch`.
   * Preserves already-managed Orbis specs while unioning newly discovered target enablement flags.
   */
  importExtensions(options: ImportExtensionsOptions = {}): Promise<ImportExtensionsResult> {
    return this.#serialize(async () => {
      const ledger = await this.#loadLedger();
      if (options.expectedRevision !== undefined && ledger.revision !== options.expectedRevision) {
        return {
          status: "conflict",
          importedMcpIds: [],
          updatedMcpIds: [],
          importedSkillIds: [],
          updatedSkillIds: [],
          warnings: [],
          snapshot: await this.#buildSnapshot(ledger),
        };
      }

      const sources = options.sources ?? ["cc-switch", "native"];
      const syncAfterImport = options.syncAfterImport !== false;
      const warnings: string[] = [];
      const importedMcpIds: string[] = [];
      const updatedMcpIds: string[] = [];
      const importedSkillIds: string[] = [];
      const updatedSkillIds: string[] = [];

      const batches = [];
      if (sources.includes("cc-switch")) {
        batches.push(await scanCcSwitchForImport(this.#paths));
      }
      if (sources.includes("native")) {
        batches.push(await scanNativeExtensionsForImport(this.#paths, this.#stateDir));
      }

      const now = Date.now();
      const nextMcpServers: Record<string, StoredMcpServer> = { ...ledger.mcpServers };
      const nextSkills: Record<string, StoredSkill> = { ...ledger.skills };
      let changed = false;

      for (const batch of batches) {
        warnings.push(...batch.warnings);

        for (const candidate of batch.mcpServers) {
          const existing = nextMcpServers[candidate.id];
          if (!existing) {
            const targets: Partial<Record<ManagedExtensionTarget, StoredMcpTargetState>> = {};
            for (const target of MANAGED_EXTENSION_TARGETS) {
              if (candidate.enabledTargets[target] === true) {
                targets[target] = {
                  enabled: true,
                  baselineFingerprint: computeMcpFingerprint(candidate.spec, target),
                  updatedAt: now,
                };
              }
            }
            nextMcpServers[candidate.id] = {
              id: candidate.id,
              name: candidate.name,
              spec: candidate.spec,
              ...(candidate.description ? { description: candidate.description } : {}),
              ...(candidate.homepage ? { homepage: candidate.homepage } : {}),
              ...(candidate.docs ? { docs: candidate.docs } : {}),
              tags: [...candidate.tags],
              source: candidate.source,
              createdAt: now,
              updatedAt: now,
              targets,
            };
            importedMcpIds.push(candidate.id);
            changed = true;
          } else {
            let entryUpdated = false;
            const mergedTargets = { ...existing.targets };
            for (const target of MANAGED_EXTENSION_TARGETS) {
              if (candidate.enabledTargets[target] === true && mergedTargets[target]?.enabled !== true) {
                mergedTargets[target] = {
                  enabled: true,
                  baselineFingerprint: computeMcpFingerprint(existing.spec, target),
                  updatedAt: now,
                };
                entryUpdated = true;
              }
            }
            if (entryUpdated) {
              nextMcpServers[candidate.id] = {
                ...existing,
                updatedAt: now,
                targets: mergedTargets,
              };
              if (!importedMcpIds.includes(candidate.id) && !updatedMcpIds.includes(candidate.id)) {
                updatedMcpIds.push(candidate.id);
              }
              changed = true;
            }
          }
        }

        for (const candidate of batch.skills) {
          const existing = nextSkills[candidate.directory];
          const candidateTargetKeys = Object.keys(candidate.enabledTargets) as ManagedSkillTarget[];
          if (!existing) {
            const targets: Partial<Record<ManagedSkillTarget, StoredSkillTargetState>> = {};
            for (const target of candidateTargetKeys) {
              if (candidate.enabledTargets[target] === true) {
                targets[target] = {
                  enabled: true,
                  deployedHash: candidate.treeHash,
                  updatedAt: now,
                };
              }
            }
            nextSkills[candidate.directory] = {
              id: candidate.directory,
              directory: candidate.directory,
              name: candidate.name,
              ...(candidate.description ? { description: candidate.description } : {}),
              contentHash: candidate.contentHash,
              treeHash: candidate.treeHash,
              ...(candidate.repoUrl ? { repoUrl: candidate.repoUrl } : {}),
              source: candidate.source,
              installedAt: now,
              updatedAt: now,
              targets,
            };
            importedSkillIds.push(candidate.directory);
            changed = true;
          } else {
            let entryUpdated = false;
            const mergedTargets = { ...existing.targets };
            for (const target of candidateTargetKeys) {
              if (candidate.enabledTargets[target] === true && mergedTargets[target]?.enabled !== true) {
                mergedTargets[target] = {
                  enabled: true,
                  deployedHash: existing.treeHash,
                  updatedAt: now,
                };
                entryUpdated = true;
              }
            }
            if (entryUpdated) {
              nextSkills[candidate.directory] = {
                ...existing,
                updatedAt: now,
                targets: mergedTargets,
              };
              if (!importedSkillIds.includes(candidate.directory) && !updatedSkillIds.includes(candidate.directory)) {
                updatedSkillIds.push(candidate.directory);
              }
              changed = true;
            }
          }
        }
      }

      if (!changed) {
        return {
          status: "unchanged",
          importedMcpIds,
          updatedMcpIds,
          importedSkillIds,
          updatedSkillIds,
          warnings,
          snapshot: await this.#buildSnapshot(ledger),
        };
      }

      if (syncAfterImport) {
        const ssotRoot = resolveSkillsSsotDir(this.#paths);
        const targetPathsMap = await resolveAllTargetPaths(this.#paths);
        for (const server of Object.values(nextMcpServers)) {
          for (const target of MANAGED_EXTENSION_TARGETS) {
            if (server.targets[target]?.enabled !== true) continue;
            const tInfo = await inspectTargetInfo(targetPathsMap[target], this.#paths);
            const current = await inspectTargetMcpState({
              targetPaths: targetPathsMap[target],
              target,
              isRemote: tInfo.remote,
              id: server.id,
              desiredEnabled: true,
              spec: server.spec,
            });
            if (current.state === "drifted") {
              await applyTargetMcpServer({
                targetPaths: targetPathsMap[target],
                target,
                isRemote: tInfo.remote,
                id: server.id,
                action: { mode: "enable", spec: server.spec },
              }).catch(() => {});
            }
          }
        }
        const ctx = await this.#resolveSkillTargetsContext();
        for (const skill of Object.values(nextSkills)) {
          const ssotSkillDir = join(ssotRoot, skill.directory);
          for (const desc of ctx.allManagedSkillTargets) {
            const { target } = desc;
            if (skill.targets[target]?.enabled !== true || desc.remote) continue;
            const deployed = await deploySkillToTarget({
              ssotSkillDir,
              ssotTreeHash: skill.treeHash,
              targetRootDir: desc.rootDir,
              targetSkillsDir: desc.skillsDir,
              directory: skill.directory,
              deployMode: ledger.skillDeployMode,
              previousDeployedHash: skill.targets[target]?.deployedHash,
              forceOverwrite: false,
              alwaysPresentRoot: desc.alwaysPresentRoot,
            }).catch(() => undefined);
            if (deployed?.status === "synced") {
              skill.targets[target] = {
                enabled: true,
                ...(deployed.deployedHash ? { deployedHash: deployed.deployedHash } : {}),
                ...(deployed.mode ? { deployMode: deployed.mode } : {}),
                updatedAt: now,
              };
            }
          }
        }
      }

      const nextLedger: StoredLedger = {
        ...ledger,
        revision: ledger.revision + 1,
        mcpServers: nextMcpServers,
        skills: nextSkills,
      };
      await this.#saveLedger(nextLedger);
      const snapshot = await this.#buildSnapshot(nextLedger);
      this.#publish(snapshot);
      return {
        status: "applied",
        importedMcpIds,
        updatedMcpIds,
        importedSkillIds,
        updatedSkillIds,
        warnings,
        snapshot,
      };
    });
  }

  /** Re-publishes snapshot when Bot fleet roster (names, avatars, newly created bots) changes. */
  notifyBotTargetsChanged(): Promise<AgentExtensionsSnapshot> {
    return this.#serialize(async () => {
      const ledger = await this.#loadLedger();
      const snapshot = await this.#buildSnapshot(ledger);
      this.#publish(snapshot);
      return snapshot;
    });
  }

  /** Cleans up deleted secondary Bot target bindings from the ledger and publishes updated snapshot. */
  pruneBotTarget(botId: string): Promise<AgentExtensionsSnapshot> {
    return this.#serialize(async () => {
      const ledger = await this.#loadLedger();
      let target: BotSkillTarget;
      try {
        target = botSkillTargetId(botId);
      } catch {
        const snapshot = await this.#buildSnapshot(ledger);
        this.#publish(snapshot);
        return snapshot;
      }
      if (target === "bot:default") {
        const snapshot = await this.#buildSnapshot(ledger);
        this.#publish(snapshot);
        return snapshot;
      }
      const now = Date.now();
      let mutated = false;
      const nextSkills: Record<string, StoredSkill> = { ...ledger.skills };
      for (const skill of Object.values(ledger.skills)) {
        if (!Object.hasOwn(skill.targets, target)) continue;
        const nextTargets = { ...skill.targets };
        delete nextTargets[target];
        nextSkills[skill.id] = {
          ...skill,
          updatedAt: now,
          targets: nextTargets,
        };
        mutated = true;
      }
      const activeLedger: StoredLedger = mutated
        ? { ...ledger, revision: ledger.revision + 1, skills: nextSkills }
        : ledger;
      if (mutated) {
        await this.#saveLedger(activeLedger);
      }
      const snapshot = await this.#buildSnapshot(activeLedger);
      this.#publish(snapshot);
      return snapshot;
    });
  }
}
