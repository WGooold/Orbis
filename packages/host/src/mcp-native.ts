import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { type Document, isAlias, isMap, isNode, isPair, isScalar, isSeq, parseDocument, stringify as stringifyYaml, visit } from "yaml";
import type { AgentExtensionOrigin, AgentExtensionSyncState, ManagedExtensionTarget, McpTransportKind } from "@orbis/protocol";
import { classifyMcpServerOrigin } from "./extension-origin.js";
import {
  atomicWriteText,
  ensureFirstWriteBackup,
  isDirectory,
  isRegularFile,
  pathExists,
  type ResolvedTargetPaths,
} from "./extension-targets.js";
import { parseJson5, setJson5 } from "./json5-document.js";
import { normalizeTomlTables, setToml } from "./provider-toml.js";

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export type McpServerSpec =
  | {
      type: "stdio";
      command: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
    }
  | {
      type: "http" | "sse";
      url: string;
      headers?: Record<string, string>;
    };

export type NativeMcpObservation = {
  id: string;
  spec: McpServerSpec;
  enabled: boolean;
  fingerprint: string;
  origin: AgentExtensionOrigin;
};

export type TargetMcpInspection = {
  state: AgentExtensionSyncState;
  detail?: string;
  observedFingerprint?: string;
};

export class McpValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpValidationError";
  }
}

export class McpConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpConflictError";
  }
}

const PI_ID_PATTERN = /^[A-Za-z0-9_-]+$/u;
const DSH_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/u;
const DSH_MCP_PLUGIN_NAME = "@deepseek-ai/dsh-mcp-client";
const HERMES_EXTRA_KEYS = ["timeout", "connect_timeout", "tools", "sampling", "roots", "auth"] as const;
const PI_EXTRA_KEYS = ["timeout", "description", "exposure", "toolExposure", "oauth", "auth"] as const;
const CODEX_PRESERVED_KEYS = ["tool_timeout_sec", "startup_timeout_sec", "enabled_tools", "disabled_tools"] as const;
const KIMI_TRANSPORT_KEYS = new Set(["type", "transport", "command", "args", "cwd", "env", "url", "headers", "enabled"]);

export function validateMcpServerId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 128 || [...trimmed].some(ch => { const c = ch.charCodeAt(0); return c <= 0x1f || c === 0x7f; })) {
    throw new McpValidationError("MCP 服务 ID 必须为 1–128 个有效字符");
  }
  return trimmed;
}

function cleanStringRecord(raw: unknown, label: string): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) throw new McpValidationError(`${label} 必须是字符串键值对对象`);
  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (!key.trim()) continue;
    if (typeof value !== "string") {
      throw new McpValidationError(`${label}.${key} 的值必须是字符串`);
    }
    entries.push([key, value]);
  }
  if (!entries.length) return undefined;
  entries.sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries);
}

function cleanStringArray(raw: unknown, label: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
    throw new McpValidationError(`${label} 必须是字符串数组`);
  }
  return raw.length ? [...raw] : undefined;
}

function assertHttpUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new McpValidationError("远程 MCP 服务必须提供非空 URL");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new McpValidationError(`无效的 MCP URL：${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new McpValidationError(`MCP URL 仅支持 http:// 或 https://：${trimmed}`);
  }
  return trimmed;
}

/**
 * Validates and normalizes a raw MCP server object (canonical, cc-switch `server_config`,
 * OpenCode `local`/`remote`, Codex `http_headers`, Kimi `transport: "sse"`, Agy `serverUrl`, or DSH patch).
 */
export function validateAndNormalizeMcpSpec(raw: unknown): McpServerSpec {
  if (!isObject(raw)) {
    throw new McpValidationError("MCP 配置必须是 JSON 对象");
  }
  const source: Obj = isObject(raw["server"]) ? (raw["server"] as Obj) : raw;

  // OpenCode format: { type: "local", command: ["npx", "-y", "pkg"], environment: {...} }
  if (source["type"] === "local" && Array.isArray(source["command"])) {
    const cmdList = cleanStringArray(source["command"], "command");
    if (!cmdList?.length || !cmdList[0]!.trim()) {
      throw new McpValidationError("OpenCode local MCP 必须包含非空命令数组");
    }
    const env = cleanStringRecord(source["environment"] ?? source["env"], "env");
    const cwd = typeof source["cwd"] === "string" && source["cwd"].trim() ? source["cwd"].trim() : undefined;
    return {
      type: "stdio",
      command: cmdList[0]!.trim(),
      ...(cmdList.length > 1 ? { args: cmdList.slice(1) } : {}),
      ...(cwd ? { cwd } : {}),
      ...(env ? { env } : {}),
    };
  }

  if (source["type"] === "remote") {
    const url = assertHttpUrl(typeof source["url"] === "string" ? source["url"] : "");
    const headers = cleanStringRecord(source["headers"], "headers");
    return {
      type: "http",
      url,
      ...(headers ? { headers } : {}),
    };
  }

  const rawType = typeof source["type"] === "string" ? source["type"].trim().toLowerCase() : "";
  const rawTransport = typeof source["transport"] === "string" ? source["transport"].trim().toLowerCase() : "";
  const rawCommand = typeof source["command"] === "string" ? source["command"].trim() : "";
  const rawUrl = typeof source["url"] === "string"
    ? source["url"].trim()
    : typeof source["serverUrl"] === "string"
      ? source["serverUrl"].trim()
      : "";

  let inferredType: McpTransportKind;
  if (rawType === "sse" || rawTransport === "sse") {
    inferredType = "sse";
  } else if (rawType === "http" || rawType === "streamable-http" || rawTransport === "http" || rawTransport === "streamable-http") {
    inferredType = "http";
  } else if ((!rawType || rawType === "stdio") && !rawCommand && rawUrl) {
    // cc-switch rule: omitted or "stdio" type with empty command + non-empty url infers "http"
    inferredType = "http";
  } else if (!rawType || rawType === "stdio" || rawTransport === "stdio") {
    inferredType = "stdio";
  } else {
    throw new McpValidationError(`不支持的 MCP 传输类型：${rawType || rawTransport}`);
  }

  if (inferredType === "stdio") {
    if (!rawCommand) {
      throw new McpValidationError("stdio 类型的 MCP 服务必须提供非空 command");
    }
    const args = cleanStringArray(source["args"], "args");
    const cwd = typeof source["cwd"] === "string" && source["cwd"].trim() ? source["cwd"].trim() : undefined;
    const env = cleanStringRecord(source["env"], "env");
    return {
      type: "stdio",
      command: rawCommand,
      ...(args ? { args } : {}),
      ...(cwd ? { cwd } : {}),
      ...(env ? { env } : {}),
    };
  }

  const url = assertHttpUrl(rawUrl);
  const headers = cleanStringRecord(source["headers"] ?? source["http_headers"], "headers");
  return {
    type: inferredType,
    url,
    ...(headers ? { headers } : {}),
  };
}

/**
 * Computes a deterministic transport-level SHA-256 fingerprint across formats.
 * Note: Codex, Hermes, OpenCode, Agy, and DSH do not distinguish `http` vs `sse` on readback
 * when `type` is stripped; `forTarget` normalizes `sse` -> `http` on targets that erase the distinction.
 */
export function computeMcpFingerprint(spec: McpServerSpec, forTarget?: ManagedExtensionTarget): string {
  const normalized = validateAndNormalizeMcpSpec(spec);
  const effectiveType = (
    normalized.type === "sse" &&
    forTarget !== undefined &&
    ["codex", "opencode", "hermes"].includes(forTarget)
  ) ? "http" : normalized.type;
  const omitsCwd = forTarget === "opencode" || forTarget === "hermes";

  const canonical = normalized.type === "stdio"
    ? {
        type: "stdio",
        command: normalized.command,
        args: normalized.args ?? [],
        cwd: omitsCwd ? "" : (normalized.cwd ?? ""),
        env: normalized.env ?? {},
      }
    : {
        type: effectiveType,
        url: normalized.url,
        headers: normalized.headers ?? {},
      };
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

function normalizePiSlug(id: string): string {
  return id.replaceAll("-", "_");
}

async function targetInstalled(targetPaths: ResolvedTargetPaths): Promise<boolean> {
  if (await isDirectory(targetPaths.rootDir)) return true;
  if (targetPaths.alternateInstallProbePath && await isRegularFile(targetPaths.alternateInstallProbePath)) {
    return true;
  }
  return false;
}

async function readJson5FileOrEmpty(
  filePath: string,
  treatZeroByteAsEmptyObject = false,
): Promise<{ text: string; root: Obj; exists: boolean }> {
  if (!(await pathExists(filePath))) {
    return { text: "{\n}\n", root: {}, exists: false };
  }
  const text = await readFile(filePath, "utf8");
  if (treatZeroByteAsEmptyObject && text.trim().length === 0) {
    return { text: "{\n  \"mcpServers\": {}\n}\n", root: { mcpServers: {} }, exists: true };
  }
  const parsed = parseJson5(text);
  if (!isObject(parsed)) {
    throw new McpConflictError(`配置文件根节点不是 JSON 对象：${filePath}`);
  }
  return { text, root: parsed, exists: true };
}

// ─── DSH Multi-Profile Patch Helpers ──────────────────────────────────────────

async function resolveDshPatchPaths(dshRoot: string): Promise<string[]> {
  const profilesRoot = join(dshRoot, "profiles");
  const candidates: string[] = [
    join(profilesRoot, "web", "cordis.patch.yml"),
    join(profilesRoot, "desktop", "cordis.patch.yml"),
  ];
  for (const optionalProfile of ["headless", "acp"]) {
    const dir = join(profilesRoot, optionalProfile);
    const patch = join(dir, "cordis.patch.yml");
    if ((await isDirectory(dir)) || (await isRegularFile(patch))) {
      candidates.push(patch);
    }
  }
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const candidate of candidates) {
    const parent = dirname(candidate);
    const canonicalParent = await realpath(parent).catch(() => resolve(parent));
    const key = `${canonicalParent}/${join(candidate).split(/[\\/]/u).pop()!}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(candidate);
    }
  }
  return deduped;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function acquireLockFileSync(lockPath: string): () => void {
  const tryCreate = (): boolean => {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(fd, `${process.pid}\n`, "utf8");
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return false;
    }
  };

  if (!tryCreate()) {
    try {
      const existingPid = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
      if (!isProcessAlive(existingPid)) {
        unlinkSync(lockPath);
      }
    } catch {
      // Ignore concurrent cleanup race.
    }
    if (!tryCreate()) {
      throw new McpConflictError(`DeepSeek 配置文件正在被其他进程编辑：${lockPath}`);
    }
  }

  return () => {
    try {
      unlinkSync(lockPath);
    } catch {
      // Best-effort unlock.
    }
  };
}

function assertSafeDshYamlDocument(doc: ReturnType<typeof parseDocument>, filePath: string): void {
  if (doc.errors.length > 0) {
    throw new McpConflictError(`DeepSeek cordis.patch.yml 语法错误：${filePath}`);
  }
  visit(doc, (_key, node) => {
    if (isAlias(node)) {
      throw new McpConflictError(`拒绝修改含 YAML 别名（*）的 DeepSeek 配置：${filePath}`);
    }
    if (isNode(node)) {
      if (node.anchor) {
        throw new McpConflictError(`拒绝修改含 YAML 锚点（&）的 DeepSeek 配置：${filePath}`);
      }
      if (node.tag && !["!", "!!str", "!!int", "!!float", "!!bool", "!!null", "!!map", "!!seq"].includes(node.tag)) {
        throw new McpConflictError(`拒绝修改含自定义 YAML 标签（${node.tag}）的 DeepSeek 配置：${filePath}`);
      }
    }
  });
  if (doc.contents !== null && !isSeq(doc.contents)) {
    throw new McpConflictError(`DeepSeek cordis.patch.yml 顶层必须是数组：${filePath}`);
  }
}

type DshPluginEntry = {
  id?: string;
  name: string;
  disabled?: boolean;
  config?: Obj;
  [key: string]: unknown;
};

async function readDshPatchEntries(filePath: string): Promise<{ raw: string | undefined; entries: DshPluginEntry[] }> {
  if (!(await pathExists(filePath))) {
    return { raw: undefined, entries: [] };
  }
  const raw = await readFile(filePath, "utf8");
  if (!raw.trim()) {
    return { raw, entries: [] };
  }
  const doc = parseDocument(raw);
  assertSafeDshYamlDocument(doc, filePath);
  const json = doc.toJSON() as unknown;
  if (json === null || json === undefined) return { raw, entries: [] };
  if (!Array.isArray(json)) {
    throw new McpConflictError(`DeepSeek cordis.patch.yml 顶层必须是序列：${filePath}`);
  }
  for (const item of json) {
    if (!isObject(item) || typeof item["name"] !== "string") {
      throw new McpConflictError(`DeepSeek cordis.patch.yml 包含无法识别的插件项：${filePath}`);
    }
  }
  return { raw, entries: json as DshPluginEntry[] };
}

function extractDshMcpSpec(entry: DshPluginEntry): { serverName: string; spec: McpServerSpec; enabled: boolean } | undefined {
  if (entry.name !== DSH_MCP_PLUGIN_NAME || !isObject(entry.config)) return undefined;
  const serverName = typeof entry.config["serverName"] === "string" ? entry.config["serverName"].trim() : "";
  if (!serverName) return undefined;
  const spec = validateAndNormalizeMcpSpec(entry.config);
  const enabled = entry.disabled !== true && entry.config["disabled"] !== true && entry.config["enabled"] !== false;
  return { serverName, spec, enabled };
}

// ─── Per-Target Native Readers (Scan & Observe) ───────────────────────────────

export async function scanTargetNativeMcpServers(
  targetPaths: ResolvedTargetPaths,
): Promise<NativeMcpObservation[]> {
  if (!targetPaths.supportsMcp || !(await targetInstalled(targetPaths))) {
    return [];
  }

  switch (targetPaths.target) {
    case "claude": {
      const { root, exists } = await readJson5FileOrEmpty(targetPaths.mcpConfigPath!);
      if (!exists || !isObject(root["mcpServers"])) return [];
      const out: NativeMcpObservation[] = [];
      for (const [id, raw] of Object.entries(root["mcpServers"] as Obj)) {
        try {
          const spec = validateAndNormalizeMcpSpec(raw);
          const enabled = !(isObject(raw) && (raw["enabled"] === false || raw["disabled"] === true));
          out.push({ id, spec, enabled, fingerprint: computeMcpFingerprint(spec, "claude"), origin: classifyMcpServerOrigin({ id, spec, rawConfig: raw, sourceTarget: "claude" }) });
        } catch { /* Ignore malformed unmanaged entries during scan. */ }
      }
      return out;
    }

    case "pi": {
      const { root, exists } = await readJson5FileOrEmpty(targetPaths.mcpConfigPath!);
      if (!exists || !isObject(root["mcpServers"])) return [];
      const out: NativeMcpObservation[] = [];
      for (const [id, raw] of Object.entries(root["mcpServers"] as Obj)) {
        try {
          const spec = validateAndNormalizeMcpSpec(raw);
          const enabled = !(isObject(raw) && raw["enabled"] === false);
          out.push({ id, spec, enabled, fingerprint: computeMcpFingerprint(spec, "pi"), origin: classifyMcpServerOrigin({ id, spec, rawConfig: raw, sourceTarget: "pi" }) });
        } catch { /* Ignore malformed entries. */ }
      }
      return out;
    }

    case "agy": {
      const { root, exists } = await readJson5FileOrEmpty(targetPaths.mcpConfigPath!, true);
      if (!exists || !isObject(root["mcpServers"])) return [];
      const out: NativeMcpObservation[] = [];
      for (const [id, raw] of Object.entries(root["mcpServers"] as Obj)) {
        try {
          const spec = validateAndNormalizeMcpSpec(raw);
          const enabled = !(isObject(raw) && (raw["disabled"] === true || raw["enabled"] === false));
          out.push({ id, spec, enabled, fingerprint: computeMcpFingerprint(spec, "agy"), origin: classifyMcpServerOrigin({ id, spec, rawConfig: raw, sourceTarget: "agy" }) });
        } catch { /* Ignore malformed entries. */ }
      }
      return out;
    }

    case "kimiCode": {
      const { root, exists } = await readJson5FileOrEmpty(targetPaths.mcpConfigPath!);
      if (!exists || !isObject(root["mcpServers"])) return [];
      const out: NativeMcpObservation[] = [];
      for (const [id, raw] of Object.entries(root["mcpServers"] as Obj)) {
        try {
          const spec = validateAndNormalizeMcpSpec(raw);
          const enabled = !(isObject(raw) && (raw["enabled"] === false || raw["disabled"] === true));
          out.push({ id, spec, enabled, fingerprint: computeMcpFingerprint(spec, "kimiCode"), origin: classifyMcpServerOrigin({ id, spec, rawConfig: raw, sourceTarget: "kimiCode" }) });
        } catch { /* Ignore malformed entries. */ }
      }
      return out;
    }

    case "opencode": {
      const { root, exists } = await readJson5FileOrEmpty(targetPaths.mcpConfigPath!);
      if (!exists || !isObject(root["mcp"])) return [];
      const out: NativeMcpObservation[] = [];
      for (const [id, raw] of Object.entries(root["mcp"] as Obj)) {
        try {
          const spec = validateAndNormalizeMcpSpec(raw);
          const enabled = !(isObject(raw) && raw["enabled"] === false);
          out.push({ id, spec, enabled, fingerprint: computeMcpFingerprint(spec, "opencode"), origin: classifyMcpServerOrigin({ id, spec, rawConfig: raw, sourceTarget: "opencode" }) });
        } catch { /* Ignore malformed entries. */ }
      }
      return out;
    }

    case "codex": {
      const path = targetPaths.mcpConfigPath!;
      if (!(await pathExists(path))) return [];
      const text = await readFile(path, "utf8");
      if (!text.trim()) return [];
      const parsed = parseToml(text) as Obj;
      const merged = new Map<string, unknown>();
      const legacy = isObject(parsed["mcp"]) && isObject((parsed["mcp"] as Obj)["servers"])
        ? ((parsed["mcp"] as Obj)["servers"] as Obj)
        : undefined;
      if (legacy) {
        for (const [id, raw] of Object.entries(legacy)) merged.set(id, raw);
      }
      if (isObject(parsed["mcp_servers"])) {
        for (const [id, raw] of Object.entries(parsed["mcp_servers"] as Obj)) merged.set(id, raw);
      }
      const out: NativeMcpObservation[] = [];
      for (const [id, raw] of merged) {
        try {
          const spec = validateAndNormalizeMcpSpec(raw);
          const enabled = !(isObject(raw) && raw["enabled"] === false);
          out.push({ id, spec, enabled, fingerprint: computeMcpFingerprint(spec, "codex"), origin: classifyMcpServerOrigin({ id, spec, rawConfig: raw, sourceTarget: "codex" }) });
        } catch { /* Ignore malformed entries. */ }
      }
      return out;
    }

    case "hermes": {
      const path = targetPaths.mcpConfigPath!;
      if (!(await pathExists(path))) return [];
      const text = await readFile(path, "utf8");
      if (!text.trim()) return [];
      const doc = parseDocument(text, { version: "1.1" });
      if (doc.errors.length > 0) {
        throw new McpConflictError(`Hermes config.yaml 语法错误：${path}`);
      }
      const root = doc.toJSON() as unknown;
      if (!isObject(root) || !isObject(root["mcp_servers"])) return [];
      const out: NativeMcpObservation[] = [];
      for (const [id, raw] of Object.entries(root["mcp_servers"] as Obj)) {
        try {
          const spec = validateAndNormalizeMcpSpec(raw);
          const enabled = !(isObject(raw) && raw["enabled"] === false);
          out.push({ id, spec, enabled, fingerprint: computeMcpFingerprint(spec, "hermes"), origin: classifyMcpServerOrigin({ id, spec, rawConfig: raw, sourceTarget: "hermes" }) });
        } catch { /* Ignore malformed entries. */ }
      }
      return out;
    }

    case "dsh": {
      const patchPaths = await resolveDshPatchPaths(targetPaths.rootDir);
      const byServer = new Map<string, NativeMcpObservation>();
      for (const patchPath of patchPaths) {
        const { entries } = await readDshPatchEntries(patchPath);
        for (const entry of entries) {
          try {
            const extracted = extractDshMcpSpec(entry);
            if (!extracted) continue;
            byServer.set(extracted.serverName, {
              id: extracted.serverName,
              spec: extracted.spec,
              enabled: extracted.enabled,
              fingerprint: computeMcpFingerprint(extracted.spec, "dsh"),
              origin: classifyMcpServerOrigin({
                id: extracted.serverName,
                spec: extracted.spec,
                rawConfig: entry,
                sourceTarget: "dsh",
              }),
            });
          } catch { /* Ignore malformed unmanaged entries during scan. */ }
        }
      }
      return [...byServer.values()];
    }

    default:
      return [];
  }
}

export function checkTargetMcpCompatibility(
  target: ManagedExtensionTarget,
  id: string,
  spec: McpServerSpec,
): { compatible: true } | { compatible: false; state: "unsupported" | "conflict"; detail: string } {
  if (spec.type === "sse" && (target === "pi" || target === "agy" || target === "dsh")) {
    return {
      compatible: false,
      state: "unsupported",
      detail: `${target} 原生 MCP 不支持 SSE 传输，请改用 stdio 或 http`,
    };
  }
  if (target === "pi" && !PI_ID_PATTERN.test(id)) {
    return {
      compatible: false,
      state: "conflict",
      detail: "Pi MCP 服务 ID 仅允许字母、数字、下划线与连字符",
    };
  }
  if (target === "dsh" && !DSH_ID_PATTERN.test(id)) {
    return {
      compatible: false,
      state: "conflict",
      detail: "DeepSeek MCP 服务 ID 仅允许 1–32 位字母、数字、下划线与连字符",
    };
  }
  return { compatible: true };
}

export async function inspectTargetMcpState(input: {
  targetPaths: ResolvedTargetPaths;
  target: ManagedExtensionTarget;
  isRemote: boolean;
  id: string;
  desiredEnabled: boolean;
  spec: McpServerSpec;
}): Promise<TargetMcpInspection> {
  if (input.isRemote) {
    return {
      state: input.desiredEnabled ? "remote_skipped" : "disabled",
      ...(input.desiredEnabled ? { detail: "当前目标连接到远程主机，本机文件不同步" } : {}),
    };
  }

  const compat = checkTargetMcpCompatibility(input.target, input.id, input.spec);
  if (!compat.compatible) {
    return {
      state: input.desiredEnabled ? compat.state : "disabled",
      ...(input.desiredEnabled ? { detail: compat.detail } : {}),
    };
  }

  if (!(await targetInstalled(input.targetPaths))) {
    return {
      state: input.desiredEnabled ? "target_missing" : "disabled",
      ...(input.desiredEnabled ? { detail: "目标 Agent 配置目录尚未初始化" } : {}),
    };
  }

  try {
    if (input.target === "pi") {
      const { root, exists } = await readJson5FileOrEmpty(input.targetPaths.mcpConfigPath!);
      if (exists && isObject(root["mcpServers"])) {
        const collisionKey = Object.keys(root["mcpServers"] as Obj).find(
          (otherKey) => otherKey !== input.id && normalizePiSlug(otherKey) === normalizePiSlug(input.id),
        );
        if (collisionKey) {
          return {
            state: "conflict",
            detail: `与 Pi 原生配置中的 '${collisionKey}' 存在连字符/下划线同名冲突`,
          };
        }
      }
    }

    if (input.target === "dsh") {
      const patchPaths = await resolveDshPatchPaths(input.targetPaths.rootDir);
      const fingerprints = new Set<string>();
      let presentCount = 0;
      let existingPatchFileCount = 0;
      for (const patchPath of patchPaths) {
        const { raw, entries } = await readDshPatchEntries(patchPath);
        if (raw !== undefined) existingPatchFileCount++;
        const matching = entries.filter(
          (entry) => entry.name === DSH_MCP_PLUGIN_NAME && isObject(entry.config) && entry.config["serverName"] === input.id,
        );
        if (matching.length > 1) {
          return { state: "conflict", detail: `DeepSeek 配置中存在重复的 '${input.id}' 条目` };
        }
        if (matching[0]) {
          presentCount++;
          const extracted = extractDshMcpSpec(matching[0]);
          if (extracted?.enabled) {
            fingerprints.add(computeMcpFingerprint(extracted.spec, "dsh"));
          } else {
            fingerprints.add("disabled");
          }
        }
      }
      if (fingerprints.size > 1) {
        return {
          state: "conflict",
          detail: "DeepSeek 多个 profile 的 cordis.patch.yml 配置不一致，已停止自动覆盖",
        };
      }
      const expectedFp = computeMcpFingerprint(input.spec, "dsh");
      const partiallySynced = presentCount > 0 && existingPatchFileCount > 1 && presentCount !== existingPatchFileCount;
      if (!input.desiredEnabled) {
        if (presentCount === 0 || (fingerprints.size === 1 && fingerprints.has("disabled"))) {
          return { state: "disabled" };
        }
        return { state: "drifted", detail: "DeepSeek 原生配置中仍启用了该 MCP 服务" };
      }
      if (presentCount === 0 || fingerprints.has("disabled")) {
        return { state: "drifted", detail: "DeepSeek 原生配置中缺少或已停用该 MCP 服务" };
      }
      const observedFp = [...fingerprints][0]!;
      if (observedFp !== expectedFp) {
        return { state: "drifted", observedFingerprint: observedFp, detail: "DeepSeek 原生 MCP 参数已在外部修改" };
      }
      if (partiallySynced) {
        return { state: "drifted", observedFingerprint: observedFp, detail: "DeepSeek 部分 profile 尚未同步该 MCP 服务" };
      }
      return { state: "synced", observedFingerprint: observedFp };
    }

    const observations = await scanTargetNativeMcpServers(input.targetPaths);
    const observed = observations.find((item) => item.id === input.id);
    const expectedFp = computeMcpFingerprint(input.spec, input.target);

    if (!input.desiredEnabled) {
      if (!observed || !observed.enabled) {
        return { state: "disabled" };
      }
      return {
        state: "drifted",
        observedFingerprint: observed.fingerprint,
        detail: "原生配置中仍启用了该 MCP 服务",
      };
    }

    if (!observed || !observed.enabled) {
      return {
        state: "drifted",
        detail: "原生配置中缺少或已停用该 MCP 服务",
      };
    }

    if (observed.fingerprint === expectedFp) {
      return { state: "synced", observedFingerprint: observed.fingerprint };
    }
    return {
      state: "drifted",
      observedFingerprint: observed.fingerprint,
      detail: "原生 MCP 配置参数已在外部修改",
    };
  } catch (error) {
    return {
      state: "conflict",
      detail: error instanceof Error ? error.message.slice(0, 512) : "原生 MCP 配置无法安全解析",
    };
  }
}

// ─── Per-Target Native Writers ────────────────────────────────────────────────

export type ApplyMcpAction =
  | { mode: "enable"; spec: McpServerSpec }
  | { mode: "disable"; spec?: McpServerSpec | undefined }
  | { mode: "delete"; spec?: McpServerSpec | undefined };

export async function applyTargetMcpServer(input: {
  targetPaths: ResolvedTargetPaths;
  target: ManagedExtensionTarget;
  isRemote: boolean;
  id: string;
  action: ApplyMcpAction;
}): Promise<{ status: "synced" | "disabled" | "target_missing" | "remote_skipped" | "unsupported" | "conflict"; detail?: string }> {
  const id = validateMcpServerId(input.id);

  if (input.isRemote) {
    return input.action.mode === "enable"
      ? { status: "remote_skipped", detail: "当前目标连接到远程主机，本机文件不同步" }
      : { status: "disabled" };
  }

  if (input.action.mode === "enable") {
    const compat = checkTargetMcpCompatibility(input.target, id, input.action.spec);
    if (!compat.compatible) {
      return { status: compat.state, detail: compat.detail };
    }
  } else if (input.action.spec) {
    const compat = checkTargetMcpCompatibility(input.target, id, input.action.spec);
    if (!compat.compatible && compat.state === "unsupported") {
      return { status: "disabled" };
    }
  }

  if (!(await targetInstalled(input.targetPaths))) {
    return input.action.mode === "enable"
      ? { status: "target_missing", detail: "目标 Agent 配置目录尚未初始化" }
      : { status: "disabled" };
  }

  switch (input.target) {
    case "claude":
      return writeClaudeMcp(input.targetPaths.mcpConfigPath!, id, input.action);
    case "codex":
      return writeCodexMcp(input.targetPaths.mcpConfigPath!, id, input.action);
    case "opencode":
      return writeOpenCodeMcp(input.targetPaths.mcpConfigPath!, id, input.action);
    case "hermes":
      return writeHermesMcp(input.targetPaths.mcpConfigPath!, id, input.action);
    case "pi":
      return writePiMcp(input.targetPaths.mcpConfigPath!, id, input.action);
    case "agy":
      return writeAgyMcp(input.targetPaths.mcpConfigPath!, id, input.action);
    case "kimiCode":
      return writeKimiMcp(input.targetPaths.mcpConfigPath!, id, input.action);
    case "dsh":
      return writeDshMcp(input.targetPaths.rootDir, id, input.action);
  }
}

async function writeClaudeMcp(
  filePath: string,
  id: string,
  action: ApplyMcpAction,
): Promise<{ status: "synced" | "disabled" }> {
  const { text, exists } = await readJson5FileOrEmpty(filePath);
  if (action.mode !== "enable") {
    if (!exists) return { status: "disabled" };
    const next = setJson5(text, ["mcpServers", id], undefined);
    if (next !== text) {
      await ensureFirstWriteBackup(filePath);
      await atomicWriteText(filePath, next);
    }
    return { status: "disabled" };
  }

  const spec = validateAndNormalizeMcpSpec(action.spec);
  const entry: Obj = spec.type === "stdio"
    ? {
        type: "stdio",
        command: spec.command,
        ...(spec.args?.length ? { args: spec.args } : {}),
        ...(spec.cwd ? { cwd: spec.cwd } : {}),
        ...(spec.env && Object.keys(spec.env).length ? { env: spec.env } : {}),
      }
    : {
        type: spec.type,
        url: spec.url,
        ...(spec.headers && Object.keys(spec.headers).length ? { headers: spec.headers } : {}),
      };
  const next = setJson5(text, ["mcpServers", id], entry);
  if (next !== text || !exists) {
    await ensureFirstWriteBackup(filePath);
    await atomicWriteText(filePath, next);
  }
  return { status: "synced" };
}

async function writeCodexMcp(
  filePath: string,
  id: string,
  action: ApplyMcpAction,
): Promise<{ status: "synced" | "disabled" }> {
  const exists = await pathExists(filePath);
  const rawText = exists ? await readFile(filePath, "utf8") : "";
  let text = rawText.trim() ? normalizeTomlTables(rawText) : rawText;

  if (action.mode !== "enable") {
    if (!exists || !text.trim()) return { status: "disabled" };
    let next = setToml(text, ["mcp_servers", id], undefined);
    next = setToml(next, ["mcp", "servers", id], undefined);
    if (next !== rawText) {
      await ensureFirstWriteBackup(filePath);
      await atomicWriteText(filePath, next);
    }
    return { status: "disabled" };
  }

  const parsed = text.trim() ? (parseToml(text) as Obj) : {};
  const existing = isObject(parsed["mcp_servers"]) && isObject((parsed["mcp_servers"] as Obj)[id])
    ? ((parsed["mcp_servers"] as Obj)[id] as Obj)
    : {};

  const preserved: Obj = {};
  for (const key of CODEX_PRESERVED_KEYS) {
    if (Object.hasOwn(existing, key) && existing[key] !== undefined) {
      preserved[key] = existing[key];
    }
  }

  const spec = validateAndNormalizeMcpSpec(action.spec);
  // Codex 0.158+ rejects unknown `type`, `timeout`, `autoApprove`, and mixed transport fields.
  const entry: Obj = spec.type === "stdio"
    ? {
        command: spec.command,
        ...(spec.args?.length ? { args: spec.args } : {}),
        ...(spec.cwd ? { cwd: spec.cwd } : {}),
        ...(spec.env && Object.keys(spec.env).length ? { env: spec.env } : {}),
        ...preserved,
      }
    : {
        url: spec.url,
        ...(spec.headers && Object.keys(spec.headers).length ? { http_headers: spec.headers } : {}),
        ...preserved,
      };

  // Clean legacy [mcp.servers.<id>] first, then write [mcp_servers.<id>]
  if (text.trim()) {
    text = setToml(text, ["mcp", "servers", id], undefined);
  }
  const next = setToml(text, ["mcp_servers", id], entry);
  if (next !== rawText || !exists) {
    await ensureFirstWriteBackup(filePath);
    await atomicWriteText(filePath, next);
  }
  return { status: "synced" };
}

async function writeOpenCodeMcp(
  filePath: string,
  id: string,
  action: ApplyMcpAction,
): Promise<{ status: "synced" | "disabled" }> {
  const defaultSource = "{\n  \"$schema\": \"https://opencode.ai/config.json\"\n}\n";
  const exists = await pathExists(filePath);
  const rawText = exists ? await readFile(filePath, "utf8") : defaultSource;
  const root = parseJson5(rawText);
  if (!isObject(root)) {
    throw new McpConflictError(`OpenCode 配置文件根节点必须是对象：${filePath}`);
  }

  let workingText = rawText;
  if (Object.hasOwn(root, "mcp") && !isObject(root["mcp"])) {
    workingText = setJson5(workingText, ["mcp"], {});
  }

  if (action.mode !== "enable") {
    if (!exists) return { status: "disabled" };
    const next = setJson5(workingText, ["mcp", id], undefined);
    if (next !== rawText) {
      await ensureFirstWriteBackup(filePath);
      await atomicWriteText(filePath, next);
    }
    return { status: "disabled" };
  }

  const existingMcp = isObject(root["mcp"]) && isObject((root["mcp"] as Obj)[id])
    ? ((root["mcp"] as Obj)[id] as Obj)
    : {};
  const preserved: Obj = {};
  if (typeof existingMcp["timeout"] === "number") {
    preserved["timeout"] = existingMcp["timeout"];
  }

  const spec = validateAndNormalizeMcpSpec(action.spec);
  const entry: Obj = spec.type === "stdio"
    ? {
        type: "local",
        command: [spec.command, ...(spec.args ?? [])],
        ...(spec.env && Object.keys(spec.env).length ? { environment: spec.env } : {}),
        enabled: true,
        ...preserved,
      }
    : {
        type: "remote",
        url: spec.url,
        ...(spec.headers && Object.keys(spec.headers).length ? { headers: spec.headers } : {}),
        enabled: true,
        ...preserved,
      };

  const next = setJson5(workingText, ["mcp", id], entry);
  if (next !== rawText || !exists) {
    await ensureFirstWriteBackup(filePath);
    await atomicWriteText(filePath, next);
  }
  return { status: "synced" };
}

async function writeHermesMcp(
  filePath: string,
  id: string,
  action: ApplyMcpAction,
): Promise<{ status: "synced" | "disabled" }> {
  const exists = await pathExists(filePath);
  const rawText = exists ? await readFile(filePath, "utf8") : "";

  if (action.mode !== "enable") {
    if (!exists || !rawText.trim()) return { status: "disabled" };
    const doc = parseDocument(rawText, { version: "1.1" });
    if (doc.errors.length > 0) throw new McpConflictError(`Hermes config.yaml 语法错误：${filePath}`);
    if (!isMap(doc.contents)) return { status: "disabled" };
    const servers = doc.get("mcp_servers", true);
    if (!isMap(servers) || !servers.has(id)) return { status: "disabled" };
    servers.delete(id);
    if (servers.items.length === 0) doc.delete("mcp_servers");
    const next = doc.toString();
    await ensureFirstWriteBackup(filePath);
    await atomicWriteText(filePath, next);
    return { status: "disabled" };
  }

  const doc: Document = rawText.trim()
    ? parseDocument(rawText, { version: "1.1" })
    : parseDocument("{}\n", { version: "1.1" });
  if (doc.errors.length > 0) throw new McpConflictError(`Hermes config.yaml 语法错误：${filePath}`);
  if (doc.contents === null) {
    doc.contents = doc.createNode({});
  }
  if (!isMap(doc.contents)) {
    throw new McpConflictError(`Hermes config.yaml 根节点必须是映射：${filePath}`);
  }

  const rootJson = (doc.toJSON() as Obj | null) ?? {};
  const existingEntry = isObject(rootJson["mcp_servers"]) && isObject((rootJson["mcp_servers"] as Obj)[id])
    ? ((rootJson["mcp_servers"] as Obj)[id] as Obj)
    : {};
  const preserved: Obj = {};
  for (const key of HERMES_EXTRA_KEYS) {
    if (Object.hasOwn(existingEntry, key) && existingEntry[key] !== undefined) {
      preserved[key] = existingEntry[key];
    }
  }

  const spec = validateAndNormalizeMcpSpec(action.spec);
  // Hermes does not use a `type` field on mcp_servers entries.
  const entry: Obj = spec.type === "stdio"
    ? {
        command: spec.command,
        ...(spec.args?.length ? { args: spec.args } : {}),
        ...(spec.env && Object.keys(spec.env).length ? { env: spec.env } : {}),
        enabled: true,
        ...preserved,
      }
    : {
        url: spec.url,
        ...(spec.headers && Object.keys(spec.headers).length ? { headers: spec.headers } : {}),
        enabled: true,
        ...preserved,
      };

  const serversNode = doc.get("mcp_servers", true);
  if (!isMap(serversNode)) {
    doc.set("mcp_servers", doc.createNode({ [id]: entry }));
  } else {
    serversNode.set(id, doc.createNode(entry));
  }
  const next = doc.toString();
  if (next !== rawText || !exists) {
    await ensureFirstWriteBackup(filePath);
    await atomicWriteText(filePath, next);
  }
  return { status: "synced" };
}

async function writePiMcp(
  filePath: string,
  id: string,
  action: ApplyMcpAction,
): Promise<{ status: "synced" | "disabled" | "unsupported" | "conflict"; detail?: string }> {
  if (!PI_ID_PATTERN.test(id)) {
    return { status: "conflict", detail: "Pi MCP 服务 ID 仅允许字母、数字、下划线与连字符" };
  }

  const { text, root, exists } = await readJson5FileOrEmpty(filePath);
  const servers = isObject(root["mcpServers"]) ? (root["mcpServers"] as Obj) : {};

  const collisionKey = Object.keys(servers).find(
    (otherKey) => otherKey !== id && normalizePiSlug(otherKey) === normalizePiSlug(id),
  );
  if (collisionKey) {
    return {
      status: "conflict",
      detail: `与 Pi 原生配置中的 '${collisionKey}' 存在连字符/下划线同名冲突`,
    };
  }

  if (action.mode === "disable") {
    // Pi rule: unchecking preserves Pi-specific native fields by setting enabled: false in place.
    if (!exists || !isObject(servers[id])) return { status: "disabled" };
    const disabledEntry: Obj = { ...(servers[id] as Obj), enabled: false };
    const next = setJson5(text, ["mcpServers", id], disabledEntry);
    if (next !== text) {
      await ensureFirstWriteBackup(filePath);
      await atomicWriteText(filePath, next);
    }
    return { status: "disabled" };
  }

  if (action.mode === "delete") {
    if (!exists || !isObject(servers[id])) return { status: "disabled" };
    const existingObj = servers[id] as Obj;
    if (existingObj["enabled"] === false && action.spec) {
      try {
        const existingFp = computeMcpFingerprint(validateAndNormalizeMcpSpec(existingObj), "pi");
        const managedFp = computeMcpFingerprint(action.spec, "pi");
        if (existingFp !== managedFp) {
          return { status: "disabled" };
        }
      } catch {
        return { status: "disabled" };
      }
    }
    const next = setJson5(text, ["mcpServers", id], undefined);
    if (next !== text) {
      await ensureFirstWriteBackup(filePath);
      await atomicWriteText(filePath, next);
    }
    return { status: "disabled" };
  }

  const spec = validateAndNormalizeMcpSpec(action.spec);
  if (spec.type === "sse") {
    return { status: "unsupported", detail: "Pi 原生 MCP 不支持 SSE 传输" };
  }

  const existingObj = isObject(servers[id]) ? (servers[id] as Obj) : {};
  const preserved: Obj = {};
  for (const key of PI_EXTRA_KEYS) {
    if (Object.hasOwn(existingObj, key) && existingObj[key] !== undefined) {
      preserved[key] = existingObj[key];
    }
  }

  const defaultExposureField =
    id === "orbis-desktop" && preserved["exposure"] === undefined && preserved["toolExposure"] === undefined
      ? { exposure: "direct" }
      : {};

  const entry: Obj = spec.type === "stdio"
    ? {
        command: spec.command,
        ...(spec.args?.length ? { args: spec.args } : {}),
        ...(spec.cwd ? { cwd: spec.cwd } : {}),
        ...(spec.env && Object.keys(spec.env).length ? { env: spec.env } : {}),
        enabled: true,
        ...defaultExposureField,
        ...preserved,
      }
    : {
        type: "http",
        url: spec.url,
        ...(spec.headers && Object.keys(spec.headers).length ? { headers: spec.headers } : {}),
        enabled: true,
        ...defaultExposureField,
        ...preserved,
      };

  const next = setJson5(text, ["mcpServers", id], entry);
  if (next !== text || !exists) {
    await ensureFirstWriteBackup(filePath);
    await atomicWriteText(filePath, next);
  }
  return { status: "synced" };
}

async function writeAgyMcp(
  filePath: string,
  id: string,
  action: ApplyMcpAction,
): Promise<{ status: "synced" | "disabled" | "unsupported"; detail?: string }> {
  const { text, root, exists } = await readJson5FileOrEmpty(filePath, true);
  const servers = isObject(root["mcpServers"]) ? (root["mcpServers"] as Obj) : {};

  if (action.mode === "delete") {
    if (!exists || !Object.hasOwn(servers, id)) return { status: "disabled" };
    const next = setJson5(text, ["mcpServers", id], undefined);
    if (next !== text) {
      await ensureFirstWriteBackup(filePath);
      await atomicWriteText(filePath, next);
    }
    return { status: "disabled" };
  }

  if (action.mode === "disable") {
    if (!exists || !isObject(servers[id])) return { status: "disabled" };
    const clone: Obj = { ...(servers[id] as Obj) };
    delete clone["type"];
    delete clone["enabled"];
    if (typeof clone["serverUrl"] === "string" && !clone["url"]) {
      clone["url"] = clone["serverUrl"];
    }
    delete clone["serverUrl"];
    clone["disabled"] = true;
    const next = setJson5(text, ["mcpServers", id], clone);
    if (next !== text) {
      await ensureFirstWriteBackup(filePath);
      await atomicWriteText(filePath, next);
    }
    return { status: "disabled" };
  }

  const spec = validateAndNormalizeMcpSpec(action.spec);
  if (spec.type === "sse") {
    return { status: "unsupported", detail: "Antigravity 原生 MCP 不支持 SSE 传输" };
  }

  const entry: Obj = spec.type === "stdio"
    ? {
        command: spec.command,
        ...(spec.args?.length ? { args: spec.args } : {}),
        ...(spec.cwd ? { cwd: spec.cwd } : {}),
        ...(spec.env && Object.keys(spec.env).length ? { env: spec.env } : {}),
        disabled: false,
      }
    : {
        url: spec.url,
        ...(spec.headers && Object.keys(spec.headers).length ? { headers: spec.headers } : {}),
        disabled: false,
      };

  const next = setJson5(text, ["mcpServers", id], entry);
  if (next !== text || !exists) {
    await ensureFirstWriteBackup(filePath);
    await atomicWriteText(filePath, next);
  }
  return { status: "synced" };
}

async function writeKimiMcp(
  filePath: string,
  id: string,
  action: ApplyMcpAction,
): Promise<{ status: "synced" | "disabled" }> {
  const { text, root, exists } = await readJson5FileOrEmpty(filePath);
  const servers = isObject(root["mcpServers"]) ? (root["mcpServers"] as Obj) : {};

  if (action.mode !== "enable") {
    if (!exists || !Object.hasOwn(servers, id)) return { status: "disabled" };
    const next = setJson5(text, ["mcpServers", id], undefined);
    if (next !== text) {
      await ensureFirstWriteBackup(filePath);
      await atomicWriteText(filePath, next);
    }
    return { status: "disabled" };
  }

  const existingObj = isObject(servers[id]) ? (servers[id] as Obj) : {};
  const preserved: Obj = {};
  for (const [key, value] of Object.entries(existingObj)) {
    if (!KIMI_TRANSPORT_KEYS.has(key) && value !== undefined) {
      preserved[key] = value;
    }
  }

  const spec = validateAndNormalizeMcpSpec(action.spec);
  const entry: Obj = spec.type === "stdio"
    ? {
        command: spec.command,
        ...(spec.args?.length ? { args: spec.args } : {}),
        ...(spec.cwd ? { cwd: spec.cwd } : {}),
        ...(spec.env && Object.keys(spec.env).length ? { env: spec.env } : {}),
        ...preserved,
      }
    : spec.type === "sse"
      ? {
          transport: "sse",
          url: spec.url,
          ...(spec.headers && Object.keys(spec.headers).length ? { headers: spec.headers } : {}),
          enabled: true,
          ...preserved,
        }
      : {
          type: "http",
          url: spec.url,
          ...(spec.headers && Object.keys(spec.headers).length ? { headers: spec.headers } : {}),
          ...preserved,
        };

  const next = setJson5(text, ["mcpServers", id], entry);
  if (next !== text || !exists) {
    await ensureFirstWriteBackup(filePath);
    await atomicWriteText(filePath, next);
  }
  return { status: "synced" };
}

async function writeDshMcp(
  dshRoot: string,
  id: string,
  action: ApplyMcpAction,
): Promise<{ status: "synced" | "disabled" | "unsupported" | "conflict"; detail?: string }> {
  if (!DSH_ID_PATTERN.test(id)) {
    return { status: "conflict", detail: "DeepSeek MCP 服务 ID 仅允许 1–32 位字母、数字、下划线与连字符" };
  }
  if (action.mode === "enable" && action.spec.type === "sse") {
    return { status: "unsupported", detail: "DeepSeek 原生 MCP 不支持 SSE 传输" };
  }

  const patchPaths = await resolveDshPatchPaths(dshRoot);
  for (const patchPath of patchPaths) {
    await mkdir(dirname(patchPath), { recursive: true });
  }

  const releases: (() => void)[] = [];
  const snapshots: { path: string; previous: string | undefined }[] = [];
  try {
    for (const patchPath of patchPaths) {
      releases.push(acquireLockFileSync(`${patchPath}.lock`));
    }

    const loaded: { path: string; raw: string | undefined; entries: DshPluginEntry[] }[] = [];
    const seenFingerprints = new Set<string>();
    for (const patchPath of patchPaths) {
      const state = await readDshPatchEntries(patchPath);
      loaded.push({ path: patchPath, ...state });
      const matches = state.entries.filter(
        (entry) => entry.name === DSH_MCP_PLUGIN_NAME && isObject(entry.config) && entry.config["serverName"] === id,
      );
      if (matches.length > 1) {
        return { status: "conflict", detail: `DeepSeek 配置中存在多个同名 '${id}' 插件项` };
      }
      if (matches[0]) {
        const extracted = extractDshMcpSpec(matches[0]);
        seenFingerprints.add(extracted ? `${extracted.enabled}:${computeMcpFingerprint(extracted.spec, "dsh")}` : "raw");
      }
    }

    if (seenFingerprints.size > 1) {
      return {
        status: "conflict",
        detail: "DeepSeek 多个 profile 中的同名 MCP 配置内容不一致，拒绝覆盖",
      };
    }

    const plannedWrites: { path: string; raw: string | undefined; nextText: string }[] = [];
    for (const item of loaded) {
      if (action.mode !== "enable") {
        if (item.raw === undefined) continue;
        const filtered = item.entries.filter(
          (entry) => !(entry.name === DSH_MCP_PLUGIN_NAME && isObject(entry.config) && entry.config["serverName"] === id),
        );
        if (filtered.length === item.entries.length) continue;
        const nextText = filtered.length === 0 ? "[]\n" : stringifyYaml(filtered);
        plannedWrites.push({ path: item.path, raw: item.raw, nextText });
        continue;
      }

      const spec = validateAndNormalizeMcpSpec(action.spec);
      const nextEntries = [...item.entries];
      const existingIdx = nextEntries.findIndex(
        (entry) => entry.name === DSH_MCP_PLUGIN_NAME && isObject(entry.config) && entry.config["serverName"] === id,
      );
      const existingEntry = existingIdx >= 0 ? nextEntries[existingIdx] : undefined;
      const existingConfig = isObject(existingEntry?.config) ? (existingEntry.config as Obj) : {};
      const preservedConfig: Obj = {};
      for (const [k, v] of Object.entries(existingConfig)) {
        if (!["serverName", "transport", "type", "command", "args", "cwd", "env", "url", "headers", "disabled", "enabled"].includes(k)) {
          preservedConfig[k] = v;
        }
      }

      const nextConfig: Obj = spec.type === "stdio"
        ? {
            ...preservedConfig,
            serverName: id,
            transport: "stdio",
            command: spec.command,
            ...(spec.args?.length ? { args: spec.args } : {}),
            ...(spec.cwd ? { cwd: spec.cwd } : {}),
            ...(spec.env && Object.keys(spec.env).length ? { env: spec.env } : {}),
          }
        : {
            ...preservedConfig,
            serverName: id,
            transport: "streamable-http",
            url: spec.url,
            ...(spec.headers && Object.keys(spec.headers).length ? { headers: spec.headers } : {}),
          };

      const pluginEntry: DshPluginEntry = {
        ...(existingEntry ?? {}),
        id: typeof existingEntry?.id === "string" && existingEntry.id.trim() ? existingEntry.id : `orbis-mcp-${id}`,
        name: DSH_MCP_PLUGIN_NAME,
        config: nextConfig,
      };
      delete pluginEntry.disabled;

      if (existingIdx >= 0) {
        nextEntries[existingIdx] = pluginEntry;
      } else {
        nextEntries.push(pluginEntry);
      }

      const nextText = nextEntries.length === 0 ? "[]\n" : stringifyYaml(nextEntries);
      if (nextText !== item.raw) {
        plannedWrites.push({ path: item.path, raw: item.raw, nextText });
      }
    }

    try {
      for (const write of plannedWrites) {
        snapshots.push({ path: write.path, previous: write.raw });
        await ensureFirstWriteBackup(write.path);
        await atomicWriteText(write.path, write.nextText);
      }
    } catch (writeError) {
      for (const snap of snapshots.reverse()) {
        if (snap.previous === undefined) {
          await rm(snap.path, { force: true }).catch(() => {});
        } else {
          await atomicWriteText(snap.path, snap.previous).catch(() => {});
        }
      }
      throw writeError;
    }

    return { status: action.mode === "enable" ? "synced" : "disabled" };
  } finally {
    for (const release of releases.reverse()) release();
  }
}

export { isScalar, isPair };
