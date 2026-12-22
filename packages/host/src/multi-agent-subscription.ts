import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseDocument } from "yaml";
import type { SubscriptionQuota } from "@orbis/protocol";
import { ProviderError } from "./provider-error.js";
import { proxyFetch, responseJson } from "./provider-network.js";
import {
  queryGitHubCopilotSubscriptionQuota,
  queryGoogleCloudCodeQuota,
  querySubscriptionQuota,
} from "./subscription-quota.js";

export type MultiUpstreamSubscriptionAgentKind = "pi" | "opencode" | "hermes" | "openclaw";

export const MULTI_UPSTREAM_SUBSCRIPTION_AGENTS: readonly MultiUpstreamSubscriptionAgentKind[] = [
  "pi",
  "opencode",
  "hermes",
  "openclaw",
];

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const asRecord = (value: unknown): JsonObject => (isRecord(value) ? value : {});
const asText = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export type UpstreamQuotaFamily =
  | "anthropic"
  | "codex"
  | "github-copilot"
  | "google-cloud-code"
  | "unsupported";

export interface StoredSubscriptionSlot {
  accountId: string;
  upstreamProvider: string;
  label: string;
  email?: string;
  subject?: string;
  planType?: string;
  preferredModel?: string;
  /** Source metadata for OpenCode SQLite / Hermes pool / OpenClaw profile IDs. */
  nativeRefId?: string;
  /** Prevent single-use refresh token rotation on standby read-only checks (Hermes pool). */
  disableReadOnlyRefresh?: boolean;
  /** Private OAuth credential payload; NEVER serialized outside `<stateDir>/subscription-accounts/*.json` or target native store. */
  credential: JsonObject;
  updatedAt: number;
}

interface AgentSubscriptionVaultFile {
  version: 1;
  agentKind: MultiUpstreamSubscriptionAgentKind;
  activeAccountId?: string;
  providerPreferredModels?: Record<string, string>;
  slots: StoredSubscriptionSlot[];
}

export interface MultiAgentStandbyQuotaResult {
  accountId: string;
  label: string;
  upstreamProvider: string;
  sameUpstream: boolean;
  status: "ok" | "unavailable" | "error" | "not_probed";
  quota?: SubscriptionQuota;
  error?: string;
}

export interface MultiAgentSubscriptionQueryResult {
  agentKind: MultiUpstreamSubscriptionAgentKind;
  providerId?: string;
  providerName?: string;
  activeAccountId?: string;
  activeAccountLabel?: string;
  upstreamProvider?: string;
  status: "ok" | "unavailable" | "error";
  quota?: SubscriptionQuota;
  error?: string;
  standbyAccountCount: number;
  standbyAccounts?: MultiAgentStandbyQuotaResult[];
}

export interface MultiAgentSubscriptionSwitchResult {
  agentKind: MultiUpstreamSubscriptionAgentKind;
  previousAccountId: string | null;
  previousUpstreamProvider: string | null;
  accountId: string;
  accountLabel: string;
  upstreamProvider: string;
  defaultModel?: string;
  changed: boolean;
}

export interface MultiAgentSubscriptionPaths {
  pi?: string;
  opencodeData?: string;
  opencodeConfig?: string;
  hermes?: string;
  openclaw?: string;
}

export interface MultiAgentSubscriptionManagerOptions {
  stateDir: string;
  paths?: MultiAgentSubscriptionPaths;
  fetcher?: typeof fetch;
  now?: () => number;
}

interface SqliteStatementLike {
  all(...params: unknown[]): Record<string, unknown>[];
  get(...params: unknown[]): Record<string, unknown> | undefined;
  run(...params: unknown[]): unknown;
}

interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

const OPENAI_CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const OPENAI_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";

function sha256Short(value: string, len = 10): string {
  return createHash("sha256").update(value).digest("hex").slice(0, len);
}

function decodeJwtClaims(token: string): JsonObject | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function classifyUpstreamQuotaFamily(upstreamProvider: string): UpstreamQuotaFamily {
  const slug = upstreamProvider.trim().toLowerCase();
  if (slug === "anthropic" || slug === "claude") return "anthropic";
  if (
    slug === "openai-codex" ||
    slug === "openai" ||
    slug === "openai-chatgpt" ||
    slug === "codex" ||
    slug === "chatgpt"
  ) {
    return "codex";
  }
  if (slug === "github-copilot" || slug === "copilot") return "github-copilot";
  if (
    slug === "google-gemini-cli" ||
    slug === "google-antigravity" ||
    slug === "gemini-cli" ||
    slug === "antigravity"
  ) {
    return "google-cloud-code";
  }
  return "unsupported";
}

function upstreamDisplayName(upstreamProvider: string): string {
  const slug = upstreamProvider.trim().toLowerCase();
  if (slug === "anthropic" || slug === "claude") return "Anthropic (Claude OAuth)";
  if (slug === "openai-codex") return "OpenAI Codex (ChatGPT OAuth)";
  if (slug === "openai" || slug === "openai-chatgpt") return "OpenAI (ChatGPT OAuth)";
  if (slug === "github-copilot" || slug === "copilot") return "GitHub Copilot";
  if (slug === "google-gemini-cli" || slug === "google-antigravity") return "Google Cloud Code";
  if (slug === "google-ai-ultra") return "Google AI Ultra";
  if (slug === "kimi-coding") return "Kimi Code (OAuth)";
  if (slug === "nous") return "Nous Portal";
  return upstreamProvider;
}

function looksLikeAnthropicOAuthToken(token: string): boolean {
  const t = token.trim();
  if (!t) return false;
  if (t.startsWith("sk-ant-api")) return false;
  return t.startsWith("sk-ant-oat") || !t.startsWith("sk-ant-");
}

function looksLikeOpenAiApiKey(token: string): boolean {
  const t = token.trim();
  return /^sk-(?:proj-|svcacct-|live-|test-|[A-Za-z0-9]{20,})/u.test(t) && t.split(".").length !== 3;
}

interface ExtractedIdentity {
  slug: string;
  label: string;
  email?: string;
  subject?: string;
  planType?: string;
  accountIdClaim?: string;
}

function extractCredentialIdentity(
  upstreamProvider: string,
  cred: JsonObject,
  fallbackLabel?: string,
): ExtractedIdentity {
  const access =
    asText(cred.access) ||
    asText(cred.access_token) ||
    asText(cred.accessToken) ||
    asText(asRecord(cred.tokens).access_token);
  const refresh =
    asText(cred.refresh) ||
    asText(cred.refresh_token) ||
    asText(cred.refreshToken) ||
    asText(asRecord(cred.tokens).refresh_token);
  const idToken =
    asText(cred.id_token) ||
    asText(cred.idToken) ||
    asText(asRecord(cred.tokens).id_token);
  const explicitAccountId =
    asText(cred.accountId) ||
    asText(cred.account_id) ||
    asText(asRecord(cred.metadata).accountID) ||
    asText(asRecord(cred.metadata).accountId) ||
    asText(asRecord(cred.tokens).account_id);
  const explicitEmail = asText(cred.email) || asText(asRecord(cred.metadata).email);

  const idClaims = idToken ? decodeJwtClaims(idToken) : null;
  const accessClaims = access ? decodeJwtClaims(access) : null;
  const authClaim =
    asRecord(idClaims?.["https://api.openai.com/auth"] ?? accessClaims?.["https://api.openai.com/auth"]);
  const profileClaim =
    asRecord(idClaims?.["https://api.openai.com/profile"] ?? accessClaims?.["https://api.openai.com/profile"]);

  const email =
    explicitEmail ||
    asText(idClaims?.email) ||
    asText(profileClaim.email) ||
    asText(accessClaims?.email) ||
    undefined;
  const subject =
    asText(idClaims?.sub) ||
    asText(accessClaims?.sub) ||
    asText(authClaim.user_id) ||
    undefined;
  const accountIdClaim =
    explicitAccountId ||
    asText(authClaim.chatgpt_account_id) ||
    undefined;
  const planType =
    asText(cred.planType) ||
    asText(authClaim.chatgpt_plan_type) ||
    undefined;

  const identitySeed =
    subject && accountIdClaim
      ? `${subject}:${accountIdClaim}`
      : subject
        ? subject
        : email
          ? email.toLowerCase()
          : accountIdClaim
            ? accountIdClaim
            : refresh || access || fallbackLabel || upstreamProvider;

  const slug = sha256Short(`${upstreamProvider}:${identitySeed}`, 10);
  const cleanFallback =
    fallbackLabel && fallbackLabel.toLowerCase() !== "oauth" && fallbackLabel.toLowerCase() !== "api key"
      ? fallbackLabel
      : undefined;
  const baseLabel = email || cleanFallback || `${upstreamDisplayName(upstreamProvider)} (${slug.slice(0, 6)})`;
  const label = planType && !baseLabel.includes(planType) ? `${baseLabel} [${planType}]` : baseLabel;

  return {
    slug,
    label,
    ...(email ? { email } : {}),
    ...(subject ? { subject } : {}),
    ...(planType ? { planType } : {}),
    ...(accountIdClaim ? { accountIdClaim } : {}),
  };
}

async function readTextIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if (asRecord(err).code === "ENOENT") return null;
    throw err;
  }
}

async function readJsonObjectIfExists(path: string): Promise<JsonObject | null> {
  const raw = await readTextIfExists(path);
  if (raw === null) return null;
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function atomicWritePrivate(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function openSqliteDatabase(
  dbPath: string,
  readOnly: boolean,
): Promise<SqliteDatabaseLike | null> {
  const exists = await stat(dbPath).then((s) => s.isFile(), () => false);
  if (!exists) return null;
  try {
    const sqlite = (await import("node:sqlite")) as unknown as {
      DatabaseSync: new (path: string, options?: { open?: boolean; readOnly?: boolean }) => SqliteDatabaseLike;
    };
    return readOnly
      ? new sqlite.DatabaseSync(dbPath, { open: true, readOnly: true })
      : new sqlite.DatabaseSync(dbPath, { open: true });
  } catch {
    return null;
  }
}

function isQuotaWarningOrExhausted(quota: SubscriptionQuota): boolean {
  if (Array.isArray(quota.pools) && quota.pools.length > 0) {
    for (const pool of quota.pools) {
      for (const w of pool.windows) {
        if (typeof w.remainingPercent === "number" && w.remainingPercent <= 20) {
          return true;
        }
      }
    }
  }
  for (const w of quota.windows) {
    if (typeof w.remainingPercent === "number" && w.remainingPercent <= 20) {
      return true;
    }
  }
  return false;
}

export class MultiAgentSubscriptionManager {
  readonly #stateDir: string;
  readonly #paths: MultiAgentSubscriptionPaths;
  readonly #fetcher: typeof fetch;
  readonly #now: () => number;
  readonly #locks = new Map<MultiUpstreamSubscriptionAgentKind, Promise<unknown>>();

  constructor(options: MultiAgentSubscriptionManagerOptions) {
    this.#stateDir = options.stateDir;
    this.#paths = options.paths ?? {};
    this.#fetcher =
      options.fetcher ?? ((input: string | URL | Request, init?: RequestInit) => proxyFetch(input, init));
    this.#now = options.now ?? (() => Date.now());
  }

  #vaultPath(kind: MultiUpstreamSubscriptionAgentKind): string {
    return join(this.#stateDir, "subscription-accounts", `${kind}.json`);
  }

  #resolvePiDir(): string {
    return this.#paths.pi || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  }

  #resolveOpenCodeDataDir(): string {
    return (
      this.#paths.opencodeData ||
      join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode")
    );
  }

  #resolveOpenCodeConfigDir(): string {
    return (
      this.#paths.opencodeConfig ||
      process.env.OPENCODE_CONFIG_DIR ||
      join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
    );
  }

  #resolveHermesDir(): string {
    return this.#paths.hermes || process.env.HERMES_HOME || join(homedir(), ".hermes");
  }

  #resolveOpenClawDir(): string {
    return this.#paths.openclaw || process.env.OPENCLAW_STATE_DIR || join(homedir(), ".openclaw");
  }

  #withLock<T>(kind: MultiUpstreamSubscriptionAgentKind, fn: () => Promise<T>): Promise<T> {
    const prev = this.#locks.get(kind) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.#locks.set(
      kind,
      next.catch(() => {}),
    );
    return next;
  }

  async #loadVault(kind: MultiUpstreamSubscriptionAgentKind): Promise<AgentSubscriptionVaultFile> {
    const parsed = await readJsonObjectIfExists(this.#vaultPath(kind));
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.slots)) {
      return { version: 1, agentKind: kind, providerPreferredModels: {}, slots: [] };
    }
    return {
      version: 1,
      agentKind: kind,
      ...(typeof parsed.activeAccountId === "string" ? { activeAccountId: parsed.activeAccountId } : {}),
      providerPreferredModels: isRecord(parsed.providerPreferredModels)
        ? (Object.fromEntries(
            Object.entries(parsed.providerPreferredModels).filter(([, v]) => typeof v === "string"),
          ) as Record<string, string>)
        : {},
      slots: (parsed.slots as unknown[]).filter(isRecord).map((s) => ({
        accountId: asText(s.accountId),
        upstreamProvider: asText(s.upstreamProvider),
        label: asText(s.label) || asText(s.accountId),
        ...(asText(s.email) ? { email: asText(s.email) } : {}),
        ...(asText(s.subject) ? { subject: asText(s.subject) } : {}),
        ...(asText(s.planType) ? { planType: asText(s.planType) } : {}),
        ...(asText(s.preferredModel) ? { preferredModel: asText(s.preferredModel) } : {}),
        ...(asText(s.nativeRefId) ? { nativeRefId: asText(s.nativeRefId) } : {}),
        ...(s.disableReadOnlyRefresh === true ? { disableReadOnlyRefresh: true } : {}),
        credential: asRecord(s.credential),
        updatedAt: typeof s.updatedAt === "number" ? s.updatedAt : 0,
      })).filter((s) => Boolean(s.accountId && s.upstreamProvider)),
    };
  }

  async #saveVault(kind: MultiUpstreamSubscriptionAgentKind, vault: AgentSubscriptionVaultFile): Promise<void> {
    await atomicWritePrivate(this.#vaultPath(kind), JSON.stringify(vault, null, 2) + "\n");
  }

  #upsertVaultSlot(
    vault: AgentSubscriptionVaultFile,
    candidate: Omit<StoredSubscriptionSlot, "updatedAt">,
  ): StoredSubscriptionSlot {
    const now = this.#now();
    const existing = vault.slots.find(
      (s) =>
        s.accountId === candidate.accountId ||
        (s.upstreamProvider === candidate.upstreamProvider &&
          Boolean(candidate.subject) &&
          s.subject === candidate.subject) ||
        (s.upstreamProvider === candidate.upstreamProvider &&
          !candidate.subject &&
          Boolean(candidate.email) &&
          s.email?.toLowerCase() === candidate.email?.toLowerCase()),
    );
    if (existing) {
      existing.credential = structuredClone(candidate.credential);
      existing.updatedAt = now;
      if (candidate.email) existing.email = candidate.email;
      if (candidate.subject) existing.subject = candidate.subject;
      if (candidate.planType) existing.planType = candidate.planType;
      if (candidate.preferredModel) existing.preferredModel = candidate.preferredModel;
      if (candidate.nativeRefId) existing.nativeRefId = candidate.nativeRefId;
      if (candidate.disableReadOnlyRefresh !== undefined) {
        existing.disableReadOnlyRefresh = candidate.disableReadOnlyRefresh;
      }
      if (!existing.label || existing.label === existing.accountId) {
        existing.label = candidate.label;
      }
      return existing;
    }
    const created: StoredSubscriptionSlot = {
      ...candidate,
      credential: structuredClone(candidate.credential),
      updatedAt: now,
    };
    vault.slots.push(created);
    return created;
  }

  async #syncLiveState(kind: MultiUpstreamSubscriptionAgentKind): Promise<{
    vault: AgentSubscriptionVaultFile;
    activeSlot: StoredSubscriptionSlot | null;
    configuredUpstream: string | null;
    nonSubscriptionReason?: string;
  }> {
    const vault = await this.#loadVault(kind);
    let dirty = false;

    if (kind === "pi") {
      const piDir = this.#resolvePiDir();
      const [authJson, settingsJson] = await Promise.all([
        readJsonObjectIfExists(join(piDir, "auth.json")),
        readJsonObjectIfExists(join(piDir, "settings.json")),
      ]);
      const defaultProvider = asText(settingsJson?.defaultProvider) || null;
      const defaultModel = asText(settingsJson?.defaultModel) || undefined;
      if (defaultProvider && defaultModel) {
        vault.providerPreferredModels ??= {};
        if (vault.providerPreferredModels[defaultProvider] !== defaultModel) {
          vault.providerPreferredModels[defaultProvider] = defaultModel;
          dirty = true;
        }
      }

      const liveActiveByProvider = new Map<string, StoredSubscriptionSlot>();
      if (authJson) {
        for (const [providerId, rawCred] of Object.entries(authJson)) {
          if (!isRecord(rawCred) || rawCred.type !== "oauth") continue;
          const access = asText(rawCred.access);
          const refresh = asText(rawCred.refresh);
          if (!access && !refresh) continue;
          const ident = extractCredentialIdentity(providerId, rawCred);
          const slot = this.#upsertVaultSlot(vault, {
            accountId: `${providerId}:${ident.slug}`,
            upstreamProvider: providerId,
            label: ident.label,
            ...(ident.email ? { email: ident.email } : {}),
            ...(ident.subject ? { subject: ident.subject } : {}),
            ...(ident.planType ? { planType: ident.planType } : {}),
            ...(defaultProvider === providerId && defaultModel ? { preferredModel: defaultModel } : {}),
            credential: rawCred,
          });
          liveActiveByProvider.set(providerId, slot);
          dirty = true;
        }
      }

      let activeSlot: StoredSubscriptionSlot | null = null;
      let nonSubscriptionReason: string | undefined;
      if (defaultProvider) {
        activeSlot = liveActiveByProvider.get(defaultProvider) ?? null;
        if (!activeSlot) {
          const rawEntry = authJson?.[defaultProvider];
          if (isRecord(rawEntry) && rawEntry.type === "api_key") {
            nonSubscriptionReason = `Pi 当前默认供应商 (${defaultProvider}) 使用 API Key，不提供订阅百分比配额`;
          } else {
            nonSubscriptionReason = `Pi 当前默认供应商 (${defaultProvider}) 未登录官方 OAuth 订阅`;
          }
        }
      } else if (liveActiveByProvider.size === 1) {
        activeSlot = [...liveActiveByProvider.values()][0] ?? null;
      } else if (liveActiveByProvider.size > 1) {
        activeSlot =
          (vault.activeAccountId
            ? [...liveActiveByProvider.values()].find((s) => s.accountId === vault.activeAccountId)
            : undefined) ??
          [...liveActiveByProvider.values()][0] ??
          null;
      } else {
        nonSubscriptionReason = "Pi 当前未登录任何官方 OAuth 订阅账号";
      }

      if (activeSlot && vault.activeAccountId !== activeSlot.accountId) {
        vault.activeAccountId = activeSlot.accountId;
        dirty = true;
      }
      if (dirty) await this.#saveVault(kind, vault);
      return {
        vault,
        activeSlot,
        configuredUpstream: activeSlot?.upstreamProvider ?? defaultProvider,
        ...(nonSubscriptionReason ? { nonSubscriptionReason } : {}),
      };
    }

    if (kind === "opencode") {
      const dataDir = this.#resolveOpenCodeDataDir();
      const configDir = this.#resolveOpenCodeConfigDir();
      const [configJson, legacyAuth] = await Promise.all([
        readJsonObjectIfExists(join(configDir, "opencode.json")),
        readJsonObjectIfExists(join(dataDir, "auth.json")),
      ]);
      const modelStr = asText(configJson?.model);
      const slashIdx = modelStr.indexOf("/");
      const configuredProvider = slashIdx > 0 ? modelStr.slice(0, slashIdx).trim() : null;
      const configuredModel = slashIdx > 0 ? modelStr.slice(slashIdx + 1).trim() : undefined;
      if (configuredProvider && configuredModel) {
        vault.providerPreferredModels ??= {};
        if (vault.providerPreferredModels[configuredProvider] !== configuredModel) {
          vault.providerPreferredModels[configuredProvider] = configuredModel;
          dirty = true;
        }
      }

      const activeSlotByUpstream = new Map<string, StoredSubscriptionSlot>();
      const dbPath = join(dataDir, "opencode.db");
      const db = await openSqliteDatabase(dbPath, true);
      if (db) {
        try {
          const cols = db.prepare("PRAGMA table_info(credential)").all();
          if (cols.length > 0) {
            const colNames = new Set(cols.map((c) => String(c.name ?? "")));
            const providerCol = colNames.has("integration_id")
              ? "integration_id"
              : colNames.has("connector_id")
                ? "connector_id"
                : null;
            if (providerCol) {
              const rows = db
                .prepare(
                  `SELECT id, ${providerCol} AS provider_id, label, method_id, active, value FROM credential`,
                )
                .all();
              for (const row of rows) {
                const providerId = asText(row.provider_id);
                const rowId = asText(row.id);
                if (!providerId || !rowId || typeof row.value !== "string") continue;
                let parsedVal: unknown;
                try {
                  parsedVal = JSON.parse(row.value);
                } catch {
                  continue;
                }
                if (!isRecord(parsedVal)) continue;
                const isOauth =
                  parsedVal.type === "oauth" ||
                  ["oauth", "chatgpt-browser", "device"].includes(asText(row.method_id));
                if (!isOauth) continue;
                const access = asText(parsedVal.access);
                const refresh = asText(parsedVal.refresh);
                if (!access && !refresh) continue;
                const ident = extractCredentialIdentity(providerId, parsedVal, asText(row.label));
                const slot = this.#upsertVaultSlot(vault, {
                  accountId: `${providerId}:${ident.slug}`,
                  upstreamProvider: providerId,
                  label: ident.label,
                  ...(ident.email ? { email: ident.email } : {}),
                  ...(ident.subject ? { subject: ident.subject } : {}),
                  ...(ident.planType ? { planType: ident.planType } : {}),
                  ...(configuredProvider === providerId && configuredModel
                    ? { preferredModel: configuredModel }
                    : {}),
                  nativeRefId: rowId,
                  credential: parsedVal,
                });
                const isActiveRow = row.active === 1 || row.active === true;
                if (isActiveRow || !activeSlotByUpstream.has(providerId)) {
                  activeSlotByUpstream.set(providerId, slot);
                }
                dirty = true;
              }
            }
          }
        } finally {
          db.close();
        }
      }

      if (legacyAuth) {
        for (const [providerId, rawCred] of Object.entries(legacyAuth)) {
          if (!isRecord(rawCred) || rawCred.type !== "oauth") continue;
          const access = asText(rawCred.access);
          const refresh = asText(rawCred.refresh);
          if (!access && !refresh) continue;
          const ident = extractCredentialIdentity(providerId, rawCred);
          const slot = this.#upsertVaultSlot(vault, {
            accountId: `${providerId}:${ident.slug}`,
            upstreamProvider: providerId,
            label: ident.label,
            ...(ident.email ? { email: ident.email } : {}),
            ...(ident.subject ? { subject: ident.subject } : {}),
            ...(ident.planType ? { planType: ident.planType } : {}),
            ...(configuredProvider === providerId && configuredModel
              ? { preferredModel: configuredModel }
              : {}),
            credential: rawCred,
          });
          if (!activeSlotByUpstream.has(providerId)) {
            activeSlotByUpstream.set(providerId, slot);
          }
          dirty = true;
        }
      }

      let activeSlot: StoredSubscriptionSlot | null = null;
      let nonSubscriptionReason: string | undefined;
      if (configuredProvider) {
        activeSlot = activeSlotByUpstream.get(configuredProvider) ?? null;
        if (!activeSlot) {
          nonSubscriptionReason = `OpenCode 当前默认供应商 (${configuredProvider}) 使用 API Key 或未登录 OAuth 订阅`;
        }
      } else if (activeSlotByUpstream.size >= 1) {
        activeSlot =
          (vault.activeAccountId
            ? [...activeSlotByUpstream.values()].find((s) => s.accountId === vault.activeAccountId)
            : undefined) ??
          [...activeSlotByUpstream.values()][0] ??
          null;
      } else {
        nonSubscriptionReason = "OpenCode 当前未登录任何官方 OAuth 订阅账号";
      }

      if (activeSlot && vault.activeAccountId !== activeSlot.accountId) {
        vault.activeAccountId = activeSlot.accountId;
        dirty = true;
      }
      if (dirty) await this.#saveVault(kind, vault);
      return {
        vault,
        activeSlot,
        configuredUpstream: activeSlot?.upstreamProvider ?? configuredProvider,
        ...(nonSubscriptionReason ? { nonSubscriptionReason } : {}),
      };
    }

    if (kind === "hermes") {
      const hermesDir = this.#resolveHermesDir();
      const [authJson, configText] = await Promise.all([
        readJsonObjectIfExists(join(hermesDir, "auth.json")),
        readTextIfExists(join(hermesDir, "config.yaml")),
      ]);
      let cfgProvider: string | null = null;
      let cfgModel: string | undefined;
      if (configText) {
        try {
          const doc = parseDocument(configText);
          const js = doc.toJS() as unknown;
          if (isRecord(js)) {
            if (isRecord(js.model)) {
              cfgProvider = asText(js.model.provider) || null;
              cfgModel = asText(js.model.default) || undefined;
            } else if (typeof js.provider === "string") {
              cfgProvider = asText(js.provider) || null;
            }
          }
        } catch {
          // ignore malformed config.yaml
        }
      }
      const activeProvider = cfgProvider || asText(authJson?.active_provider) || null;
      if (activeProvider && cfgModel) {
        vault.providerPreferredModels ??= {};
        vault.providerPreferredModels[activeProvider] = cfgModel;
        dirty = true;
      }

      const topSlotByProvider = new Map<string, StoredSubscriptionSlot>();
      const poolObj = asRecord(authJson?.credential_pool);
      for (const [providerId, rawList] of Object.entries(poolObj)) {
        if (!Array.isArray(rawList)) continue;
        const entries = rawList
          .filter(isRecord)
          .sort((a, b) => {
            const pa = typeof a.priority === "number" ? a.priority : 999;
            const pb = typeof b.priority === "number" ? b.priority : 999;
            return pa - pb;
          });
        for (const entry of entries) {
          const access = asText(entry.access_token);
          const refresh = asText(entry.refresh_token);
          const authType = asText(entry.auth_type);
          const family = classifyUpstreamQuotaFamily(providerId);
          const isOauthLike =
            authType === "oauth" ||
            (family === "anthropic" && looksLikeAnthropicOAuthToken(access)) ||
            (family === "codex" && Boolean(access) && !looksLikeOpenAiApiKey(access)) ||
            (family === "github-copilot" && Boolean(access));
          if (!isOauthLike || (!access && !refresh)) continue;
          const poolId = asText(entry.id);
          const ident = extractCredentialIdentity(providerId, entry, asText(entry.label));
          const slot = this.#upsertVaultSlot(vault, {
            accountId: `${providerId}:${poolId || ident.slug}`,
            upstreamProvider: providerId,
            label: ident.label,
            ...(ident.email ? { email: ident.email } : {}),
            ...(ident.subject ? { subject: ident.subject } : {}),
            ...(ident.planType ? { planType: ident.planType } : {}),
            ...(poolId ? { nativeRefId: poolId } : {}),
            // Hermes Codex pool tokens may use single-use refresh tokens; never rotate on standby probe.
            disableReadOnlyRefresh: family === "codex",
            credential: entry,
          });
          if (!topSlotByProvider.has(providerId)) {
            topSlotByProvider.set(providerId, slot);
          }
          dirty = true;
        }
      }

      const providersObj = asRecord(authJson?.providers);
      for (const [providerId, rawState] of Object.entries(providersObj)) {
        if (!isRecord(rawState)) continue;
        const tokens = asRecord(rawState.tokens);
        const access = asText(rawState.access_token) || asText(tokens.access_token);
        const refresh = asText(rawState.refresh_token) || asText(tokens.refresh_token);
        if (!access && !refresh) continue;
        const family = classifyUpstreamQuotaFamily(providerId);
        if (family === "codex" && looksLikeOpenAiApiKey(access)) continue;
        if (family === "anthropic" && !looksLikeAnthropicOAuthToken(access)) continue;
        const ident = extractCredentialIdentity(providerId, rawState);
        const slot = this.#upsertVaultSlot(vault, {
          accountId: `${providerId}:${ident.slug}`,
          upstreamProvider: providerId,
          label: ident.label,
          ...(ident.email ? { email: ident.email } : {}),
          ...(ident.subject ? { subject: ident.subject } : {}),
          ...(ident.planType ? { planType: ident.planType } : {}),
          disableReadOnlyRefresh: family === "codex",
          credential: rawState,
        });
        if (!topSlotByProvider.has(providerId)) {
          topSlotByProvider.set(providerId, slot);
        }
        dirty = true;
      }

      let activeSlot: StoredSubscriptionSlot | null = null;
      let nonSubscriptionReason: string | undefined;
      if (activeProvider) {
        activeSlot = topSlotByProvider.get(activeProvider) ?? null;
        if (!activeSlot) {
          nonSubscriptionReason = `Hermes 当前活跃供应商 (${activeProvider}) 未配置可查询的官方 OAuth 订阅凭据`;
        }
      } else if (topSlotByProvider.size >= 1) {
        activeSlot = [...topSlotByProvider.values()][0] ?? null;
      } else {
        nonSubscriptionReason = "Hermes 当前未登录任何官方 OAuth 订阅账号";
      }

      if (activeSlot && vault.activeAccountId !== activeSlot.accountId) {
        vault.activeAccountId = activeSlot.accountId;
        dirty = true;
      }
      if (dirty) await this.#saveVault(kind, vault);
      return {
        vault,
        activeSlot,
        configuredUpstream: activeSlot?.upstreamProvider ?? activeProvider,
        ...(nonSubscriptionReason ? { nonSubscriptionReason } : {}),
      };
    }

    // openclaw
    const ocDir = this.#resolveOpenClawDir();
    const primaryProfilesPath = join(ocDir, "agents", "main", "agent", "auth-profiles.json");
    const fallbackProfilesPath = join(ocDir, "auth-profiles.json");
    const [primaryProfiles, fallbackProfiles, ocConfig] = await Promise.all([
      readJsonObjectIfExists(primaryProfilesPath),
      readJsonObjectIfExists(fallbackProfilesPath),
      readJsonObjectIfExists(join(ocDir, "openclaw.json")),
    ]);
    const profilesDoc = primaryProfiles ?? fallbackProfiles;
    const primaryModelStr = asText(asRecord(asRecord(asRecord(ocConfig?.agents).defaults).model).primary);
    const slashIdx = primaryModelStr.indexOf("/");
    const configuredProvider = slashIdx > 0 ? primaryModelStr.slice(0, slashIdx).trim() : null;

    const topSlotByProvider = new Map<string, StoredSubscriptionSlot>();
    if (profilesDoc && isRecord(profilesDoc.profiles)) {
      const profilesMap = profilesDoc.profiles;
      const orderMap = asRecord(profilesDoc.order);
      const entries = Object.entries(profilesMap).filter(([, v]) => isRecord(v)) as Array<[string, JsonObject]>;

      const byProvider = new Map<string, Array<[string, JsonObject]>>();
      for (const [profileKey, prof] of entries) {
        const providerId = asText(prof.provider) || (profileKey.includes(":") ? profileKey.split(":")[0]! : "");
        if (!providerId) continue;
        const type = asText(prof.type);
        const access = asText(prof.access) || asText(prof.token);
        const refresh = asText(prof.refresh);
        if (type !== "oauth" && !(classifyUpstreamQuotaFamily(providerId) === "github-copilot" && access)) {
          continue;
        }
        if (!access && !refresh) continue;
        const list = byProvider.get(providerId) ?? [];
        list.push([profileKey, prof]);
        byProvider.set(providerId, list);
      }

      for (const [providerId, list] of byProvider.entries()) {
        const rawOrder = orderMap[providerId];
        const orderArr = Array.isArray(rawOrder) ? rawOrder.map((x) => String(x)) : [];
        list.sort(([ka], [kb]) => {
          const ia = orderArr.indexOf(ka);
          const ib = orderArr.indexOf(kb);
          if (ia !== -1 && ib !== -1) return ia - ib;
          if (ia !== -1) return -1;
          if (ib !== -1) return 1;
          return 0;
        });
        for (const [profileKey, prof] of list) {
          const ident = extractCredentialIdentity(providerId, prof, profileKey);
          const slot = this.#upsertVaultSlot(vault, {
            accountId: profileKey,
            upstreamProvider: providerId,
            label: ident.label,
            ...(ident.email ? { email: ident.email } : {}),
            ...(ident.subject ? { subject: ident.subject } : {}),
            ...(ident.planType ? { planType: ident.planType } : {}),
            nativeRefId: profileKey,
            credential: prof,
          });
          if (!topSlotByProvider.has(providerId)) {
            topSlotByProvider.set(providerId, slot);
          }
          dirty = true;
        }
      }
    }

    let activeSlot: StoredSubscriptionSlot | null = null;
    let nonSubscriptionReason: string | undefined;
    if (configuredProvider) {
      activeSlot = topSlotByProvider.get(configuredProvider) ?? null;
      if (!activeSlot) {
        nonSubscriptionReason = `OpenClaw 当前默认供应商 (${configuredProvider}) 未配置官方 OAuth 订阅凭据`;
      }
    } else if (topSlotByProvider.size >= 1) {
      activeSlot = [...topSlotByProvider.values()][0] ?? null;
    } else {
      nonSubscriptionReason = "OpenClaw 当前未登录任何官方 OAuth 订阅账号";
    }

    if (activeSlot && vault.activeAccountId !== activeSlot.accountId) {
      vault.activeAccountId = activeSlot.accountId;
      dirty = true;
    }
    if (dirty) await this.#saveVault(kind, vault);
    return {
      vault,
      activeSlot,
      configuredUpstream: activeSlot?.upstreamProvider ?? configuredProvider,
      ...(nonSubscriptionReason ? { nonSubscriptionReason } : {}),
    };
  }

  async #refreshCodexOAuthIfNeeded(slot: StoredSubscriptionSlot): Promise<string | null> {
    if (slot.disableReadOnlyRefresh) return null;
    const cred = slot.credential;
    const refresh =
      asText(cred.refresh) ||
      asText(cred.refresh_token) ||
      asText(asRecord(cred.tokens).refresh_token);
    if (!refresh) return null;
    try {
      const response = await this.#fetcher(OPENAI_OAUTH_TOKEN_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: OPENAI_CODEX_OAUTH_CLIENT_ID,
          refresh_token: refresh,
        }).toString(),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const body = asRecord(await responseJson(response, 64_000));
      const nextAccess = asText(body.access_token);
      if (!nextAccess) return null;
      const nextRefresh = asText(body.refresh_token) || refresh;
      const expiresIn = typeof body.expires_in === "number" && Number.isFinite(body.expires_in) ? body.expires_in : 3600;
      const expiresAt = this.#now() + Math.round(expiresIn * 1000);
      if (Object.hasOwn(cred, "access")) {
        cred.access = nextAccess;
        cred.refresh = nextRefresh;
        cred.expires = expiresAt;
      } else if (isRecord(cred.tokens)) {
        cred.tokens.access_token = nextAccess;
        cred.tokens.refresh_token = nextRefresh;
      } else {
        cred.access_token = nextAccess;
        cred.refresh_token = nextRefresh;
      }
      slot.updatedAt = this.#now();
      return nextAccess;
    } catch {
      return null;
    }
  }

  async #querySlotQuota(
    kind: MultiUpstreamSubscriptionAgentKind,
    vault: AgentSubscriptionVaultFile,
    slot: StoredSubscriptionSlot,
  ): Promise<{ status: "ok" | "unavailable" | "error"; quota?: SubscriptionQuota; error?: string }> {
    const family = classifyUpstreamQuotaFamily(slot.upstreamProvider);
    if (family === "unsupported") {
      return {
        status: "unavailable",
        error: `${upstreamDisplayName(slot.upstreamProvider)} 官方暂未提供订阅剩余百分比查询接口`,
      };
    }

    const cred = slot.credential;
    const now = this.#now();

    try {
      if (family === "anthropic") {
        const access =
          asText(cred.access) ||
          asText(cred.access_token) ||
          asText(cred.accessToken) ||
          asText(cred.token);
        if (!access || !looksLikeAnthropicOAuthToken(access)) {
          return { status: "unavailable", error: "当前 Anthropic 凭据为 API Key，不提供订阅配额" };
        }
        const rawExpires = cred.expires ?? cred.expires_at_ms ?? cred.expiresAt;
        const expiresAt = typeof rawExpires === "number" && Number.isFinite(rawExpires) ? rawExpires : undefined;
        const quota = await querySubscriptionQuota(
          "claude",
          {
            claudeAiOauth: {
              accessToken: access,
              ...(expiresAt !== undefined ? { expiresAt } : {}),
            },
          },
          { fetcher: this.#fetcher, now },
        );
        return { status: "ok", quota };
      }

      if (family === "codex") {
        let access =
          asText(cred.access) ||
          asText(cred.access_token) ||
          asText(asRecord(cred.tokens).access_token) ||
          asText(cred.token);
        if (!access || looksLikeOpenAiApiKey(access)) {
          return { status: "unavailable", error: "当前 OpenAI 凭据为 API Key，不提供 ChatGPT 订阅配额" };
        }
        const accountId =
          asText(cred.accountId) ||
          asText(cred.account_id) ||
          asText(asRecord(cred.metadata).accountID) ||
          asText(asRecord(cred.metadata).accountId) ||
          asText(asRecord(cred.tokens).account_id);
        const rawExpires = typeof cred.expires === "number" ? cred.expires : undefined;
        const claims = decodeJwtClaims(access);
        const jwtExpMs =
          typeof claims?.exp === "number" && Number.isFinite(claims.exp) ? claims.exp * 1000 : undefined;
        const expired =
          (rawExpires !== undefined && rawExpires <= now + 30_000) ||
          (jwtExpMs !== undefined && jwtExpMs <= now + 30_000);
        if (expired) {
          const refreshed = await this.#refreshCodexOAuthIfNeeded(slot);
          if (refreshed) {
            access = refreshed;
            await this.#saveVault(kind, vault).catch(() => {});
          }
        }
        try {
          const quota = await querySubscriptionQuota(
            "codex",
            {
              auth_mode: "chatgpt",
              tokens: {
                access_token: access,
                ...(accountId ? { account_id: accountId } : {}),
              },
            },
            { fetcher: this.#fetcher, now },
          );
          return { status: "ok", quota };
        } catch (err) {
          if (err instanceof ProviderError && err.message.includes("登录已失效") && !expired) {
            const refreshed = await this.#refreshCodexOAuthIfNeeded(slot);
            if (refreshed) {
              await this.#saveVault(kind, vault).catch(() => {});
              const quota = await querySubscriptionQuota(
                "codex",
                {
                  auth_mode: "chatgpt",
                  tokens: {
                    access_token: refreshed,
                    ...(accountId ? { account_id: accountId } : {}),
                  },
                },
                { fetcher: this.#fetcher, now },
              );
              return { status: "ok", quota };
            }
          }
          throw err;
        }
      }

      if (family === "github-copilot") {
        // In Pi & OpenCode, `refresh` is the GitHub OAuth token (`ghu_`/`gho_`), while `access`
        // may be a short-lived Copilot API session token (`tid=...`). `copilot_internal/user`
        // requires the GitHub OAuth token.
        const refresh = asText(cred.refresh) || asText(cred.refresh_token);
        const access = asText(cred.access) || asText(cred.access_token) || asText(cred.token);
        const githubToken =
          refresh && !refresh.includes("tid=")
            ? refresh
            : access && !access.includes("tid=")
              ? access
              : refresh || access;
        if (!githubToken) {
          return { status: "unavailable", error: "未找到可用的 GitHub Copilot OAuth 令牌" };
        }
        const enterpriseUrl =
          asText(cred.enterpriseUrl) ||
          asText(asRecord(cred.metadata).enterpriseUrl) ||
          undefined;
        const quota = await queryGitHubCopilotSubscriptionQuota({
          githubToken,
          ...(enterpriseUrl ? { enterpriseUrl } : {}),
          fetcher: this.#fetcher,
          now,
        });
        return { status: "ok", quota };
      }

      // google-cloud-code
      const access = asText(cred.access) || asText(cred.access_token) || asText(cred.token);
      if (!access) {
        return { status: "unavailable", error: "未找到可用的 Google Cloud Code OAuth 令牌" };
      }
      const quota = await queryGoogleCloudCodeQuota({
        accessToken: access,
        fetcher: this.#fetcher,
        now,
      });
      return { status: "ok", quota };
    } catch (err) {
      return {
        status: "error",
        error: err instanceof ProviderError ? err.message : "订阅配额查询失败",
      };
    }
  }

  /**
   * Cheap local-only check (zero network I/O) returning true if the agent currently has at least
   * one live or vault-saved OAuth subscription slot.
   */
  hasAnySubscriptionSlot(kind: MultiUpstreamSubscriptionAgentKind): Promise<boolean> {
    return this.#withLock(kind, async () => {
      const { vault, activeSlot } = await this.#syncLiveState(kind);
      return activeSlot !== null || vault.slots.length > 0;
    });
  }

  /**
   * Lists all synced subscription slots (active + standby) for `kind` with zero network I/O.
   */
  listCandidateSlots(kind: MultiUpstreamSubscriptionAgentKind): Promise<
    Array<{
      id: string;
      label: string;
      active: boolean;
      upstreamProvider: string;
      sameUpstream: boolean;
    }>
  > {
    return this.#withLock(kind, async () => {
      const { vault, activeSlot, configuredUpstream } = await this.#syncLiveState(kind);
      return vault.slots.map((slot) => ({
        id: slot.accountId,
        label: slot.label,
        active: slot.accountId === activeSlot?.accountId,
        upstreamProvider: slot.upstreamProvider,
        sameUpstream: Boolean(configuredUpstream && slot.upstreamProvider === configuredUpstream),
      }));
    });
  }

  /**
   * Queries subscription quota for `pi`, `opencode`, `hermes`, or `openclaw`, applying lazy standby
   * probing unless `options.includeStandby === true` or the active subscription has a warning/unavailable state.
   */
  queryAgentSubscription(
    kind: MultiUpstreamSubscriptionAgentKind,
    options?: { includeStandby?: boolean },
  ): Promise<MultiAgentSubscriptionQueryResult> {
    return this.#withLock(kind, async () => {
      const { vault, activeSlot, configuredUpstream, nonSubscriptionReason } =
        await this.#syncLiveState(kind);
      const standbySlots = vault.slots.filter((s) => s.accountId !== activeSlot?.accountId);

      let activeStatus: "ok" | "unavailable" | "error" = "unavailable";
      let activeQuota: SubscriptionQuota | undefined;
      let activeError: string | undefined = nonSubscriptionReason;

      if (activeSlot) {
        const res = await this.#querySlotQuota(kind, vault, activeSlot);
        activeStatus = res.status;
        activeQuota = res.quota;
        activeError = res.error;
      }

      const activeHealthy =
        activeStatus === "ok" && activeQuota !== undefined && !isQuotaWarningOrExhausted(activeQuota);
      const shouldProbeStandby =
        standbySlots.length > 0 && (options?.includeStandby === true || !activeHealthy);

      let standbyAccounts: MultiAgentStandbyQuotaResult[] | undefined;
      if (standbySlots.length > 0) {
        if (shouldProbeStandby) {
          standbyAccounts = await Promise.all(
            standbySlots.map(async (slot): Promise<MultiAgentStandbyQuotaResult> => {
              const res = await this.#querySlotQuota(kind, vault, slot);
              return {
                accountId: slot.accountId,
                label: slot.label,
                upstreamProvider: slot.upstreamProvider,
                sameUpstream: Boolean(
                  configuredUpstream && slot.upstreamProvider === configuredUpstream,
                ),
                status: res.status,
                ...(res.quota ? { quota: res.quota } : {}),
                ...(res.error ? { error: res.error } : {}),
              };
            }),
          );
        } else {
          standbyAccounts = standbySlots.map((slot) => ({
            accountId: slot.accountId,
            label: slot.label,
            upstreamProvider: slot.upstreamProvider,
            sameUpstream: Boolean(
              configuredUpstream && slot.upstreamProvider === configuredUpstream,
            ),
            status: "not_probed" as const,
          }));
        }
      }

      const upstream = activeSlot?.upstreamProvider ?? configuredUpstream ?? undefined;
      const providerName = activeSlot
        ? `${upstreamDisplayName(activeSlot.upstreamProvider)} · ${activeSlot.label}`
        : upstream
          ? upstreamDisplayName(upstream)
          : undefined;

      return {
        agentKind: kind,
        ...(activeSlot ? { providerId: activeSlot.accountId } : upstream ? { providerId: upstream } : {}),
        ...(providerName ? { providerName } : {}),
        ...(activeSlot ? { activeAccountId: activeSlot.accountId, activeAccountLabel: activeSlot.label } : {}),
        ...(upstream ? { upstreamProvider: upstream } : {}),
        status: activeStatus,
        ...(activeQuota ? { quota: activeQuota } : {}),
        ...(activeError ? { error: activeError } : {}),
        standbyAccountCount: standbySlots.length,
        ...(standbyAccounts ? { standbyAccounts } : {}),
      };
    });
  }

  #findTargetSlot(
    vault: AgentSubscriptionVaultFile,
    targetId: string,
    activeAccountId?: string,
  ): StoredSubscriptionSlot {
    const query = targetId.trim();
    if (!query) throw new ProviderError("缺少目标订阅账号标识");
    const exact = vault.slots.find((s) => s.accountId === query || s.nativeRefId === query);
    if (exact) return exact;

    const lower = query.toLowerCase();
    const byEmailOrLabel = vault.slots.filter(
      (s) => s.email?.toLowerCase() === lower || s.label.toLowerCase() === lower,
    );
    if (byEmailOrLabel.length === 1) return byEmailOrLabel[0]!;

    // Allow passing bare upstream name (e.g. "anthropic" or "github-copilot") when unambiguous
    const byUpstream = vault.slots.filter((s) => s.upstreamProvider.toLowerCase() === lower);
    if (byUpstream.length === 1) return byUpstream[0]!;
    const nonActiveUpstream = byUpstream.filter((s) => s.accountId !== activeAccountId);
    if (nonActiveUpstream.length === 1) return nonActiveUpstream[0]!;

    throw new ProviderError(`未找到匹配的订阅账号或订阅源: ${query}`);
  }

  /**
   * Atomically switches the active OAuth subscription account (or cross-upstream default subscription)
   * for `pi`, `opencode`, `hermes`, or `openclaw`, preserving all sibling provider credentials and configs.
   */
  switchAccount(
    kind: MultiUpstreamSubscriptionAgentKind,
    targetId: string,
    options?: { defaultModel?: string },
  ): Promise<MultiAgentSubscriptionSwitchResult> {
    return this.#withLock(kind, async () => {
      const { vault, activeSlot, configuredUpstream } = await this.#syncLiveState(kind);
      const target = this.#findTargetSlot(vault, targetId, activeSlot?.accountId);
      const requestedModel = asText(options?.defaultModel) || undefined;
      const previousAccountId = activeSlot?.accountId ?? null;
      const previousUpstreamProvider = activeSlot?.upstreamProvider ?? configuredUpstream;
      let chosenModel: string | undefined;

      if (kind === "pi") {
        const piDir = this.#resolvePiDir();
        const authPath = join(piDir, "auth.json");
        const settingsPath = join(piDir, "settings.json");
        const authObj = (await readJsonObjectIfExists(authPath)) ?? {};
        const settingsObj = (await readJsonObjectIfExists(settingsPath)) ?? {};

        // Update ONLY the target upstream node in auth.json; leave all sibling providers untouched.
        const nextAuth: JsonObject = {
          ...authObj,
          [target.upstreamProvider]: structuredClone(target.credential),
        };
        await atomicWritePrivate(authPath, JSON.stringify(nextAuth, null, 2) + "\n");

        const prevDefaultProvider = asText(settingsObj.defaultProvider);
        const prevDefaultModel = asText(settingsObj.defaultModel);
        if (prevDefaultProvider && prevDefaultModel) {
          vault.providerPreferredModels ??= {};
          vault.providerPreferredModels[prevDefaultProvider] = prevDefaultModel;
        }

        const nextSettings: JsonObject = {
          ...settingsObj,
          defaultProvider: target.upstreamProvider,
        };
        if (requestedModel) {
          nextSettings.defaultModel = requestedModel;
          chosenModel = requestedModel;
        } else if (prevDefaultProvider !== target.upstreamProvider) {
          const remembered =
            target.preferredModel || vault.providerPreferredModels?.[target.upstreamProvider];
          if (remembered) {
            nextSettings.defaultModel = remembered;
            chosenModel = remembered;
          } else {
            delete nextSettings.defaultModel;
          }
        } else if (prevDefaultModel) {
          chosenModel = prevDefaultModel;
        }
        await atomicWritePrivate(settingsPath, JSON.stringify(nextSettings, null, 2) + "\n");
      } else if (kind === "opencode") {
        const dataDir = this.#resolveOpenCodeDataDir();
        const configDir = this.#resolveOpenCodeConfigDir();
        const dbPath = join(dataDir, "opencode.db");
        const legacyAuthPath = join(dataDir, "auth.json");
        const configPath = join(configDir, "opencode.json");

        let updatedSqlite = false;
        const db = await openSqliteDatabase(dbPath, false);
        if (db) {
          try {
            const cols = db.prepare("PRAGMA table_info(credential)").all();
            if (cols.length > 0) {
              const colNames = new Set(cols.map((c) => String(c.name ?? "")));
              const providerCol = colNames.has("integration_id")
                ? "integration_id"
                : colNames.has("connector_id")
                  ? "connector_id"
                  : null;
              if (providerCol) {
                const nowMs = this.#now();
                const serializedValue = JSON.stringify(target.credential);
                db.exec("BEGIN IMMEDIATE");
                try {
                  db.prepare(`UPDATE credential SET active = 0 WHERE ${providerCol} = ?`).run(
                    target.upstreamProvider,
                  );
                  const existingRow = target.nativeRefId
                    ? db.prepare("SELECT id FROM credential WHERE id = ?").get(target.nativeRefId)
                    : undefined;
                  if (existingRow) {
                    db.prepare(
                      "UPDATE credential SET active = 1, value = ?, time_updated = ? WHERE id = ?",
                    ).run(serializedValue, nowMs, target.nativeRefId);
                  } else {
                    const newId = target.nativeRefId || `cred_${randomUUID().replace(/-/gu, "")}`;
                    target.nativeRefId = newId;
                    const methodId =
                      asText(target.credential.methodID) ||
                      (target.upstreamProvider === "openai"
                        ? "chatgpt-browser"
                        : target.upstreamProvider === "github-copilot"
                          ? "device"
                          : "oauth");
                    if (colNames.has("method_id")) {
                      db.prepare(
                        `INSERT INTO credential (id, ${providerCol}, label, value, method_id, active, time_created, time_updated) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
                      ).run(
                        newId,
                        target.upstreamProvider,
                        target.label,
                        serializedValue,
                        methodId,
                        nowMs,
                        nowMs,
                      );
                    } else {
                      db.prepare(
                        `INSERT INTO credential (id, ${providerCol}, label, value, active, time_created, time_updated) VALUES (?, ?, ?, ?, 1, ?, ?)`,
                      ).run(newId, target.upstreamProvider, target.label, serializedValue, nowMs, nowMs);
                    }
                  }
                  db.exec("COMMIT");
                  updatedSqlite = true;
                } catch (txErr) {
                  try {
                    db.exec("ROLLBACK");
                  } catch {
                    // ignore rollback error
                  }
                  throw txErr;
                }
              }
            }
          } finally {
            db.close();
          }
        }

        const existingLegacyAuth = await readJsonObjectIfExists(legacyAuthPath);
        if (!updatedSqlite || existingLegacyAuth !== null) {
          const base = existingLegacyAuth ?? {};
          const meta = asRecord(target.credential.metadata);
          const legacyEntry: JsonObject = {
            type: "oauth",
            refresh: asText(target.credential.refresh),
            access: asText(target.credential.access),
            ...(typeof target.credential.expires === "number"
              ? { expires: target.credential.expires }
              : {}),
            ...(asText(target.credential.accountId) || asText(meta.accountID)
              ? { accountId: asText(target.credential.accountId) || asText(meta.accountID) }
              : {}),
            ...(asText(target.credential.enterpriseUrl) || asText(meta.enterpriseUrl)
              ? { enterpriseUrl: asText(target.credential.enterpriseUrl) || asText(meta.enterpriseUrl) }
              : {}),
          };
          const nextLegacy: JsonObject = { ...base, [target.upstreamProvider]: legacyEntry };
          await atomicWritePrivate(legacyAuthPath, JSON.stringify(nextLegacy, null, 2) + "\n");
        }

        const existingConfig = await readJsonObjectIfExists(configPath);
        if (existingConfig !== null || requestedModel) {
          const cfg = { ...(existingConfig ?? {}) };
          const curModel = asText(cfg.model);
          const slashIdx = curModel.indexOf("/");
          const curProv = slashIdx > 0 ? curModel.slice(0, slashIdx).trim() : "";
          const curModName = slashIdx > 0 ? curModel.slice(slashIdx + 1).trim() : "";
          if (curProv && curModName) {
            vault.providerPreferredModels ??= {};
            vault.providerPreferredModels[curProv] = curModName;
          }
          if (requestedModel) {
            const fullModel = requestedModel.includes("/")
              ? requestedModel
              : `${target.upstreamProvider}/${requestedModel}`;
            cfg.model = fullModel;
            chosenModel = fullModel;
            await atomicWritePrivate(configPath, JSON.stringify(cfg, null, 2) + "\n");
          } else if (curProv && curProv !== target.upstreamProvider) {
            const remembered =
              target.preferredModel || vault.providerPreferredModels?.[target.upstreamProvider];
            if (remembered) {
              cfg.model = `${target.upstreamProvider}/${remembered}`;
              chosenModel = String(cfg.model);
            } else {
              delete cfg.model;
            }
            await atomicWritePrivate(configPath, JSON.stringify(cfg, null, 2) + "\n");
          } else if (curModel) {
            chosenModel = curModel;
          }
        }
      } else if (kind === "hermes") {
        const hermesDir = this.#resolveHermesDir();
        const authPath = join(hermesDir, "auth.json");
        const configPath = join(hermesDir, "config.yaml");
        const authObj = (await readJsonObjectIfExists(authPath)) ?? {
          version: 1,
          providers: {},
          credential_pool: {},
        };

        const poolMap = isRecord(authObj.credential_pool) ? { ...authObj.credential_pool } : {};
        const rawList = Array.isArray(poolMap[target.upstreamProvider])
          ? (poolMap[target.upstreamProvider] as unknown[]).filter(isRecord).map((x) => ({ ...x }))
          : [];

        const targetRef = target.nativeRefId || target.accountId.split(":")[1] || sha256Short(target.accountId, 6);
        let matchedIdx = rawList.findIndex((item) => asText(item.id) === targetRef);
        if (matchedIdx === -1) {
          const entryToInsert: JsonObject = {
            ...structuredClone(target.credential),
            id: targetRef,
            label: target.label,
            auth_type: asText(target.credential.auth_type) || "oauth",
            priority: 0,
            source: asText(target.credential.source) || "manual",
          };
          rawList.unshift(entryToInsert);
          matchedIdx = 0;
        }
        const chosenEntry = rawList[matchedIdx]!;
        if (chosenEntry.last_status === "exhausted") {
          chosenEntry.last_status = "ok";
        }
        const reordered = [chosenEntry, ...rawList.filter((_, idx) => idx !== matchedIdx)];
        reordered.forEach((entry, idx) => {
          entry.priority = idx;
        });
        poolMap[target.upstreamProvider] = reordered;

        const nextAuth: JsonObject = {
          ...authObj,
          active_provider: target.upstreamProvider,
          credential_pool: poolMap,
          updated_at: new Date(this.#now()).toISOString(),
        };
        await atomicWritePrivate(authPath, JSON.stringify(nextAuth, null, 2) + "\n");

        const existingYaml = await readTextIfExists(configPath);
        if (existingYaml !== null || requestedModel) {
          const doc = parseDocument(existingYaml ?? "");
          doc.setIn(["model", "provider"], target.upstreamProvider);
          if (requestedModel) {
            doc.setIn(["model", "default"], requestedModel);
            chosenModel = requestedModel;
          }
          await atomicWritePrivate(configPath, doc.toString());
        }
      } else {
        // openclaw
        const ocDir = this.#resolveOpenClawDir();
        const primaryProfilesPath = join(ocDir, "agents", "main", "agent", "auth-profiles.json");
        const fallbackProfilesPath = join(ocDir, "auth-profiles.json");
        const hasPrimary = await stat(primaryProfilesPath).then((s) => s.isFile(), () => false);
        const profilesPath = hasPrimary ? primaryProfilesPath : fallbackProfilesPath;
        const doc = (await readJsonObjectIfExists(profilesPath)) ?? { version: 1, profiles: {}, order: {} };
        const profiles = isRecord(doc.profiles) ? { ...doc.profiles } : {};
        const profileKey = target.nativeRefId || target.accountId;
        profiles[profileKey] = {
          ...structuredClone(target.credential),
          provider: target.upstreamProvider,
        };
        const order = isRecord(doc.order) ? { ...doc.order } : {};
        const prevOrder = Array.isArray(order[target.upstreamProvider])
          ? (order[target.upstreamProvider] as unknown[]).map((x) => String(x))
          : Object.keys(profiles).filter(
              (k) => asText(asRecord(profiles[k]).provider) === target.upstreamProvider,
            );
        order[target.upstreamProvider] = [profileKey, ...prevOrder.filter((k) => k !== profileKey)];
        const lastGood = isRecord(doc.lastGood) ? { ...doc.lastGood, [target.upstreamProvider]: profileKey } : { [target.upstreamProvider]: profileKey };

        await atomicWritePrivate(
          profilesPath,
          JSON.stringify({ ...doc, profiles, order, lastGood }, null, 2) + "\n",
        );

        const ocConfigPath = join(ocDir, "openclaw.json");
        const ocConfig = await readJsonObjectIfExists(ocConfigPath);
        if (ocConfig !== null || requestedModel) {
          const cfg = structuredClone(ocConfig ?? {});
          const agents = isRecord(cfg.agents) ? cfg.agents : (cfg.agents = {});
          const defaults = isRecord(agents.defaults) ? agents.defaults : (agents.defaults = {});
          const modelNode = isRecord(defaults.model) ? defaults.model : (defaults.model = {});
          const curPrimary = asText(modelNode.primary);
          const curProv = curPrimary.includes("/") ? curPrimary.split("/")[0]! : "";
          if (requestedModel) {
            const fullModel = requestedModel.includes("/")
              ? requestedModel
              : `${target.upstreamProvider}/${requestedModel}`;
            modelNode.primary = fullModel;
            chosenModel = fullModel;
            await atomicWritePrivate(ocConfigPath, JSON.stringify(cfg, null, 2) + "\n");
          } else if (curProv && curProv !== target.upstreamProvider) {
            const remembered =
              target.preferredModel || vault.providerPreferredModels?.[target.upstreamProvider];
            if (remembered) {
              modelNode.primary = `${target.upstreamProvider}/${remembered}`;
              chosenModel = String(modelNode.primary);
              await atomicWritePrivate(ocConfigPath, JSON.stringify(cfg, null, 2) + "\n");
            }
          }
        }
      }

      vault.activeAccountId = target.accountId;
      if (chosenModel) {
        const bareModel = chosenModel.startsWith(`${target.upstreamProvider}/`)
          ? chosenModel.slice(target.upstreamProvider.length + 1)
          : chosenModel;
        target.preferredModel = bareModel;
        vault.providerPreferredModels ??= {};
        vault.providerPreferredModels[target.upstreamProvider] = bareModel;
      }
      await this.#saveVault(kind, vault);

      const changed =
        previousAccountId !== target.accountId || previousUpstreamProvider !== target.upstreamProvider;
      return {
        agentKind: kind,
        previousAccountId,
        previousUpstreamProvider,
        accountId: target.accountId,
        accountLabel: target.label,
        upstreamProvider: target.upstreamProvider,
        ...(chosenModel ? { defaultModel: chosenModel } : {}),
        changed,
      };
    });
  }
}
