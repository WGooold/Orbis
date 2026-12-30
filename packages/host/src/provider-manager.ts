import { randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { isSeq, parseDocument } from "yaml";
import type { AgentKind, HostProviderSummary, SubscriptionQuota } from "@orbis/protocol";
import { backfillClaude, claudeOfficial, prepareClaude, validateClaudeConfig } from "./provider-claude.js";
import { claudeSubscriptionCredentials, codexSubscriptionCredentials, querySubscriptionQuota } from "./subscription-quota.js";
import { ProviderError } from "./provider-error.js";
import { backfillCodex, codexEnvOverridesOfficial, codexHasNativeSetup, codexOfficial, defaultCodexPreferences, extractCodexCommon, prepareCodex, type CodexPreferences } from "./provider-codex.js";
import { normalizeTomlTables } from "./provider-toml.js";
import { validateUsageScript, type UsageScript } from "./provider-usage.js";
import { backfillCatalog, catalogFilename, catalogSpecs, managedCatalogPath, prepareCatalog } from "./provider-catalog.js";
import { CodexOAuthAccounts, managedAuthMarker, tokenClaims, type CodexNativeLoginInfo, type ManagedAuthMarker, type OAuthAccount } from "./provider-oauth.js";
import { ClaudeOAuthAccounts, type ClaudeLoginRunner, type ClaudeNativeLoginInfo, type ClaudeOAuthAccount } from "./claude-oauth.js";
import { CodexProxy, type ProxySnapshot } from "./codex-proxy.js";
import { defaultProxyPreferences, proxyPreferences, proxyRoute, projectProxy, restoreProxy, upstreamFormat, validateCodexRouting, type ProxyPreferences, type ProxyTakeover } from "./provider-proxy-config.js";
import { publicProviderAuthentication, publicProviderHealth, publicProviderRouting, publicProviderUsage } from "./provider-public-state.js";
import type { UsageSnapshot } from "./provider-usage-cache.js";
import { isNativeProviderKind, kimiOfficial, nativeProviderFile, nativeProviderRoot, openCodeV2, readNativeProviders, selectNativeProvider, validateNativeProvider, writeNativeProvider, type NativeLive, type NativeProviderKind } from "./provider-native.js";
export { ProviderError } from "./provider-error.js";

type ObjectValue = Record<string, unknown>;
export type ManagedAuthProvider = "codex_oauth" | "claude_oauth";
export type ProviderMetadata = { category?: string; notes?: string; websiteUrl?: string; icon?: string; sortIndex?: number; commonConfigEnabled?: boolean; usageScript?: UsageScript; authBinding?: { source: "managed_account"; authProvider: ManagedAuthProvider; accountId?: string } | null };
export type ProviderProfile = { id: string; kind: AgentKind; name: string; config: ObjectValue; nativeFormat?: "v2" } & ProviderMetadata;
export type ProviderSummary = { id: string; kind: AgentKind; name: string; enabled: boolean; mode: "exclusive" | "additive"; official?: boolean; subscriptionSupported?: boolean; globalDefault?: boolean; canSetDefault?: boolean; readOnly?: boolean; category?: string | undefined; notes?: string | undefined; websiteUrl?: string | undefined; icon?: string | undefined; sortIndex?: number | undefined; authProvider?: ManagedAuthProvider | undefined; accountId?: string | undefined };
export type ManagedAccountEntry = {
  id: string;
  kind: "codex" | "claude";
  label: string;
  email: string;
  displayName?: string;
  detail?: string;
  planType?: string;
  authenticatedAt: number;
  isDefault?: boolean;
  needsSignIn?: boolean;
  active: boolean;
  providerId: string | null;
};
export type ManagedAccountsState = {
  kind: "codex" | "claude";
  activeAccountId: string | null;
  activeMode: "managed" | "native" | "third_party";
  activeProviderId: string | null;
  nativeProviderId: string | null;
  nativeLogin: CodexNativeLoginInfo | ClaudeNativeLoginInfo | null;
  accounts: ManagedAccountEntry[];
};
export type ManagedSubscriptionCandidate = {
  targetId: string;
  label: string;
  active: boolean;
  mode: "managed" | "native_profile";
  accountId?: string;
  providerId?: string;
  email?: string;
  planType?: string;
  needsSignIn?: boolean;
};
export type CodexHotAuth =
  | { type: "chatgptAuthTokens"; accessToken: string; chatgptAccountId: string; chatgptPlanType: string | null }
  | { type: "apiKey"; apiKey: string };
type Store = { version: 1; providers: ProviderProfile[]; current: Partial<Record<AgentKind, string>>; codexPreferences?: CodexPreferences; managedAuth?: ManagedAuthMarker; proxyPreferences?: ProxyPreferences; proxyToken?: string; proxyTakeover?: ProxyTakeover };
type FileChange = { path: string; before: string | null; after: string | null };
export type ProviderPaths = { codex: string; pi: string; dsh: string; claude?: string } & Partial<Record<NativeProviderKind, string>>;
/** `liveEdit` 表示这次 apply 改的是当前已经在用的那个供应商，而不是切换到另一个。 */
export type ProviderHooks = {
  beforeApply?: (kind: AgentKind, hotSwitch: boolean, liveEdit: boolean) => Promise<void>;
  afterApply?: (kind: AgentKind, hotSwitch: boolean, liveEdit: boolean) => Promise<void>;
  hotCodexAuth?: (auth: CodexHotAuth) => Promise<boolean>;
  proxyStatus?: () => void;
};
const object = (value: unknown): value is ObjectValue => value !== null && typeof value === "object" && !Array.isArray(value);
export function extractCodexHotAuth(auth: unknown): CodexHotAuth | null {
  if (!object(auth)) return null;
  const tokens = object(auth.tokens) ? auth.tokens : undefined;
  const accessToken = typeof tokens?.access_token === "string" ? tokens.access_token.trim() : "";
  const idToken = typeof tokens?.id_token === "string" ? tokens.id_token.trim() : "";
  const claims = idToken ? tokenClaims(idToken) : {};
  const authClaims = object(claims["https://api.openai.com/auth"]) ? claims["https://api.openai.com/auth"] : {};
  const chatgptAccountId = (typeof tokens?.account_id === "string" && tokens.account_id.trim())
    || (typeof authClaims.chatgpt_account_id === "string" && authClaims.chatgpt_account_id.trim())
    || (typeof claims.chatgpt_account_id === "string" && claims.chatgpt_account_id.trim())
    || "";
  if (auth.auth_mode !== "apikey" && accessToken && chatgptAccountId) {
    const planRaw = (typeof authClaims.chatgpt_plan_type === "string" && authClaims.chatgpt_plan_type.trim())
      || (typeof claims.chatgpt_plan_type === "string" && claims.chatgpt_plan_type.trim())
      || null;
    return { type: "chatgptAuthTokens", accessToken, chatgptAccountId, chatgptPlanType: planRaw };
  }
  const apiKey = typeof auth.OPENAI_API_KEY === "string" ? auth.OPENAI_API_KEY.trim() : "";
  if (apiKey) return { type: "apiKey", apiKey };
  return null;
}
const json = (value: unknown): string => JSON.stringify(value, null, 2) + "\n";
const kinds = ["pi", "codex", "dsh", "claude"] as const;
/** Several providers live side by side in the Agent's own file, keyed by their identifier. */
const additive = (kind: AgentKind): boolean => kind === "pi" || isNativeProviderKind(kind);
function sameManagedIdentity(marker: ManagedAuthMarker | undefined, auth: unknown): boolean {
  if (!marker || !object(auth) || !object(auth.tokens)) return false;
  const accountId = typeof auth.tokens.account_id === "string" ? auth.tokens.account_id : "";
  const idToken = typeof auth.tokens.id_token === "string" ? auth.tokens.id_token : "";
  const sub = typeof tokenClaims(idToken).sub === "string" ? String(tokenClaims(idToken).sub) : "";
  return !!accountId && !!sub && marker.identity === `${accountId}:${sub}`;
}
function isJwtExpired(token: string, nowMs = Date.now()): boolean {
  const exp = tokenClaims(token).exp;
  return typeof exp === "number" && Number.isFinite(exp) && exp * 1000 <= nowMs + 30_000;
}
function subscriptionSupported(profile: ProviderProfile): boolean {
  if (profile.kind === "claude") return claudeOfficial(profile.config);
  if (profile.kind !== "codex" || !codexOfficial(profile.config)) return false;
  if (profile.authBinding?.authProvider === "codex_oauth") return true;
  const doc = parseToml(String(profile.config.config ?? ""));
  const auth = object(profile.config.auth) ? profile.config.auth : {};
  const tokens = object(auth.tokens) ? auth.tokens : {};
  const hasOAuth = auth.auth_mode !== "apikey" && typeof tokens.access_token === "string" && Boolean(tokens.access_token.trim());
  return hasOAuth || (process.platform === "darwin" && doc.cli_auth_credentials_store === "keyring");
}
function officialProvider(profile: ProviderProfile, isActive = false): boolean {
  if (profile.kind === "claude") {
    return claudeOfficial(isActive ? { ...profile.config, env: { ...process.env, ...(object(profile.config.env) ? profile.config.env : {}) } } : profile.config);
  }
  if (profile.kind === "kimiCode") return kimiOfficial(profile.config);
  if (profile.kind === "codex") return codexOfficial(profile.config) && !(isActive && codexEnvOverridesOfficial());
  return profile.category === "official" || profile.category === "cn_official";
}
export function providerMetadata(value: unknown): ProviderMetadata {
  if (!object(value)) throw new ProviderError("供应商信息必须是对象");
  const result: ProviderMetadata = {};
  for (const key of ["category", "notes", "websiteUrl", "icon"] as const) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== "string" || value[key].length > (key === "notes" ? 4000 : 1000)) throw new ProviderError("供应商信息格式无效或过长");
    result[key] = value[key];
  }
  if (value.sortIndex !== undefined) {
    if (!Number.isSafeInteger(value.sortIndex)) throw new ProviderError("排序值必须是整数");
    result.sortIndex = value.sortIndex as number;
  }
  if (value.commonConfigEnabled !== undefined) {
    if (typeof value.commonConfigEnabled !== "boolean") throw new ProviderError("通用配置开关必须是布尔值");
    result.commonConfigEnabled = value.commonConfigEnabled;
  }
  if (value.usageScript !== undefined) result.usageScript = validateUsageScript(value.usageScript);
  if (value.authBinding !== undefined) {
    const binding = value.authBinding;
    if (binding === null) result.authBinding = null;
    else {
      if (!object(binding) || binding.source !== "managed_account" || (binding.authProvider !== "codex_oauth" && binding.authProvider !== "claude_oauth") || (binding.accountId !== undefined && (typeof binding.accountId !== "string" || binding.accountId.length > 128))) throw new ProviderError("托管账号绑定格式无效");
      result.authBinding = { source: "managed_account", authProvider: binding.authProvider, ...(binding.accountId ? { accountId: binding.accountId as string } : {}) };
    }
  }
  return result;
}
/** Desktop entries keep their native provider settings (ADR-0022 / ADR-0076 DSH-DESKTOP-05). */
export function agentKind(value: unknown): (typeof kinds)[number] {
  if (!kinds.includes(value as (typeof kinds)[number])) throw new ProviderError("未知 Agent");
  return value as (typeof kinds)[number];
}
/** Provider management covers more Agents than installation does. */
export function providerKind(value: unknown): (typeof kinds)[number] | NativeProviderKind {
  return isNativeProviderKind(value) ? value : agentKind(value);
}
const missing = (error: unknown): boolean => object(error) && error.code === "ENOENT";
async function read(path: string): Promise<string | null> {
  try { return await readFile(path, "utf8"); } catch (error) { if (missing(error)) return null; throw error; }
}
async function atomicWrite(path: string, text: string | null): Promise<void> {
  if (text === null) { await rm(path, { force: true }); return; }
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try { await writeFile(temp, text, { mode: 0o600, flag: "wx" }); await rename(temp, path); }
  finally { await rm(temp, { force: true }); }
}
function parseObject(text: string | null, label: string): ObjectValue {
  if (text === null) return {};
  try { const value: unknown = JSON.parse(text); if (object(value)) return value; } catch { /* Never include source text or credentials in errors. */ }
  throw new ProviderError(`${label} 必须是有效的 JSON 对象`);
}

const STALE_UNREADABLE_LOCK_MS = 15_000;
const MAX_RETIRED_LOCK_IDS = 64;
const retiredOwnLockIds = new Set<string>();
const LINK_UNSUPPORTED_CODES = new Set([
  "EPERM",
  "EXDEV",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "EINVAL",
]);

function rememberRetiredOwnLockId(lockId: string): void {
  if (retiredOwnLockIds.size >= MAX_RETIRED_LOCK_IDS) {
    const oldest = retiredOwnLockIds.values().next().value;
    if (oldest !== undefined) retiredOwnLockIds.delete(oldest);
  }
  retiredOwnLockIds.add(lockId);
}

function parseLockOwner(raw: string): { pid: number; id?: string } | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!object(parsed)) return null;
    const pid = parsed.pid;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
    const id = typeof parsed.id === "string" && parsed.id.length > 0 ? parsed.id : undefined;
    return id !== undefined ? { pid, id } : { pid };
  } catch {
    return null;
  }
}

function isDeadLockPid(pid: number): boolean {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (probe) {
    return object(probe) && probe.code === "ESRCH";
  }
}

function isStaleLockSnapshot(raw: string, mtimeMs: number, nowMs = Date.now()): boolean {
  const owner = parseLockOwner(raw);
  if (owner !== null) {
    if (owner.pid === process.pid) {
      return owner.id !== undefined && retiredOwnLockIds.has(owner.id);
    }
    return isDeadLockPid(owner.pid);
  }
  return nowMs - mtimeMs >= STALE_UNREADABLE_LOCK_MS;
}

export interface LockFsOps {
  link: typeof link;
  mkdir: typeof mkdir;
  open: typeof open;
  readdir: typeof readdir;
  readFile: typeof readFile;
  rename: typeof rename;
  rm: typeof rm;
  rmdir: typeof rmdir;
  stat: typeof stat;
  writeFile: typeof writeFile;
}

const defaultLockFs: LockFsOps = {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
};

async function isLinkUnsupportedError(
  error: unknown,
  targetPath: string,
  fsOps: LockFsOps,
): Promise<boolean> {
  if (!object(error) || typeof error.code !== "string") return false;
  if (LINK_UNSUPPORTED_CODES.has(error.code)) return true;
  // Windows libuv maps ERROR_INVALID_FUNCTION on exFAT/FAT32 CreateHardLinkW to UV_EISDIR (Node #65817).
  if (error.code === "EISDIR") {
    const existing = await fsOps.stat(targetPath).catch((err) =>
      missing(err) ? null : Promise.reject(err),
    );
    return existing?.isDirectory() !== true;
  }
  return false;
}

async function readWithOps(targetPath: string, fsOps: LockFsOps): Promise<string | null> {
  try {
    return await fsOps.readFile(targetPath, "utf8");
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function cleanupStaleRecoverDir(
  recoverDir: string,
  fsOps: LockFsOps = defaultLockFs,
): Promise<boolean> {
  const dirStat = await fsOps.stat(recoverDir).catch((err) =>
    missing(err) ? null : Promise.reject(err),
  );
  if (dirStat === null) return true;
  const entries = await fsOps.readdir(recoverDir).catch((err) =>
    missing(err) ? null : Promise.reject(err),
  );
  if (entries === null) return true;
  const nowMs = Date.now();
  if (entries.length === 0) {
    if (nowMs - dirStat.mtimeMs < STALE_UNREADABLE_LOCK_MS) return false;
    return fsOps.rmdir(recoverDir).then(() => true, () => false);
  }
  let allStale = true;
  for (const name of entries) {
    const entryPath = join(recoverDir, name);
    const entryStat = await fsOps.stat(entryPath).catch((err) =>
      missing(err) ? null : Promise.reject(err),
    );
    if (entryStat === null) continue;
    const raw = await readWithOps(entryPath, fsOps).catch(() => null);
    if (raw === null) continue;
    if (isStaleLockSnapshot(raw, entryStat.mtimeMs, nowMs)) {
      await fsOps.rm(entryPath, { force: true }).catch(() => {});
    } else {
      allStale = false;
    }
  }
  if (!allStale) return false;
  return fsOps.rmdir(recoverDir).then(() => true, () => false);
}

type AcquiredRecoverDir = {
  ownerPath: string;
  recoverId: string;
};

async function acquireRecoverDir(
  recoverDir: string,
  fsOps: LockFsOps = defaultLockFs,
): Promise<AcquiredRecoverDir | null> {
  const recoverId = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    // Stage a non-empty directory first and publish via rename so recoverDir is never born empty.
    const stagingDir = `${recoverDir}.${process.pid}.${recoverId}.${attempt}.tmp`;
    const stagedOwner = join(stagingDir, `${recoverId}.owner`);
    await fsOps.mkdir(stagingDir, { mode: 0o700 });
    try {
      await fsOps.writeFile(stagedOwner, json({ pid: process.pid, id: recoverId }), {
        mode: 0o600,
        flag: "wx",
      });
      await fsOps.rename(stagingDir, recoverDir);
      return { ownerPath: join(recoverDir, `${recoverId}.owner`), recoverId };
    } catch (error) {
      await fsOps.rm(stagedOwner, { force: true }).catch(() => {});
      await fsOps.rmdir(stagingDir).catch(() => {});
      if (
        !object(error) ||
        (error.code !== "EEXIST" &&
          error.code !== "ENOTEMPTY" &&
          error.code !== "EPERM" &&
          error.code !== "EACCES")
      ) {
        throw error;
      }
      if (!(await cleanupStaleRecoverDir(recoverDir, fsOps))) return null;
    }
  }
  return null;
}

export async function releaseRecoverDir(
  recoverDir: string,
  acquired: AcquiredRecoverDir,
  fsOps: LockFsOps = defaultLockFs,
): Promise<void> {
  let ownerRemoved = false;
  for (let attempt = 0; attempt < 3 && !ownerRemoved; attempt++) {
    try {
      await fsOps.rm(acquired.ownerPath, { force: true });
      retiredOwnLockIds.delete(acquired.recoverId);
      ownerRemoved = true;
    } catch {
      if (attempt === 2) {
        // Retire recoverId only after all owner removal attempts end so subsequent acquisitions can reclaim it.
        rememberRetiredOwnLockId(acquired.recoverId);
      } else {
        await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
      }
    }
  }
  await fsOps.rmdir(recoverDir).catch(() => {});
}

export async function unlockProviderLockFile(
  targetPath: string,
  lockId: string,
  fsOps: LockFsOps = defaultLockFs,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = await readWithOps(targetPath, fsOps);
      if (raw === null) {
        retiredOwnLockIds.delete(lockId);
        return;
      }
      if (parseLockOwner(raw)?.id !== lockId) {
        retiredOwnLockIds.delete(lockId);
        return;
      }
      await fsOps.rm(targetPath, { force: true });
      retiredOwnLockIds.delete(lockId);
      return;
    } catch {
      if (attempt === 2) {
        // Mark lockId retired only after all unlock attempts have ended so no in-flight rm can race a reclaimer.
        rememberRetiredOwnLockId(lockId);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
    }
  }
}

export async function publishProviderLockFile(
  targetPath: string,
  payload: string,
  lockId: string,
  fsOps: LockFsOps = defaultLockFs,
  holdingRecoverDir = false,
): Promise<void> {
  const temp = `${targetPath}.${process.pid}.${lockId}.tmp`;
  await fsOps.writeFile(temp, payload, { mode: 0o600, flag: "wx" });
  let linked = false;
  try {
    await fsOps.link(temp, targetPath);
    linked = true;
  } catch (error) {
    await fsOps.rm(temp, { force: true }).catch(() => {});
    if (!(await isLinkUnsupportedError(error, targetPath, fsOps))) {
      throw error;
    }
    const recoverDir = `${targetPath}.recover`;
    const acquiredOwner = holdingRecoverDir ? null : await acquireRecoverDir(recoverDir, fsOps);
    if (!holdingRecoverDir && acquiredOwner === null) {
      throw Object.assign(new Error("Lock recovery busy during fallback write"), {
        code: "EEXIST",
      });
    }
    try {
      const handle = await fsOps.open(targetPath, "wx", 0o600);
      let wrotePayload = false;
      let closed = false;
      try {
        await handle.writeFile(payload);
        wrotePayload = true;
        await handle.close();
        closed = true;
      } catch (writeError) {
        if (!closed) await handle.close().catch(() => {});
        let removed = false;
        for (let attempt = 0; attempt < 3 && !removed; attempt++) {
          try {
            await fsOps.rm(targetPath, { force: true });
            removed = true;
          } catch {
            if (attempt < 2) {
              await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
            }
          }
        }
        if (!removed && wrotePayload) {
          rememberRetiredOwnLockId(lockId);
        }
        throw writeError;
      }
      return;
    } finally {
      if (acquiredOwner !== null) {
        await releaseRecoverDir(recoverDir, acquiredOwner, fsOps);
      }
    }
  }
  if (linked) {
    // Ownership of targetPath is already established; best-effort temp cleanup must never leak targetPath.
    await fsOps.rm(temp, { force: true }).catch(() => {});
  }
}
function validateConfig(kind: AgentKind, config: unknown): asserts config is ObjectValue {
  if (!object(config) || Buffer.byteLength(json(config)) > 1_048_576) throw new ProviderError("配置必须是 JSON 对象，且不能超过 1 MB");
  if (kind === "codex") {
    if (!(config.auth === null || object(config.auth)) || typeof config.config !== "string") throw new ProviderError("Codex 配置需要 auth 对象（或 null）与 config TOML 文本");
    try { parseToml(config.config); } catch { throw new ProviderError("Codex config.toml 格式无效，请检查高级配置"); }
    catalogSpecs(config);
    upstreamFormat(config);
    validateCodexRouting(config);
  } else if (isNativeProviderKind(kind)) {
    validateNativeProvider(kind, config);
  } else if (kind === "claude") {
    validateClaudeConfig(config);
  } else if (kind === "pi") {
    if (config.models !== undefined && (!Array.isArray(config.models) || config.models.some(model => !object(model) || typeof model.id !== "string" || !model.id))) throw new ProviderError("Pi models 必须是包含模型 id 的数组");
  } else {
    if (typeof config.patch !== "string" || !object(config.env) || Object.entries(config.env).some(([key, value]) => !/^[A-Z_][A-Z0-9_]*$/.test(key) || typeof value !== "string")) throw new ProviderError("DSH 配置需要 patch YAML 文本与 env 字符串映射");
    const doc = parseDocument(config.patch);
    if (doc.errors.length || (doc.contents !== null && !isSeq(doc.contents))) throw new ProviderError("DSH patch 必须是有效的 YAML 补丁数组");
  }
}

/** CC Switch semantics: Codex snapshots/backfill, Pi additive native nodes. No remote credentials. */
export class ProviderManager {
  readonly paths: Required<ProviderPaths>;
  /** The Host may attach Kimi Code at a configured home. */
  kimiHome: string | undefined;
  readonly #file: string;
  readonly #journal: string;
  readonly #hooks: ProviderHooks;
  readonly #oauth: CodexOAuthAccounts;
  readonly #claudeOauth: ClaudeOAuthAccounts;
  readonly #proxy: CodexProxy;
  #suspending = false;
  #takeoverActive = false;
  #revisions = new Map<string, string | null>();
  #piDefault = "";
  #queue: Promise<unknown> = Promise.resolve();
  #subscriptionQueries = new Map<string, Promise<SubscriptionQuota>>();
  constructor(stateDir: string, paths?: ProviderPaths, hooks: ProviderHooks = {}, options: { claudeLoginRunner?: ClaudeLoginRunner } = {}) {
    // An explicit root must never fall through to the user's own files.
    const kimiHome = (): string | undefined => this.kimiHome;
    const beside = (name: string): string => join(dirname(paths!.codex), name);
    this.paths = paths ? { claude: beside("claude"), opencode: beside("opencode"), openclaw: beside("openclaw"), hermes: beside("hermes"), kimiCode: beside("kimi-code"), ...paths } : {
      codex: process.env.CODEX_HOME || join(homedir(), ".codex"),
      pi: process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
      dsh: process.env.DSH_HOME || join(homedir(), ".dsh"),
      claude: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
      // Resolved on use: the desktop Host adopts the login shell's environment after this object exists.
      get opencode() { return nativeProviderRoot("opencode"); }, get openclaw() { return nativeProviderRoot("openclaw"); },
      get hermes() { return nativeProviderRoot("hermes"); }, get kimiCode() { return kimiHome() ?? nativeProviderRoot("kimiCode"); },
    };
    this.#file = join(stateDir, "providers.json");
    this.#journal = join(stateDir, "providers-transaction.json");
    this.#hooks = hooks;
    this.#oauth = new CodexOAuthAccounts(join(stateDir, "codex-oauth-accounts.json"));
    this.#claudeOauth = new ClaudeOAuthAccounts(stateDir, Date.now, options.claudeLoginRunner);
    this.#proxy = new CodexProxy(() => this.#run(() => this.#proxySnapshot()), hooks.proxyStatus);
  }
  get hasAfterApplyHook(): boolean { return Boolean(this.#hooks.afterApply); }
  #run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(async () => {
      await mkdir(dirname(this.#file), { recursive: true });
      const lockId = await this.#lock();
      try {
        await this.#recover();
        this.#revisions.clear();
        return await work();
      } finally {
        await this.#unlock(lockId);
      }
    });
    this.#queue = next.catch(() => {});
    return next;
  }
  async #unlock(lockId: string): Promise<void> {
    await unlockProviderLockFile(`${this.#file}.lock`, lockId);
  }
  async #reclaimAndPublishLock(
    path: string,
    payload: string,
    lockId: string,
    expectedRaw: string,
    expectedMtimeMs: number,
    expectedSize: number,
  ): Promise<boolean> {
    const recoverDir = `${path}.recover`;
    const acquiredRecover = await acquireRecoverDir(recoverDir);
    if (acquiredRecover === null) return false;
    try {
      const afterStat = await stat(path).catch((err) => (missing(err) ? null : Promise.reject(err)));
      if (afterStat === null) {
        await publishProviderLockFile(path, payload, lockId, defaultLockFs, true);
        return true;
      }
      const afterRaw = await read(path);
      if (afterRaw === null) {
        await publishProviderLockFile(path, payload, lockId, defaultLockFs, true);
        return true;
      }
      if (
        afterRaw !== expectedRaw ||
        afterStat.mtimeMs !== expectedMtimeMs ||
        afterStat.size !== expectedSize ||
        !isStaleLockSnapshot(afterRaw, afterStat.mtimeMs)
      ) {
        return false;
      }
      await rm(path, { force: true });
      await publishProviderLockFile(path, payload, lockId, defaultLockFs, true);
      return true;
    } finally {
      await releaseRecoverDir(recoverDir, acquiredRecover);
    }
  }
  async #lock(): Promise<string> {
    const path = `${this.#file}.lock`;
    const lockId = randomUUID();
    const payload = json({ pid: process.pid, id: lockId });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await publishProviderLockFile(path, payload, lockId);
        return lockId;
      } catch (error) {
        if (!object(error) || error.code !== "EEXIST") throw error;
        const beforeStat = await stat(path).catch((err) => (missing(err) ? null : Promise.reject(err)));
        if (beforeStat === null) continue;
        const raw = await read(path);
        if (raw === null) continue;
        if (!isStaleLockSnapshot(raw, beforeStat.mtimeMs)) break;
        try {
          const acquired = await this.#reclaimAndPublishLock(
            path,
            payload,
            lockId,
            raw,
            beforeStat.mtimeMs,
            beforeStat.size,
          );
          if (acquired) return lockId;
        } catch (reclaimErr) {
          if (object(reclaimErr) && reclaimErr.code === "EEXIST") continue;
          throw reclaimErr;
        }
        break;
      }
    }
    throw new ProviderError("供应商配置正被另一个 Host 修改，请稍后重试");
  }
  async #recover(): Promise<void> {
    const raw = await read(this.#journal);
    if (raw === null) return;
    const changes = JSON.parse(raw) as FileChange[];
    // Do not erase an external edit made after a crash.
    for (const change of [...changes].reverse()) {
      const current = await read(change.path);
      if (current === change.before) continue;
      if (current !== change.after) throw new ProviderError("未完成的配置切换与外部修改冲突，请检查 providers-transaction.json");
      await atomicWrite(change.path, change.before);
    }
    await rm(this.#journal);
  }
  async #load(): Promise<Store> {
    const raw = await read(this.#file);
    if (raw === null) return { version: 1, providers: [], current: {} };
    const value: unknown = JSON.parse(raw);
    if (!object(value) || value.version !== 1 || !Array.isArray(value.providers) || !object(value.current)) throw new ProviderError("供应商目录格式无效，未覆盖现有文件");
    return value as Store;
  }
  async #live(kind: AgentKind): Promise<ObjectValue> {
    const readNative = async (path: string): Promise<string | null> => {
      const value = await read(path); this.#revisions.set(path, value); return value;
    };
    if (kind === "codex") {
      const auth = await readNative(join(this.paths.codex, "auth.json"));
      let config = await readNative(join(this.paths.codex, "config.toml")) ?? "";
      const takeover = (await this.#load()).proxyTakeover;
      if (takeover) config = restoreProxy(config, takeover);
      const value: ObjectValue = { auth: auth === null ? null : parseObject(auth, "Codex auth.json"), config };
      validateConfig(kind, value);
      const catalogPath = managedCatalogPath(config, this.paths.codex);
      if (catalogPath !== null) {
        const catalog = await readNative(catalogPath);
        if (catalog !== null) value.nativeCatalog = parseObject(catalog, "Codex 模型目录");
      }
      return value;
    }
    if (kind === "claude") {
      const value = parseObject(await readNative(join(this.paths.claude, "settings.json")), "Claude Code settings.json");
      validateConfig(kind, value); return value;
    }
    if (kind === "pi") {
      const root = parseObject(await readNative(join(this.paths.pi, "models.json")), "Pi models.json");
      if (root.providers !== undefined && !object(root.providers)) throw new ProviderError("Pi providers 必须是对象");
      return root;
    }
    if (isNativeProviderKind(kind)) return readNativeProviders(kind, await readNative(nativeProviderFile(kind, this.paths[kind])));
    const patch = await readNative(join(this.paths.dsh, "cordis.patch.yml")) ?? "";
    const value = { patch, env: {} };
    validateConfig(kind, value); return value;
  }
  async #sync(store: Store, kind: AgentKind): Promise<ObjectValue> {
    const live = await this.#live(kind);
    if (kind === "codex") await this.#oauth.adopt(store.managedAuth, live.auth);
    if (isNativeProviderKind(kind)) {
      const native = live as NativeLive;
      for (const [id, config] of Object.entries(native.providers)) {
        const existing = store.providers.find(p => p.kind === kind && p.id === id);
        const profile: ProviderProfile = existing ?? { id, kind, name: id, config };
        profile.config = config;
        if (kind === "opencode" && typeof config.name === "string" && config.name.trim()) profile.name = config.name;
        if (kind === "kimiCode" && kimiOfficial(config)) { profile.category = "official"; if (profile.name === id) profile.name = "Kimi 官方账号"; }
        if (native.v2.includes(id)) profile.nativeFormat = "v2"; else delete profile.nativeFormat;
        if (!existing) store.providers.push(profile);
      }
    } else if (kind === "pi") {
      this.#piDefault = await this.#readPiDefault();
      for (const [id, config] of Object.entries(object(live.providers) ? live.providers : {})) {
        if (!object(config)) throw new ProviderError("Pi 供应商节点必须是对象");
        const existing = store.providers.find(p => p.kind === kind && p.id === id);
        if (existing) { existing.config = config; if (typeof config.name === "string" && config.name.trim()) existing.name = config.name; }
        else store.providers.push({ id, kind, name: typeof config.name === "string" ? config.name : id, config });
      }
    } else {
      const active = store.providers.find(p => p.kind === kind && p.id === store.current[kind]);
      if (active && kind === "codex") {
        if (active.name === "已导入的本机配置" && !active.authBinding && !codexHasNativeSetup(live) && !codexHasNativeSetup(active.config, {})) {
          store.providers = store.providers.filter(p => !(p.kind === "codex" && p.id === active.id));
          const next = store.providers.find(p => p.kind === "codex");
          if (next) store.current.codex = next.id;
          else delete store.current.codex;
        } else {
          const preferences = store.codexPreferences ??= defaultCodexPreferences();
          if (active.commonConfigEnabled && !preferences.commonCleared) preferences.commonConfig = extractCodexCommon(live.config as string);
          const config = backfillCodex(live, active.config, preferences.commonConfig, active.commonConfigEnabled === true);
          if (object(live.nativeCatalog)) config.modelCatalog = backfillCatalog(live.nativeCatalog, active.config, live.config as string);
          delete config.nativeCatalog;
          if (active.authBinding) config.auth = {};
          active.config = config;
          if (!active.authBinding) {
            active.category = codexOfficial(config) ? "official" : (active.category && active.category !== "official" ? active.category : "custom");
          }
        }
      }
      else if (active && kind === "claude") { active.config = backfillClaude(live, active.config); active.category = claudeOfficial(live) ? "official" : (active.category && active.category !== "official" ? active.category : "custom"); }
      else if (active) active.config = { ...live, env: active.config.env };
      else if (kind === "claude" || (kind === "codex" && codexHasNativeSetup(live)) || (kind === "dsh" && live.patch !== "")) {
        const profile: ProviderProfile = { id: randomUUID(), kind, name: "已导入的本机配置", config: live };
        if (kind === "codex") {
          profile.category = codexOfficial(live) ? "official" : "custom";
          profile.config = backfillCodex(live, {}, "", false);
          if (object(live.nativeCatalog)) profile.config.modelCatalog = backfillCatalog(live.nativeCatalog, {}, live.config as string);
          delete profile.config.nativeCatalog;
        }
        if (kind === "claude") {
          profile.config = backfillClaude(live); profile.category = claudeOfficial(live) ? "official" : "custom";
          if (profile.category === "official") profile.name = "Claude 官方订阅";
        }
        store.providers.push(profile); store.current[kind] = profile.id;
      }
    }
    return live;
  }
  #summaries(store: Store, kind: AgentKind, live: ObjectValue): ProviderSummary[] {
    const native = isNativeProviderKind(kind) ? live as NativeLive : undefined;
    return store.providers.filter(p => p.kind === kind).sort((a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0)).map(p => ({
      id: p.id, kind, name: p.name, category: p.category, notes: p.notes, websiteUrl: p.websiteUrl, icon: p.icon, sortIndex: p.sortIndex,
      enabled: additive(kind) ? Object.hasOwn(object(live.providers) ? live.providers : {}, p.id) : store.current[kind] === p.id,
      mode: additive(kind) ? "additive" : "exclusive",
      official: officialProvider(p, store.current[kind] === p.id),
      subscriptionSupported: store.current[kind] === p.id && subscriptionSupported(p),
      globalDefault: native ? p.id === native.defaultId : kind === "pi" && p.id === this.#piDefault,
      ...(p.authBinding ? { authProvider: p.authBinding.authProvider, ...(p.authBinding.accountId ? { accountId: p.authBinding.accountId } : {}) } : {}),
      ...(native ? { canSetDefault: p.id !== native.defaultId, readOnly: native.readOnly.includes(p.id) } : kind === "pi" ? { canSetDefault: p.id !== this.#piDefault } : {}),
    }));
  }
  list(kind: AgentKind): Promise<ProviderSummary[]> {
    return this.#run(async () => {
      const store = await this.#load(); const live = await this.#sync(store, kind);
      await atomicWrite(this.#file, json(store)); return this.#summaries(store, kind, live);
    });
  }
  /** Atomic public snapshot: one native reconciliation, one config/account view, no secrets or network probes. */
  publicState(kind: AgentKind, options: {
    switching?: boolean | null;
    usage?: (kind: AgentKind, providerId: string) => UsageSnapshot | undefined;
  } = {}): Promise<HostProviderSummary> {
    return this.#run(async () => {
      const store = await this.#load(); const live = await this.#sync(store, kind);
      const summaries = this.#summaries(store, kind, live);
      const selected = kind === "pi" ? summaries.find(summary => summary.enabled && summary.globalDefault)
        ?? (summaries.filter(summary => summary.enabled).length === 1 ? summaries.find(summary => summary.enabled) : undefined)
        : summaries.find(summary => summary.enabled);
      const profile = store.providers.find(candidate => candidate.kind === kind && candidate.id === selected?.id);
      const bindingProvider = profile?.authBinding?.authProvider;
      const accountIds = new Set(
        bindingProvider === "codex_oauth" ? (await this.#oauth.list()).map(account => account.id)
          : bindingProvider === "claude_oauth" ? (await this.#claudeOauth.list(this.paths.claude)).map(account => account.id)
          : []
      );
      const hasAmbientCodexKey = Boolean(process.env.OPENAI_API_KEY?.trim() || process.env.CODEX_API_KEY?.trim());
      const authentication = !profile && kind === "codex"
        ? {
            availability: "ready" as const,
            method: hasAmbientCodexKey ? "api_key" as const : "none" as const,
            credentialPresent: hasAmbientCodexKey,
            bindingReady: null,
            verified: null,
          }
        : publicProviderAuthentication(profile, accountIds, bindingProvider === "codex_oauth" ? await this.#oauth.defaultId() : undefined);
      const status = this.#proxy.publicStatus;
      await atomicWrite(this.#file, json(store));
      return { agentKind: kind, availability: "ready", current: selected?.id ?? null,
        profiles: summaries.slice(0, 64).map(summary => ({ id: summary.id, name: summary.name,
          enabled: summary.enabled, globalDefault: summary.globalDefault === true, mode: summary.mode, official: summary.official === true, subscriptionSupported: summary.subscriptionSupported === true })),
        profilesTruncated: summaries.length > 64,
        authenticated: authentication.bindingReady ?? authentication.credentialPresent,
        authentication, switching: options.switching ?? null,
        usage: publicProviderUsage(selected ? options.usage?.(kind, selected.id) : undefined),
        health: publicProviderHealth(kind, status),
        routing: publicProviderRouting(kind, store.proxyPreferences ?? defaultProxyPreferences(), status),
      };
    });
  }
  get(kind: AgentKind, id: string): Promise<ProviderProfile> {
    return this.#run(async () => {
      const store = await this.#load(); await this.#sync(store, kind);
      const item = store.providers.find(p => p.kind === kind && p.id === id);
      if (!item) throw new ProviderError("供应商不存在，请刷新列表");
      await atomicWrite(this.#file, json(store)); return structuredClone(item);
    });
  }
  /** A query and a switch share the native-config lock, so results always belong to the requested card. */
  querySubscription(kind: AgentKind, id: string, requireCurrent = () => {}): Promise<SubscriptionQuota> {
    const key = `${kind}:${id}`;
    const pending = this.#subscriptionQueries.get(key);
    if (pending) return pending;
    const work = this.#run(async () => {
      requireCurrent();
      const store = await this.#load(); const live = await this.#sync(store, kind);
      const profile = store.providers.find(p => p.kind === kind && p.id === id);
      if (!profile || store.current[kind] !== id || !subscriptionSupported(profile)) throw new ProviderError("请先启用官方供应商配置，再查询当前订阅配额");
      await atomicWrite(this.#file, json(store));
      if (kind === "claude") {
        if (!claudeOfficial({ ...live, env: { ...process.env, ...(object(live.env) ? live.env : {}) } })) throw new ProviderError("当前环境变量使用了第三方或 API Key 配置，无法查询官方订阅");
        const env = object(live.env) ? live.env : {};
        const token = env.CLAUDE_CODE_OAUTH_TOKEN ?? process.env.CLAUDE_CODE_OAUTH_TOKEN;
        const managedClaudeId = profile.authBinding?.authProvider === "claude_oauth" ? profile.authBinding.accountId : undefined;
        const configDir = managedClaudeId ? this.#claudeOauth.profileHome(managedClaudeId) : this.paths.claude;
        requireCurrent();
        const credentials = !managedClaudeId && typeof token === "string" && token.trim() ? { claudeAiOauth: { accessToken: token } }
          : await claudeSubscriptionCredentials(configDir, Boolean(managedClaudeId) || !!process.env.CLAUDE_CONFIG_DIR);
        requireCurrent();
        return querySubscriptionQuota("claude", credentials);
      }
      if (kind !== "codex") throw new ProviderError("此 Agent 不支持订阅配额查询");
      const baseOverride = (process.env.OPENAI_BASE_URL ?? "").trim();
      if (baseOverride && !/^https:\/\/api\.openai\.com(\/v1)?\/?$/.test(baseOverride)) {
        throw new ProviderError("当前环境变量覆盖了 Codex 官方登录，请在电脑端检查配置");
      }
      const doc = parseToml(String(live.config ?? ""));
      const liveTokens = object(live.auth) && object(live.auth.tokens) ? live.auth.tokens : undefined;
      const liveHasTokens = typeof liveTokens?.access_token === "string" && !!liveTokens.access_token.trim();
      const managedLive = !!profile.authBinding && (!liveHasTokens || sameManagedIdentity(store.managedAuth, live.auth));
      // Prefer the CLI's current login (including independent logins made since activation).
      // Only refresh a managed account if its token is missing, expired, or rejected with 401/403.
      requireCurrent();
      const credentials = await codexSubscriptionCredentials(this.paths.codex, doc.cli_auth_credentials_store, live.auth, managedLive && liveHasTokens);
      const token = object(credentials.tokens) && typeof credentials.tokens.access_token === "string" ? credentials.tokens.access_token.trim() : "";
      if (managedLive && (!token || isJwtExpired(token))) {
        return await this.#queryManagedCodexSubscription(store, profile.authBinding!.accountId, requireCurrent);
      }
      try {
        requireCurrent();
        return await querySubscriptionQuota("codex", credentials);
      } catch (error) {
        if (managedLive && error instanceof ProviderError && error.message.includes("登录已失效")) {
          return await this.#queryManagedCodexSubscription(store, profile.authBinding!.accountId, requireCurrent);
        }
        throw error;
      }
    }).then(quota => { requireCurrent(); return quota; });
    this.#subscriptionQueries.set(key, work);
    void work.then(() => this.#subscriptionQueries.delete(key), () => this.#subscriptionQueries.delete(key));
    return work;
  }
  async #queryManagedCodexSubscription(
    store: Store,
    accountId: string | undefined,
    requireCurrent: () => void,
    options?: { fetcher?: typeof fetch; now?: number },
  ): Promise<SubscriptionQuota> {
    requireCurrent();
    const managed = await this.#oauth.auth(accountId);
    requireCurrent();
    await atomicWrite(join(this.paths.codex, "auth.json"), json(managed.auth));
    store.managedAuth = managedAuthMarker(managed.accountId, managed.auth);
    await atomicWrite(this.#file, json(store));
    requireCurrent();
    return querySubscriptionQuota("codex", managed.auth, options);
  }

  /**
   * Lists the active and standby official subscription accounts/cards for `codex` or `claude`
   * without making any external quota HTTP requests.
   */
  listSubscriptionCandidates(kind: "codex" | "claude"): Promise<{
    activeProvider?: ProviderSummary;
    active: ManagedSubscriptionCandidate | null;
    standby: ManagedSubscriptionCandidate[];
  }> {
    return this.#run(async () => {
      const store = await this.#load();
      const live = await this.#sync(store, kind);
      await atomicWrite(this.#file, json(store));
      return this.#collectSubscriptionCandidates(store, kind, live);
    });
  }

  async #collectSubscriptionCandidates(
    store: Store,
    kind: "codex" | "claude",
    live: ObjectValue,
  ): Promise<{
    activeProvider?: ProviderSummary;
    active: ManagedSubscriptionCandidate | null;
    standby: ManagedSubscriptionCandidate[];
  }> {
    const summaries = this.#summaries(store, kind, live);
    const activeProvider = summaries.find((s) => s.enabled);
    const accountsState = await this.#buildAccountsState(store, kind, live);
    const candidates: ManagedSubscriptionCandidate[] = [];
    const seenAccountIds = new Set<string>();
    const seenEmails = new Set<string>();

    for (const entry of accountsState.accounts) {
      seenAccountIds.add(entry.id);
      if (entry.email) seenEmails.add(entry.email.toLowerCase());
      candidates.push({
        targetId: entry.id,
        label: entry.label || entry.email || entry.id,
        active: entry.active,
        mode: "managed",
        accountId: entry.id,
        ...(entry.providerId ? { providerId: entry.providerId } : {}),
        ...(entry.email ? { email: entry.email } : {}),
        ...(entry.planType ? { planType: entry.planType } : {}),
        ...(entry.needsSignIn ? { needsSignIn: true } : {}),
      });
    }

    const unboundOfficial = store.providers.filter(
      (p) => p.kind === kind && !p.authBinding && subscriptionSupported(p),
    );

    if (kind === "codex") {
      for (const profile of unboundOfficial) {
        const isActiveProfile = store.current.codex === profile.id;
        if (isActiveProfile) {
          if (!candidates.some((c) => c.active)) {
            const nativeInfo = accountsState.nativeLogin as CodexNativeLoginInfo | null;
            candidates.push({
              targetId: profile.id,
              providerId: profile.id,
              label: nativeInfo?.email || profile.name,
              active: true,
              mode: "native_profile",
              ...(nativeInfo?.email ? { email: nativeInfo.email } : {}),
              ...(nativeInfo?.planType ? { planType: nativeInfo.planType } : {}),
            });
          }
          continue;
        }
        const savedAuth = profile.config.auth;
        const savedTokens = object(savedAuth) && object(savedAuth.tokens) ? savedAuth.tokens : undefined;
        const hasSavedAccessToken =
          typeof savedTokens?.access_token === "string" && !!savedTokens.access_token.trim();
        if (!hasSavedAccessToken) continue;
        const inspected = await this.#oauth.inspectNative(savedAuth);
        if (inspected?.savedAccountId && seenAccountIds.has(inspected.savedAccountId)) continue;
        if (inspected?.email && seenEmails.has(inspected.email.toLowerCase())) continue;
        candidates.push({
          targetId: profile.id,
          providerId: profile.id,
          label: inspected?.email || profile.name,
          active: false,
          mode: "native_profile",
          ...(inspected?.email ? { email: inspected.email } : {}),
          ...(inspected?.planType ? { planType: inspected.planType } : {}),
        });
      }
    } else {
      const nativeInfo = accountsState.nativeLogin as ClaudeNativeLoginInfo | null;
      let addedNativeStandby = false;
      for (const profile of unboundOfficial) {
        const isActiveProfile = store.current.claude === profile.id;
        if (isActiveProfile) {
          if (!candidates.some((c) => c.active)) {
            candidates.push({
              targetId: profile.id,
              providerId: profile.id,
              label: nativeInfo?.email || profile.name,
              active: true,
              mode: "native_profile",
              ...(nativeInfo?.email ? { email: nativeInfo.email } : {}),
              ...(nativeInfo?.planType ? { planType: nativeInfo.planType } : {}),
            });
          }
          continue;
        }
        if (nativeInfo?.email && !seenEmails.has(nativeInfo.email.toLowerCase())) {
          candidates.push({
            targetId: profile.id,
            providerId: profile.id,
            label: nativeInfo.email || profile.name,
            active: false,
            mode: "native_profile",
            email: nativeInfo.email,
            ...(nativeInfo.planType ? { planType: nativeInfo.planType } : {}),
          });
          addedNativeStandby = true;
        }
      }
      if (
        !addedNativeStandby &&
        accountsState.activeMode !== "native" &&
        nativeInfo?.email &&
        !seenEmails.has(nativeInfo.email.toLowerCase())
      ) {
        candidates.push({
          targetId: "native",
          label: nativeInfo.email || "Claude 本机默认登录",
          active: false,
          mode: "native_profile",
          email: nativeInfo.email,
          ...(nativeInfo.planType ? { planType: nativeInfo.planType } : {}),
        });
      }
    }

    return {
      ...(activeProvider ? { activeProvider } : {}),
      active: candidates.find((c) => c.active) ?? null,
      standby: candidates.filter((c) => !c.active),
    };
  }

  /**
   * Queries subscription quota for either the active or a standby official account/card on `codex` or `claude`.
   * Standby queries are strictly read-only against the live `~/.codex/auth.json` and `~/.claude` files.
   */
  querySubscriptionTarget(
    kind: "codex" | "claude",
    targetId: string,
    options?: { fetcher?: typeof fetch; now?: number },
  ): Promise<SubscriptionQuota> {
    const normalizedId = targetId.trim().replace(/^(?:account|provider):/iu, "");
    if (!normalizedId) throw new ProviderError("缺少订阅账号标识");
    return this.#run(async () => {
      const store = await this.#load();
      const live = await this.#sync(store, kind);
      await atomicWrite(this.#file, json(store));
      const { active, standby } = await this.#collectSubscriptionCandidates(store, kind, live);
      const all = [...(active ? [active] : []), ...standby];
      const match =
        all.find(
          (c) =>
            c.targetId === normalizedId ||
            c.accountId === normalizedId ||
            c.providerId === normalizedId,
        ) ??
        all.find(
          (c) =>
            c.email?.toLowerCase() === normalizedId.toLowerCase() ||
            c.label.toLowerCase() === normalizedId.toLowerCase(),
        );
      if (!match) {
        throw new ProviderError("未找到对应的官方订阅账号，请刷新配额列表后重试");
      }

      if (kind === "claude") {
        if (match.needsSignIn) {
          throw new ProviderError("此 Claude 账号需要重新登录后才能查询配额");
        }
        if (match.mode === "managed" && match.accountId) {
          const configDir = this.#claudeOauth.profileHome(match.accountId);
          const credentials = await claudeSubscriptionCredentials(configDir, true);
          return querySubscriptionQuota("claude", credentials, options);
        }
        if (!claudeOfficial({ ...live, env: { ...process.env, ...(object(live.env) ? live.env : {}) } }) && match.active) {
          throw new ProviderError("当前环境变量使用了第三方或 API Key 配置，无法查询官方订阅");
        }
        const env = object(live.env) ? live.env : {};
        const token = match.active ? (env.CLAUDE_CODE_OAUTH_TOKEN ?? process.env.CLAUDE_CODE_OAUTH_TOKEN) : undefined;
        const credentials =
          typeof token === "string" && token.trim()
            ? { claudeAiOauth: { accessToken: token } }
            : await claudeSubscriptionCredentials(this.paths.claude, Boolean(process.env.CLAUDE_CONFIG_DIR));
        return querySubscriptionQuota("claude", credentials, options);
      }

      // Codex
      if (match.active) {
        const baseOverride = (process.env.OPENAI_BASE_URL ?? "").trim();
        if (baseOverride && !/^https:\/\/api\.openai\.com(\/v1)?\/?$/.test(baseOverride)) {
          throw new ProviderError("当前环境变量覆盖了 Codex 官方登录，请在电脑端检查配置");
        }
        const doc = parseToml(String(live.config ?? ""));
        const liveTokens = object(live.auth) && object(live.auth.tokens) ? live.auth.tokens : undefined;
        const liveHasTokens = typeof liveTokens?.access_token === "string" && !!liveTokens.access_token.trim();
        const managedLive = match.mode === "managed" && (!liveHasTokens || sameManagedIdentity(store.managedAuth, live.auth));
        const credentials = await codexSubscriptionCredentials(
          this.paths.codex,
          doc.cli_auth_credentials_store,
          live.auth,
          managedLive && liveHasTokens,
        );
        const token =
          object(credentials.tokens) && typeof credentials.tokens.access_token === "string"
            ? credentials.tokens.access_token.trim()
            : "";
        if (managedLive && match.accountId && (!token || isJwtExpired(token))) {
          return this.#queryManagedCodexSubscription(store, match.accountId, () => {}, options);
        }
        try {
          return await querySubscriptionQuota("codex", credentials, options);
        } catch (error) {
          if (managedLive && match.accountId && error instanceof ProviderError && error.message.includes("登录已失效")) {
            return this.#queryManagedCodexSubscription(store, match.accountId, () => {}, options);
          }
          throw error;
        }
      }

      // Standby Codex account: strictly read-only against live ~/.codex/auth.json
      if (match.mode === "managed" && match.accountId) {
        const managed = await this.#oauth.auth(match.accountId);
        return querySubscriptionQuota("codex", managed.auth, options);
      }
      const profile = match.providerId
        ? store.providers.find((p) => p.kind === "codex" && p.id === match.providerId)
        : undefined;
      if (!profile || !object(profile.config.auth)) {
        throw new ProviderError("此备用 Codex 配置未保存可用的官方订阅登录凭据");
      }
      return querySubscriptionQuota("codex", profile.config.auth, options);
    });
  }

  /**
   * Refreshes and returns in-process hot-auth credentials for the currently selected official Codex account.
   */
  freshCodexHotAuth(forceRefresh = false): Promise<CodexHotAuth | null> {
    return this.#run(async () => {
      const store = await this.#load();
      const live = await this.#live("codex");
      const active = store.providers.find(p => p.kind === "codex" && p.id === store.current.codex);
      if (active?.authBinding?.authProvider === "codex_oauth") {
        const managed = await this.#oauth.auth(active.authBinding.accountId, forceRefresh);
        store.managedAuth = managedAuthMarker(managed.accountId, managed.auth);
        const authPath = join(this.paths.codex, "auth.json");
        const nextAuthText = json(managed.auth);
        await atomicWrite(authPath, nextAuthText);
        this.#revisions.set(authPath, nextAuthText);
        await atomicWrite(this.#file, json(store));
        return extractCodexHotAuth(managed.auth);
      }
      if (!active || codexOfficial(active.config)) {
        const doc = parseToml(String(live.config ?? ""));
        const credentials = await codexSubscriptionCredentials(
          this.paths.codex,
          doc.cli_auth_credentials_store,
          live.auth,
        ).catch(() => live.auth);
        return extractCodexHotAuth(credentials);
      }
      return null;
    });
  }

  /**
   * Switches `codex` or `claude` to a managed official subscription account or official provider card.
   */
  async switchSubscriptionTarget(
    kind: "codex" | "claude",
    targetId: string,
  ): Promise<{
    targetId: string;
    providerId: string;
    label: string;
    changed: boolean;
    providers: ProviderSummary[];
  }> {
    const normalizedId = targetId.trim().replace(/^(?:account|provider):/iu, "");
    if (!normalizedId) throw new ProviderError("缺少目标订阅账号标识");
    const { active, standby } = await this.listSubscriptionCandidates(kind);
    const all = [...(active ? [active] : []), ...standby];
    const match =
      all.find(
        (c) =>
          c.targetId === normalizedId ||
          c.accountId === normalizedId ||
          c.providerId === normalizedId,
      ) ??
      all.find(
        (c) =>
          c.email?.toLowerCase() === normalizedId.toLowerCase() ||
          c.label.toLowerCase() === normalizedId.toLowerCase(),
      );
    if (!match) {
      throw new ProviderError(`未找到可切换的 ${kind === "codex" ? "Codex" : "Claude Code"} 官方订阅账号: ${normalizedId}`);
    }
    if (match.mode === "managed" && match.accountId) {
      const wasActive = match.active;
      const result = await this.selectAccount(kind, match.accountId);
      return {
        targetId: match.targetId,
        providerId: result.accounts.activeProviderId ?? match.providerId ?? match.accountId,
        label: match.label,
        changed: !wasActive,
        providers: result.providers,
      };
    }
    if (match.targetId === "native" && !match.providerId) {
      const wasActive = match.active;
      const result = await this.selectAccount(kind, null);
      return {
        targetId: "native",
        providerId: result.accounts.activeProviderId ?? "native",
        label: match.label,
        changed: !wasActive,
        providers: result.providers,
      };
    }
    const providerId = match.providerId ?? match.targetId;
    const wasActive = match.active;
    const providers = await this.switch(kind, providerId, true);
    return {
      targetId: match.targetId,
      providerId,
      label: match.label,
      changed: !wasActive,
      providers,
    };
  }
  activeDefaultModel(kind: AgentKind, id: string): Promise<string> {
    return this.#run(async () => {
      const store = await this.#load(); const live = await this.#sync(store, kind);
      const profile = store.providers.find(p => p.kind === kind && p.id === id);
      if (!profile) return "";
      if (isNativeProviderKind(kind)) {
        const native = live as NativeLive;
        if (native.defaultId === id && native.defaultModel) return native.defaultModel;
        const models = kind === "openclaw" ? profile.config.models : Object.entries(object(profile.config.models) ? profile.config.models : {}).map(([k, v]) => ({ id: kind === "kimiCode" ? String(object(v) ? v.model ?? k : k) : k }));
        return Array.isArray(models) && object(models[0]) && typeof models[0].id === "string" ? models[0].id : "";
      }
      if (kind === "pi") {
        const models = Array.isArray(profile.config.models) ? profile.config.models.filter(object) : [];
        if (this.#piDefault === id) {
          try {
            const settings = parseObject(await read(join(this.paths.pi, "settings.json")), "Pi settings.json");
            if (typeof settings.defaultModel === "string" && models.some(m => m.id === settings.defaultModel)) return settings.defaultModel;
          } catch { /* ignore */ }
        }
        return typeof models[0]?.id === "string" ? models[0].id : "";
      }
      return "";
    });
  }
  save(kind: AgentKind, id: string, name: string, config: unknown, create = false, addToLive = true, metadata: ProviderMetadata = {}, activateNow = false, defaultModel?: string): Promise<ProviderSummary[]> {
    validateConfig(kind, config);
    metadata = providerMetadata(metadata);
    if (!id.trim() || id.length > 128 || !name.trim() || name.length > 80 || ["__proto__", "constructor", "prototype"].includes(id)) throw new ProviderError("请填写供应商标识（1–128 字符）与名称（1–80 字符）");
    return this.#run(async () => {
      const store = await this.#load(); const live = await this.#sync(store, kind);
      const existing = store.providers.find(p => p.kind === kind && p.id === id);
      if (create && existing) throw new ProviderError("供应商标识已存在");
      if (!create && !existing) throw new ProviderError("供应商不存在，请刷新列表");
      const active = this.#summaries(store, kind, live).find(p => p.id === id)?.enabled;
      const profile: ProviderProfile = { ...existing, id, kind, name: name.trim(), config: structuredClone(config), ...metadata };
      if (profile.authBinding) {
        if (profile.authBinding.authProvider === "codex_oauth") {
          if (kind !== "codex" || !codexOfficial(profile.config)) throw new ProviderError("ChatGPT 托管账号只适用于 Codex 官方配置");
          const accountId = profile.authBinding.accountId || await this.#oauth.defaultId();
          if (!(await this.#oauth.list()).some(account => account.id === accountId)) throw new ProviderError("请先添加或选择可用的 ChatGPT 账号");
          profile.config.auth = {}; profile.category = "official";
        } else if (profile.authBinding.authProvider === "claude_oauth") {
          if (kind !== "claude" || !claudeOfficial(profile.config)) throw new ProviderError("Claude 托管账号只适用于 Claude Code 官方配置");
          const accountId = profile.authBinding.accountId;
          if (!accountId || !(await this.#claudeOauth.list(this.paths.claude)).some(account => account.id === accountId)) throw new ProviderError("请先添加或选择可用的 Claude 账号");
          profile.category = "official";
        }
      }
      if (kind === "codex" && !profile.authBinding) profile.category = codexOfficial(config) ? "official" : (profile.category && profile.category !== "official" ? profile.category : "custom");
      if (kind === "claude") profile.category = claudeOfficial(config) ? "official" : (profile.category && profile.category !== "official" ? profile.category : "custom");
      if (kind === "codex" && store.proxyPreferences?.queue.includes(profile.id)) proxyRoute(profile);
      if ((kind === "pi" || kind === "opencode") && (create || Object.hasOwn(profile.config, "name"))) profile.config.name = name.trim();
      if (existing) Object.assign(existing, profile); else store.providers.push(profile);
      if (active || (create && addToLive && (additive(kind) || !store.current[kind] || activateNow))) await this.#apply(store, profile, live, true, active === true, activateNow && additive(kind), defaultModel);
      else await atomicWrite(this.#file, json(store));
      return this.#summaries(store, kind, await this.#live(kind));
    });
  }
  codexPreferences(): Promise<CodexPreferences> {
    return this.#run(async () => (await this.#load()).codexPreferences ?? defaultCodexPreferences());
  }
  usageProfiles(): Promise<ProviderProfile[]> {
    return this.#run(async () => structuredClone((await this.#load()).providers.filter(profile => profile.usageScript?.enabled)));
  }
  get proxyTakeoverActive(): boolean { return this.#takeoverActive && this.#proxy.running; }
  async #proxySnapshot(): Promise<ProxySnapshot> {
    const store = await this.#load();
    const preferences = store.proxyPreferences ?? defaultProxyPreferences();
    const current = store.providers.find(p => p.kind === "codex" && p.id === store.current.codex);
    if (!preferences.enabled || !store.proxyTakeover || !current || codexOfficial(current.config)) return { preferences, routes: [] };
    const ids = preferences.autoFailoverEnabled ? preferences.queue : [current.id];
    return { preferences, routes: ids.flatMap(id => {
      const profile = store.providers.find(p => p.kind === "codex" && p.id === id);
      return profile ? [proxyRoute(profile)] : [];
    }) };
  }
  proxyStatus(): Promise<object> {
    return this.#run(async () => ({ preferences: (await this.#load()).proxyPreferences ?? defaultProxyPreferences(), ...this.#proxy.status, takeover: this.proxyTakeoverActive }));
  }
  resetProxyHealth(id: string): void { this.#proxy.reset(id); }
  startRouting(): Promise<void> {
    return this.#run(async () => {
      const store = await this.#load();
      if (!store.proxyPreferences?.enabled) return;
      const live = await this.#sync(store, "codex");
      const active = store.providers.find(p => p.kind === "codex" && p.id === store.current.codex);
      if (active) {
        const recovering = !!store.proxyTakeover;
        try { await this.#apply(store, active, live, true); }
        catch (error) {
          if (recovering) {
            // A crashed Host must not leave native Codex pointing at an unavailable listener.
            const saved = await this.#load();
            const original = await this.#sync(saved, "codex");
            this.#suspending = true;
            try { await this.#apply(saved, saved.providers.find(p => p.kind === "codex" && p.id === saved.current.codex)!, original, true); }
            finally { this.#suspending = false; }
          }
          throw error;
        }
      }
    });
  }
  async closeRouting(): Promise<void> {
    try {
      await this.#run(async () => {
        const store = await this.#load();
        if (!store.proxyTakeover) return;
        const live = await this.#sync(store, "codex");
        const active = store.providers.find(p => p.kind === "codex" && p.id === store.current.codex);
        this.#suspending = true;
        try { if (active) await this.#apply(store, active, live, true); }
        finally { this.#suspending = false; }
      });
    } finally { await this.#proxy.stop(); this.#takeoverActive = false; }
  }
  saveProxyPreferences(value: unknown): Promise<object> {
    const preferences = proxyPreferences(value);
    return this.#run(async () => {
      const store = await this.#load(); const live = await this.#sync(store, "codex");
      const old = store.proxyPreferences ?? defaultProxyPreferences();
      if (this.#proxy.running && preferences.port !== old.port) throw new ProviderError("Disable local routing before changing its port");
      const current = store.providers.find(p => p.kind === "codex" && p.id === store.current.codex);
      if (old.enabled && !preferences.enabled && current && upstreamFormat(current.config) !== "responses") throw new ProviderError("Switch Codex to a Responses provider before disabling local routing");
      for (const id of preferences.queue) {
        const profile = store.providers.find(p => p.kind === "codex" && p.id === id);
        if (!profile) throw new ProviderError("Failover queue contains a missing provider");
        proxyRoute(profile);
      }
      if (preferences.autoFailoverEnabled && !preferences.queue.length) throw new ProviderError("Add at least one provider to the failover queue");
      store.proxyPreferences = preferences;
      const active = store.providers.find(p => p.kind === "codex" && p.id === store.current.codex);
      this.#suspending = old.enabled && !preferences.enabled;
      try {
        if (active) await this.#apply(store, active, live, true);
        else await atomicWrite(this.#file, json(store));
      } finally { this.#suspending = false; }
      if (!preferences.enabled) await this.#proxy.stop();
      return { preferences: store.proxyPreferences, ...this.#proxy.status, takeover: this.proxyTakeoverActive };
    });
  }
  #ensureManagedProfile(store: Store, kind: "codex" | "claude", accountId: string, label: string, updateName = false): ProviderProfile {
    const authProvider: ManagedAuthProvider = kind === "codex" ? "codex_oauth" : "claude_oauth";
    let profile = store.providers.find(p => p.kind === kind && p.authBinding?.authProvider === authProvider && p.authBinding.accountId === accountId);
    const trimmed = label.trim().slice(0, 80) || (kind === "codex" ? "ChatGPT 账号" : "Claude 账号");
    if (profile) {
      if (updateName || !profile.name.trim()) profile.name = trimmed;
      return profile;
    }
    const existingCount = store.providers.filter(p => p.kind === kind).length;
    profile = {
      id: randomUUID(),
      kind,
      name: trimmed,
      category: "official",
      sortIndex: existingCount,
      config: kind === "codex" ? { auth: {}, config: "" } : { env: {} },
      authBinding: { source: "managed_account", authProvider, accountId },
    };
    store.providers.push(profile);
    return profile;
  }

  #ensureNativeOfficialProfile(store: Store, kind: "codex" | "claude"): ProviderProfile {
    let profile = store.providers.find(p => p.kind === kind && !p.authBinding && (kind === "codex" ? codexOfficial(p.config) : claudeOfficial(p.config)));
    if (profile) return profile;
    const existingCount = store.providers.filter(p => p.kind === kind).length;
    profile = {
      id: randomUUID(),
      kind,
      name: kind === "codex" ? "OpenAI 官方" : "Claude 官方订阅",
      category: "official",
      sortIndex: existingCount,
      config: kind === "codex" ? { auth: {}, config: "" } : { env: {} },
    };
    store.providers.push(profile);
    return profile;
  }

  async #buildAccountsState(store: Store, kind: "codex" | "claude", live: ObjectValue): Promise<ManagedAccountsState> {
    const activeProfile = store.providers.find(p => p.kind === kind && p.id === store.current[kind]);
    const nativeProfile = store.providers.find(p => p.kind === kind && !p.authBinding && (kind === "codex" ? codexOfficial(p.config) : claudeOfficial(p.config)));
    if (kind === "codex") {
      const [accounts, defaultId, nativeLogin] = await Promise.all([
        this.#oauth.list(),
        this.#oauth.defaultId(),
        this.#oauth.inspectNative(live.auth),
      ]);
      const isManaged = activeProfile?.authBinding?.authProvider === "codex_oauth";
      const isOfficial = activeProfile ? codexOfficial(activeProfile.config) : false;
      const activeMode: ManagedAccountsState["activeMode"] = isManaged ? "managed" : isOfficial ? "native" : "third_party";
      const activeAccountId = isManaged ? (activeProfile!.authBinding!.accountId || defaultId || null)
        : isOfficial ? (nativeLogin?.savedAccountId ?? null) : null;
      const rows: ManagedAccountEntry[] = accounts.map((a: OAuthAccount) => {
        const bound = store.providers.find(p => p.kind === "codex" && p.authBinding?.authProvider === "codex_oauth" && p.authBinding.accountId === a.id);
        return {
          id: a.id,
          kind: "codex",
          label: a.displayName || a.email || a.workspace,
          email: a.email,
          ...(a.displayName ? { displayName: a.displayName } : {}),
          detail: a.displayName && a.email ? a.email : a.workspace,
          ...(a.planType ? { planType: a.planType } : {}),
          authenticatedAt: a.authenticatedAt,
          isDefault: a.isDefault,
          active: activeAccountId === a.id,
          providerId: bound?.id ?? null,
        };
      });
      return {
        kind: "codex",
        activeAccountId,
        activeMode,
        activeProviderId: store.current.codex ?? null,
        nativeProviderId: nativeProfile?.id ?? null,
        nativeLogin,
        accounts: rows,
      };
    }
    const [accounts, nativeLogin] = await Promise.all([
      this.#claudeOauth.list(this.paths.claude),
      this.#claudeOauth.inspectSystemDefault(this.paths.claude),
    ]);
    const isManaged = activeProfile?.authBinding?.authProvider === "claude_oauth";
    const isOfficial = activeProfile ? claudeOfficial(activeProfile.config) : false;
    const activeMode: ManagedAccountsState["activeMode"] = isManaged ? "managed" : isOfficial ? "native" : "third_party";
    const activeAccountId = isManaged ? (activeProfile!.authBinding!.accountId ?? null) : null;
    const rows: ManagedAccountEntry[] = accounts.map((a: ClaudeOAuthAccount) => {
      const bound = store.providers.find(p => p.kind === "claude" && p.authBinding?.authProvider === "claude_oauth" && p.authBinding.accountId === a.id);
      return {
        id: a.id,
        kind: "claude",
        label: a.displayName || a.email,
        email: a.email,
        ...(a.displayName ? { displayName: a.displayName } : {}),
        ...(a.displayName && a.email ? { detail: a.email } : a.organizationName ? { detail: a.organizationName } : {}),
        ...(a.planType ? { planType: a.planType } : {}),
        authenticatedAt: a.authenticatedAt,
        ...(a.needsSignIn ? { needsSignIn: true } : {}),
        active: activeAccountId === a.id,
        providerId: bound?.id ?? null,
      };
    });
    return {
      kind: "claude",
      activeAccountId,
      activeMode,
      activeProviderId: store.current.claude ?? null,
      nativeProviderId: nativeProfile?.id ?? null,
      nativeLogin,
      accounts: rows,
    };
  }

  accountsState(kind: "codex" | "claude"): Promise<ManagedAccountsState> {
    return this.#run(async () => {
      const store = await this.#load();
      const live = await this.#sync(store, kind);
      await atomicWrite(this.#file, json(store));
      return this.#buildAccountsState(store, kind, live);
    });
  }

  selectAccount(kind: "codex" | "claude", accountId: string | null): Promise<{ accounts: ManagedAccountsState; providers: ProviderSummary[] }> {
    return this.#run(async () => {
      const store = await this.#load();
      const live = await this.#sync(store, kind);
      let profile: ProviderProfile;
      if (accountId) {
        if (kind === "codex") {
          const account = (await this.#oauth.list()).find(a => a.id === accountId);
          if (!account) throw new ProviderError("ChatGPT 账号不存在，请刷新列表");
          profile = this.#ensureManagedProfile(store, "codex", account.id, account.displayName || account.email || account.workspace);
        } else {
          const account = (await this.#claudeOauth.list(this.paths.claude)).find(a => a.id === accountId);
          if (!account) throw new ProviderError("Claude 账号不存在，请刷新列表");
          if (account.needsSignIn) throw new ProviderError("此 Claude 账号需要重新登录");
          profile = this.#ensureManagedProfile(store, "claude", account.id, account.displayName || account.email);
        }
      } else {
        profile = this.#ensureNativeOfficialProfile(store, kind);
      }
      if (store.current[kind] !== profile.id) {
        await this.#apply(store, profile, live, true);
      } else {
        await atomicWrite(this.#file, json(store));
      }
      const nextLive = await this.#live(kind);
      return {
        accounts: await this.#buildAccountsState(store, kind, nextLive),
        providers: this.#summaries(store, kind, nextLive),
      };
    });
  }

  renameAccount(kind: "codex" | "claude", accountId: string, displayName: string): Promise<{ accounts: ManagedAccountsState; providers: ProviderSummary[] }> {
    return this.#run(async () => {
      const store = await this.#load();
      const live = await this.#sync(store, kind);
      let nextLabel = displayName.trim();
      if (kind === "codex") {
        const list = await this.#oauth.rename(accountId, displayName);
        const item = list.find(a => a.id === accountId);
        if (!item) throw new ProviderError("ChatGPT 账号不存在");
        nextLabel = item.displayName || item.email || item.workspace;
      } else {
        const list = await this.#claudeOauth.rename(accountId, displayName, this.paths.claude);
        const item = list.find(a => a.id === accountId);
        if (!item) throw new ProviderError("Claude 账号不存在");
        nextLabel = item.displayName || item.email;
      }
      this.#ensureManagedProfile(store, kind, accountId, nextLabel, true);
      await atomicWrite(this.#file, json(store));
      return {
        accounts: await this.#buildAccountsState(store, kind, live),
        providers: this.#summaries(store, kind, live),
      };
    });
  }

  removeAccount(kind: "codex" | "claude", accountId: string): Promise<{ accounts: ManagedAccountsState; providers: ProviderSummary[] }> {
    return this.#run(async () => {
      const store = await this.#load();
      const live = await this.#sync(store, kind);
      const authProvider: ManagedAuthProvider = kind === "codex" ? "codex_oauth" : "claude_oauth";
      const active = store.providers.find(p => p.kind === kind && p.id === store.current[kind]);
      const defaultId = kind === "codex" ? await this.#oauth.defaultId() : undefined;
      if (active?.authBinding?.authProvider === authProvider && (active.authBinding.accountId || defaultId) === accountId) {
        throw new ProviderError("请先切换到其他账号或供应商，再移除此账号");
      }
      store.providers = store.providers.filter(p => !(p.kind === kind && p.authBinding?.authProvider === authProvider && p.authBinding.accountId === accountId));
      if (kind === "codex") await this.#oauth.remove(accountId);
      else await this.#claudeOauth.remove(accountId, this.paths.claude);
      await atomicWrite(this.#file, json(store));
      return {
        accounts: await this.#buildAccountsState(store, kind, live),
        providers: this.#summaries(store, kind, live),
      };
    });
  }

  /** Interactive Claude CLI OAuth login runs outside the short file-mutation lock, then registers & syncs under lock. */
  async loginClaudeAccount(options: {
    targetId?: string;
    env?: NodeJS.ProcessEnv;
    onAuthorizationUrl?: (url: string) => void;
    activate?: boolean;
  } = {}): Promise<{ account: ClaudeOAuthAccount; accounts: ManagedAccountsState; providers: ProviderSummary[] }> {
    const account = await this.#claudeOauth.login({
      systemClaudeDir: this.paths.claude,
      ...(options.targetId ? { targetId: options.targetId } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.onAuthorizationUrl ? { onAuthorizationUrl: options.onAuthorizationUrl } : {}),
    });
    const synced = await this.#run(async () => {
      const store = await this.#load();
      const live = await this.#sync(store, "claude");
      const profile = this.#ensureManagedProfile(store, "claude", account.id, account.displayName || account.email, !options.targetId);
      if (options.activate === true) {
        await this.#apply(store, profile, live, true);
      } else {
        await atomicWrite(this.#file, json(store));
      }
      const nextLive = await this.#live("claude");
      return {
        accounts: await this.#buildAccountsState(store, "claude", nextLive),
        providers: this.#summaries(store, "claude", nextLive),
      };
    });
    return { account, ...synced };
  }

  cancelClaudeLogin(): Promise<void> {
    return this.#claudeOauth.cancelLogin();
  }

  async activeClaudeConfigDir(): Promise<string> {
    const store = await this.#load().catch(() => ({ version: 1 as const, providers: [] as ProviderProfile[], current: {} as Partial<Record<AgentKind, string>> }));
    const active = store.providers.find(p => p.kind === "claude" && p.id === store.current.claude);
    if (active?.authBinding?.authProvider === "claude_oauth" && active.authBinding.accountId) {
      return this.#claudeOauth.profileHome(active.authBinding.accountId);
    }
    return this.paths.claude;
  }

  async claudeConfigDirs(): Promise<string[]> {
    const homes = await this.#claudeOauth.allProfileHomes();
    return [...new Set([this.paths.claude, ...homes])];
  }

  oauth(operation: string, id = "", extra = ""): Promise<unknown> {
    return this.#run(async () => {
      if (operation === "list") return this.#oauth.list();
      if (operation === "start") return this.#oauth.start(id || undefined);
      if (operation === "poll") {
        const result = await this.#oauth.poll(id);
        if (!result.pending && result.accountId) {
          const store = await this.#load();
          const account = (await this.#oauth.list()).find(a => a.id === result.accountId);
          if (account) {
            this.#ensureManagedProfile(store, "codex", account.id, account.displayName || account.email || account.workspace);
            await atomicWrite(this.#file, json(store));
          }
        }
        return result;
      }
      if (operation === "cancel") { this.#oauth.cancel(id); return {}; }
      if (operation === "import") {
        const auth = parseObject(await read(join(this.paths.codex, "auth.json")), "Codex auth.json");
        const importedId = await this.#oauth.importNative(auth);
        const list = await this.#oauth.list();
        const account = list.find(a => a.id === importedId);
        if (account) {
          const store = await this.#load();
          this.#ensureManagedProfile(store, "codex", account.id, account.displayName || account.email || account.workspace);
          await atomicWrite(this.#file, json(store));
        }
        return list;
      }
      if (operation === "rename") {
        const list = await this.#oauth.rename(id, extra);
        const account = list.find(a => a.id === id);
        if (account) {
          const store = await this.#load();
          this.#ensureManagedProfile(store, "codex", account.id, account.displayName || account.email || account.workspace, true);
          await atomicWrite(this.#file, json(store));
        }
        return list;
      }
      if (operation === "default") { await this.#oauth.setDefault(id); return this.#oauth.list(); }
      if (operation === "remove") {
        const store = await this.#load();
        const defaultId = await this.#oauth.defaultId();
        if (store.providers.some(p => p.authBinding?.authProvider === "codex_oauth" && (p.authBinding.accountId || defaultId) === id)) throw new ProviderError("此账号仍被供应商使用，请先在卡片中取消绑定或选择其他账号");
        await this.#oauth.remove(id); return this.#oauth.list();
      }
      throw new ProviderError("未知账号操作");
    });
  }
  updateMetadata(kind: AgentKind, id: string, metadata: unknown): Promise<void> {
    const updates = providerMetadata(metadata);
    return this.#run(async () => {
      const store = await this.#load();
      const profile = store.providers.find(p => p.kind === kind && p.id === id);
      if (!profile) throw new ProviderError("供应商不存在，请刷新列表");
      Object.assign(profile, updates);
      await atomicWrite(this.#file, json(store));
    });
  }
  piDefaultProvider(): Promise<string> {
    return this.#run(() => this.#readPiDefault());
  }
  async #readPiDefault(): Promise<string> {
    try { const settings = parseObject(await read(join(this.paths.pi, "settings.json")), "Pi settings.json"); return typeof settings.defaultProvider === "string" ? settings.defaultProvider : ""; }
    catch { return ""; }
  }
  saveCodexPreferences(preferences: CodexPreferences): Promise<CodexPreferences> {
    if (typeof preferences.commonConfig !== "string" || Buffer.byteLength(preferences.commonConfig) > 256_000 || typeof preferences.preserveOfficialLogin !== "boolean") throw new ProviderError("Codex 通用配置格式无效");
    try { parseToml(preferences.commonConfig); } catch { throw new ProviderError("Codex 通用配置必须是有效 TOML"); }
    return this.#run(async () => {
      const store = await this.#load(); const live = await this.#sync(store, "codex");
      store.codexPreferences = { ...preferences, commonCleared: !preferences.commonConfig.trim() };
      const active = store.providers.find(p => p.kind === "codex" && p.id === store.current.codex);
      if (active) await this.#apply(store, active, live, true);
      else await atomicWrite(this.#file, json(store));
      return store.codexPreferences;
    });
  }
  reorder(kind: AgentKind, ids: unknown): Promise<ProviderSummary[]> {
    return this.#run(async () => {
      const store = await this.#load(); const live = await this.#sync(store, kind);
      const profiles = store.providers.filter(p => p.kind === kind);
      if (!Array.isArray(ids) || ids.length !== profiles.length || new Set(ids).size !== ids.length || ids.some(id => typeof id !== "string" || !profiles.some(p => p.id === id))) throw new ProviderError("供应商列表已变化，请刷新后重新排序");
      for (const [index, id] of ids.entries()) profiles.find(p => p.id === id)!.sortIndex = index;
      await atomicWrite(this.#file, json(store));
      return this.#summaries(store, kind, live);
    });
  }
  copy(kind: AgentKind, id: string): Promise<ProviderSummary[]> {
    return this.#run(async () => {
      const store = await this.#load(); const live = await this.#sync(store, kind);
      const source = store.providers.find(p => p.kind === kind && p.id === id);
      if (!source) throw new ProviderError("供应商不存在，请刷新列表");
      let copyId = additive(kind) ? `${id}-copy` : randomUUID();
      if (additive(kind)) for (let suffix = 2; store.providers.some(p => p.kind === kind && p.id === copyId); suffix++) copyId = `${id}-copy-${suffix}`;
      if (copyId.length > 128) throw new ProviderError("供应商标识过长，无法复制；请先缩短标识");
      const copy = { ...structuredClone(source), id: copyId, name: `${source.name} 副本`.slice(0, 80) };
      if ((kind === "pi" || kind === "opencode") && Object.hasOwn(copy.config, "name")) copy.config.name = copy.name;
      // Kimi model keys are global: a copy needs its own.
      if (kind === "kimiCode" && object(copy.config.models)) copy.config.models = Object.fromEntries(Object.entries(copy.config.models).map(([key, model]) => {
        const rest = object(model) ? { ...model } : {}; delete rest.provider;
        return [`${copyId}/${key.startsWith(`${id}/`) ? key.slice(id.length + 1) : key}`, rest];
      }));
      const ordered = store.providers.filter(p => p.kind === kind).sort((a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0));
      ordered.splice(ordered.indexOf(source) + 1, 0, copy);
      ordered.forEach((profile, index) => { profile.sortIndex = index; });
      store.providers.push(copy);
      await atomicWrite(this.#file, json(store));
      return this.#summaries(store, kind, live);
    });
  }
  switch(kind: AgentKind, id: string, enabled = true): Promise<ProviderSummary[]> {
    return this.#run(async () => {
      const store = await this.#load(); const live = await this.#sync(store, kind);
      const profile = store.providers.find(p => p.kind === kind && p.id === id);
      if (!profile) throw new ProviderError("供应商不存在，请在 Host 配置后刷新");
      if (!enabled && !additive(kind)) throw new ProviderError("请切换到其他供应商后再删除当前配置");
      if (this.#summaries(store, kind, live).find(p => p.id === id)?.enabled !== enabled) await this.#apply(store, profile, live, enabled);
      else await atomicWrite(this.#file, json(store));
      return this.#summaries(store, kind, await this.#live(kind));
    });
  }
  remove(kind: AgentKind, id: string): Promise<ProviderSummary[]> {
    return this.#run(async () => {
      const store = await this.#load(); const live = await this.#sync(store, kind);
      const active = this.#summaries(store, kind, live).find(p => p.id === id)?.enabled;
      if (active && !additive(kind)) throw new ProviderError("请先切换到其他供应商，再删除当前配置");
      if (kind === "codex" && store.proxyPreferences?.queue.includes(id)) throw new ProviderError("Remove this provider from the failover queue before deleting it");
      store.providers = store.providers.filter(p => p.kind !== kind || p.id !== id);
      if (active) {
        const native = object(live.providers) ? live.providers[id] : undefined;
        const profile = { id, kind, name: "", config: object(native) ? native : {} };
        await this.#apply(store, profile, live, false);
      } else await atomicWrite(this.#file, json(store));
      return this.#summaries(store, kind, await this.#live(kind));
    });
  }
  /** Enable a provider if needed, then make it the one the Agent uses by default. */
  setDefault(kind: AgentKind, id: string): Promise<ProviderSummary[]> {
    return this.#run(async () => {
      if (!isNativeProviderKind(kind) && kind !== "pi") throw new ProviderError("此 Agent 不支持设置默认供应商");
      const store = await this.#load(); const live = await this.#sync(store, kind);
      const profile = store.providers.find(p => p.kind === kind && p.id === id);
      if (!profile) throw new ProviderError("供应商不存在，请刷新列表");
      await this.#apply(store, profile, live, true, false, true);
      return this.#summaries(store, kind, await this.#live(kind));
    });
  }
  async environment(kind: AgentKind): Promise<NodeJS.ProcessEnv> {
    const store = await this.#load();
    const env = store.providers.find(p => p.kind === kind && p.id === store.current[kind])?.config.env;
    return kind === "dsh" ? { ...process.env, ...(object(env) ? env as Record<string, string> : {}), DSH_HOME: this.paths.dsh, ORBIS_DSH_PROVIDER_ENV: JSON.stringify(object(env) ? env : {}) } : { ...process.env };
  }
  async #apply(store: Store, profile: ProviderProfile, live: ObjectValue, enabled: boolean, liveEdit = false, asDefault = false, defaultModel?: string): Promise<void> {
    const running = this.#proxy.running;
    try { await this.#applyTransaction(store, profile, live, enabled, liveEdit, asDefault, defaultModel); }
    catch (error) { if (!running) await this.#proxy.stop(); throw error; }
  }
  async #applyTransaction(store: Store, profile: ProviderProfile, live: ObjectValue, enabled: boolean, liveEdit: boolean, asDefault: boolean, defaultModel?: string): Promise<void> {
    if (enabled) validateConfig(profile.kind, profile.config);
    const autoProxyNeeded = profile.kind === "codex" && enabled && !codexOfficial(profile.config) && !this.#suspending && upstreamFormat(profile.config) !== "responses";
    const autoEnablingProxy = autoProxyNeeded && store.proxyPreferences?.enabled !== true;
    if (autoEnablingProxy) store.proxyPreferences = { ...(store.proxyPreferences ?? defaultProxyPreferences()), enabled: true };
    const takeover = profile.kind === "codex" && store.proxyPreferences?.enabled === true && !codexOfficial(profile.config) && !this.#suspending;
    const hotSwitch = !!(takeover && store.proxyTakeover && this.#proxy.running);
    const hotAuthCandidate = profile.kind === "codex" && enabled && !this.#suspending && !takeover && !store.proxyTakeover
      && this.#hooks.hotCodexAuth !== undefined && codexOfficial(profile.config) && codexOfficial(live);
    await this.#hooks.beforeApply?.(profile.kind, hotSwitch || hotAuthCandidate, liveEdit);
    let resolvedHotAuth: CodexHotAuth | null = null;
    const desired: { path: string; after: string | null }[] = [];
    if (isNativeProviderKind(profile.kind)) {
      const kind = profile.kind, path = nativeProviderFile(kind, this.paths[kind]);
      const before = this.#revisions.get(path) ?? null, present = Object.hasOwn((live as NativeLive).providers, profile.id);
      const isGlobalDefault = (live as NativeLive).defaultId === profile.id;
      // Choosing a default without editing the node must not rewrite a node the Agent or the user already owns.
      const source = asDefault && !liveEdit && !defaultModel && present ? before
        : writeNativeProvider(kind, before, profile.id, enabled ? profile.config : undefined, profile.nativeFormat === "v2");
      const shouldSelect = enabled && (asDefault || (!!defaultModel && isGlobalDefault));
      const after = shouldSelect ? selectNativeProvider(kind, source, profile.id, defaultModel) : source;
      if (kind === "opencode" && enabled && !present && openCodeV2(profile.config)) profile.nativeFormat = "v2";
      if (after !== before) desired.push({ path, after });
    } else if (profile.kind === "pi") {
      const providers = { ...(object(live.providers) ? live.providers : {}) };
      if (enabled) Object.defineProperty(providers, profile.id, { value: profile.config, enumerable: true, configurable: true, writable: true }); else delete providers[profile.id];
      desired.push({ path: join(this.paths.pi, "models.json"), after: json({ ...live, providers }) });
      if (enabled && (asDefault || (!!defaultModel && this.#piDefault === profile.id))) {
        const settingsPath = join(this.paths.pi, "settings.json");
        const settings = parseObject(await read(settingsPath), "Pi settings.json");
        const modelIds = Array.isArray(profile.config.models) ? profile.config.models.filter(object).map(m => String(m.id ?? "")).filter(Boolean) : [];
        const chosenModel = defaultModel && modelIds.includes(defaultModel) ? defaultModel
          : typeof settings.defaultModel === "string" && modelIds.includes(settings.defaultModel) ? settings.defaultModel
          : modelIds[0];
        const nextSettings: ObjectValue = { ...settings, defaultProvider: profile.id, ...(chosenModel ? { defaultModel: chosenModel } : {}) };
        desired.push({ path: settingsPath, after: json(nextSettings) });
        this.#piDefault = profile.id;
      }
    } else if (profile.kind === "codex") {
      const prepared = prepareCodex(profile.config, profile.category, store.codexPreferences ?? defaultCodexPreferences(), profile.commonConfigEnabled === true, live);
      if (profile.authBinding) {
        if (!codexOfficial(profile.config)) throw new ProviderError("托管账号不能用于第三方端点");
        const managed = await this.#oauth.auth(profile.authBinding.accountId);
        prepared.auth = managed.auth;
        store.managedAuth = managedAuthMarker(managed.accountId, managed.auth);
      } else if (Object.hasOwn(prepared, "auth")) delete store.managedAuth;
      const projection = prepareCatalog(profile.config, prepared.config, this.paths.codex);
      if (takeover) {
        proxyRoute(profile);
        store.proxyToken ??= randomUUID() + randomUUID();
        try { await this.#proxy.start(store.proxyPreferences!.port, store.proxyToken); }
        catch (err) {
          if (autoEnablingProxy && !this.#proxy.running) await this.#proxy.start(0, store.proxyToken);
          else throw err;
        }
        store.proxyPreferences!.port = Number(new URL(this.#proxy.baseUrl).port);
        store.proxyTakeover = projectProxy(projection.config, this.#proxy.baseUrl, store.proxyToken);
        projection.config = store.proxyTakeover.projected;
      } else delete store.proxyTakeover;
      desired.push({ path: join(this.paths.codex, catalogFilename), after: projection.catalog === null ? null : json(projection.catalog) });
      if (Object.hasOwn(prepared, "auth")) desired.push({ path: join(this.paths.codex, "auth.json"), after: prepared.auth === null ? null : json(prepared.auth) });
      desired.push({ path: join(this.paths.codex, "config.toml"), after: projection.config });
      if (hotAuthCandidate && projection.catalog === null
        && normalizeTomlTables(projection.config).trim() === normalizeTomlTables(String(live.config ?? "")).trim()) {
        const authSource = Object.hasOwn(prepared, "auth") ? prepared.auth : live.auth;
        resolvedHotAuth = extractCodexHotAuth(authSource);
        if (!resolvedHotAuth && !profile.authBinding) {
          const doc = parseToml(projection.config);
          const nativeCreds = await codexSubscriptionCredentials(
            this.paths.codex,
            doc.cli_auth_credentials_store,
            authSource,
          ).catch(() => null);
          resolvedHotAuth = extractCodexHotAuth(nativeCreds);
        }
      }
      store.current.codex = profile.id;
    } else if (profile.kind === "claude") {
      const outgoing = (await this.#load()).providers.find(p => p.kind === "claude" && p.id === store.current.claude)?.config;
      const nextClaude = prepareClaude(profile.config, live, outgoing);
      desired.push({ path: join(this.paths.claude, "settings.json"), after: json(nextClaude) });
      if (profile.authBinding?.authProvider === "claude_oauth" && profile.authBinding.accountId) {
        desired.push({ path: join(this.#claudeOauth.profileHome(profile.authBinding.accountId), "settings.json"), after: json(nextClaude) });
      }
      store.current.claude = profile.id;
    } else {
      desired.push({ path: join(this.paths.dsh, "cordis.patch.yml"), after: profile.config.patch as string });
      store.current.dsh = profile.id;
    }
    desired.push({ path: this.#file, after: json(store) });
    const targetPaths = new Set(desired.map(item => item.path));
    const changes: FileChange[] = (await Promise.all(desired.map(async item => ({ ...item, before: this.#revisions.has(item.path) ? this.#revisions.get(item.path)! : await read(item.path) })))).filter(item => item.after !== item.before);
    for (const [path, revision] of this.#revisions) if (targetPaths.has(path) && await read(path) !== revision) throw new ProviderError("配置已被外部修改，请刷新后重试");
    for (const change of changes) if (await read(change.path) !== change.before) throw new ProviderError("配置已被外部修改，请刷新后重试");
    await atomicWrite(this.#journal, json(changes));
    try {
      for (const change of changes) {
        if (await read(change.path) !== change.before) throw new ProviderError("配置已被外部修改，请刷新后重试");
        await atomicWrite(change.path, change.after);
      }
      const hotAuthApplied = resolvedHotAuth !== null && this.#hooks.hotCodexAuth !== undefined
        ? await this.#hooks.hotCodexAuth(resolvedHotAuth).catch(() => false)
        : false;
      await this.#hooks.afterApply?.(profile.kind, hotSwitch || hotAuthApplied, liveEdit);
      await rm(this.#journal);
      this.#takeoverActive = !!store.proxyTakeover;
      if (profile.kind === "codex" && !store.proxyTakeover) await this.#proxy.stop();
    } catch (error) {
      await this.#recover();
      this.#takeoverActive = !!(await this.#load()).proxyTakeover;
      try { await this.#hooks.afterApply?.(profile.kind, hotSwitch, liveEdit); } catch { throw new ProviderError("配置已回滚，但 Agent 重载失败，请重启 Host"); }
      throw error instanceof ProviderError ? error : new ProviderError("切换失败，已恢复原配置；请检查 Agent 安装与配置");
    }
  }
}
