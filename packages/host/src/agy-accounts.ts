// Multi-account vault & credential switching for Antigravity CLI (AGY), modeled on
// Orca's AntigravityAccountService and Orbis's isolated agyProfile storage (ADR-0099).
// Google Personal (`oauth-personal`) tokens stay in private 0600 files (zero macOS
// Keychain prompts) and reconcile live CLI refreshes before every account switch.
// API keys remain strictly in the host OS CredentialStore (never written to JSON).
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ProviderSummary } from "./provider-manager.js";
import { agyAuthIssue, agyProfile, agyUsesGoogle, DEFAULT_AGY_AUTH, parseAgyAuthConfig, type AgyAuthConfig, type AgyAuthMethod } from "./agy-auth.js";
import { writeAgySettings } from "./agy-client.js";
import { ProviderError } from "./provider-error.js";
import { proxyFetch, responseJson } from "./provider-network.js";

const TOKEN_FILE = "antigravity-oauth-token";
const MAX_CREDENTIAL_BYTES = 64 * 1024;
const USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";

type Obj = Record<string, unknown>;
const object = (value: unknown): Obj => value && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";

export type AgyGoogleIdentity = {
  subject: string;
  email: string | null;
};

export type AgyParsedToken = {
  contents: string;
  authMethod: string;
  accessToken: string;
  refreshToken: string | null;
  identity: AgyGoogleIdentity | null;
};

export type AgyStoredAccount = {
  id: string;
  authMethod: AgyAuthMethod;
  label: string;
  email?: string;
  subject?: string;
  gcpProject?: string;
  gcpLocation?: string;
  hasVaultKey?: boolean;
  createdAt: number;
  updatedAt: number;
};

export type AgyAccountSummary = AgyStoredAccount & {
  active: boolean;
  official: boolean;
};

export type AgyAccountQuotaTarget = {
  account: AgyAccountSummary;
  auth: AgyAuthConfig;
  instanceId: string;
  /** Explicit read-only token file path for standby personal OAuth accounts; null uses profile default. */
  tokenFilePath: string | null;
  /** Only active enterprise accounts may fall back to the shared OS keyring. */
  allowKeyringFallback: boolean;
};

type Store = {
  version: 1;
  activeAccountId: string | null;
  accounts: AgyStoredAccount[];
};

export function parseAgyGoogleClaims(claims: unknown): AgyGoogleIdentity | null {
  const rec = object(claims);
  const sub = text(rec.sub);
  if (!sub) return null;
  const email = rec.email_verified === true && text(rec.email) ? text(rec.email) : null;
  return { subject: sub, email };
}

function decodeJwtIdentity(idToken: unknown): AgyGoogleIdentity | null {
  if (typeof idToken !== "string") return null;
  const parts = idToken.split(".");
  if (parts.length !== 3 || !/^[\w-]+$/.test(parts[1] ?? "")) return null;
  try {
    const claims = object(JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")));
    if (!["accounts.google.com", "https://accounts.google.com"].includes(String(claims.iss))) return null;
    return parseAgyGoogleClaims(claims);
  } catch {
    return null;
  }
}

export function parseAgyTokenCredential(contents: string): AgyParsedToken | null {
  if (!contents || Buffer.byteLength(contents, "utf8") > MAX_CREDENTIAL_BYTES) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(contents); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const root = parsed as Obj;
  const legacy = !Object.hasOwn(root, "token") && !Object.hasOwn(root, "auth_method");
  const token = object(legacy ? root : root.token);
  const accessToken = text(token.access_token);
  if (!accessToken) return null;
  const authMethod = typeof root.auth_method === "string" ? root.auth_method : "";
  const refreshToken = text(token.refresh_token) || null;
  return {
    contents,
    authMethod,
    accessToken,
    refreshToken,
    identity: decodeJwtIdentity(root.id_token ?? token.id_token),
  };
}

export async function fetchAgyGoogleIdentity(accessToken: string, request: typeof fetch = (i, init) => proxyFetch(i, init)): Promise<AgyGoogleIdentity | null> {
  try {
    const response = await request(USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) { await response.body?.cancel(); return null; }
    const claims = await responseJson(response, 16 * 1024);
    return parseAgyGoogleClaims(claims);
  } catch {
    return null;
  }
}

export function agyMethodDefaultLabel(method: AgyAuthMethod, gcpProject?: string): string {
  if (method === "oauth-personal") return "Google 账号";
  if (method === "oauth-business") return gcpProject ? `Enterprise · ${gcpProject}` : "Gemini Enterprise";
  if (method === "gemini-api-key") return "Gemini API Key";
  return gcpProject ? `Vertex AI · ${gcpProject}` : "Agent Platform";
}

export function agyInstanceIdForAccount(account: Pick<AgyStoredAccount, "id" | "authMethod">): string {
  // Personal Google accounts share the primary profile dir (swapping their token file cleanly so
  // session history in `brain/` remains intact across switches, mirroring Orca). Enterprise uses
  // per-account profile isolation so multiple enterprise logins never overwrite each other.
  if (account.authMethod === "oauth-business" && account.id !== "default") {
    return `orbis:agy:enterprise:${account.id}`;
  }
  return "orbis:agy:default";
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

async function readTextIfExists(path: string): Promise<string | null> {
  try { return await readFile(path, "utf8"); }
  catch (error) { if (object(error).code === "ENOENT") return null; throw error; }
}

export class AgyAccountManager {
  readonly #file: string;
  readonly #accountsDir: string;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly stateDir: string,
    readonly now = Date.now,
    readonly lookupIdentity: (accessToken: string) => Promise<AgyGoogleIdentity | null> = fetchAgyGoogleIdentity,
  ) {
    this.#file = join(stateDir, "agy-accounts.json");
    this.#accountsDir = join(stateDir, "providers", "antigravity", "accounts");
  }

  #run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => {});
    return next;
  }

  async #load(): Promise<Store> {
    const raw = await readTextIfExists(this.#file);
    if (raw === null) return { version: 1, activeAccountId: null, accounts: [] };
    const data = object(JSON.parse(raw));
    if (data.version !== 1 || !Array.isArray(data.accounts)) throw new ProviderError("Antigravity 账号目录格式无效");
    return {
      version: 1,
      activeAccountId: typeof data.activeAccountId === "string" ? data.activeAccountId : null,
      accounts: data.accounts as AgyStoredAccount[],
    };
  }

  async #save(store: Store): Promise<void> {
    await atomicWritePrivate(this.#file, JSON.stringify(store, null, 2) + "\n");
  }

  #savedTokenPath(accountId: string): string {
    return join(this.#accountsDir, accountId, TOKEN_FILE);
  }

  #livePersonalTokenPath(): string {
    const profile = agyProfile(this.stateDir, "oauth-personal", "orbis:agy:default");
    return join(profile.geminiDir, profile.appDataDir, TOKEN_FILE);
  }

  async #reconcileLivePersonalToken(store: Store): Promise<void> {
    const active = store.accounts.find(a => a.id === store.activeAccountId);
    if (!active || active.authMethod !== "oauth-personal") return;
    const raw = await readTextIfExists(this.#livePersonalTokenPath());
    if (!raw) return;
    const parsed = parseAgyTokenCredential(raw);
    if (!parsed) return;
    if (active.subject && parsed.identity?.subject && parsed.identity.subject !== active.subject) return;
    await atomicWritePrivate(this.#savedTokenPath(active.id), parsed.contents);
    if (!active.email && parsed.identity?.email) {
      active.email = parsed.identity.email;
      if (active.label === "Google 账号") active.label = parsed.identity.email;
    }
    if (!active.subject && parsed.identity?.subject) active.subject = parsed.identity.subject;
  }

  /** Adopt an existing single-slot AGY login transparently on first load. */
  adoptLegacy(legacyAuth: AgyAuthConfig | undefined, legacyVerified: boolean): Promise<AgyAccountSummary[]> {
    return this.#run(async () => {
      const store = await this.#load();
      if (store.accounts.length > 0) return this.#summarize(store);
      const liveRaw = await readTextIfExists(this.#livePersonalTokenPath());
      const liveParsed = liveRaw ? parseAgyTokenCredential(liveRaw) : null;
      const timestamp = this.now();
      if (liveParsed && (!legacyAuth || legacyAuth.authMethod === "oauth-personal")) {
        const identity = liveParsed.identity ?? (await this.lookupIdentity(liveParsed.accessToken).catch(() => null));
        const account: AgyStoredAccount = {
          id: "default",
          authMethod: "oauth-personal",
          label: identity?.email || "Google 账号",
          ...(identity?.email ? { email: identity.email } : {}),
          ...(identity?.subject ? { subject: identity.subject } : {}),
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        await atomicWritePrivate(this.#savedTokenPath(account.id), liveParsed.contents);
        store.accounts.push(account);
        store.activeAccountId = account.id;
        await this.#save(store);
        return this.#summarize(store);
      }
      if (legacyVerified && legacyAuth) {
        const account: AgyStoredAccount = {
          id: "default",
          authMethod: legacyAuth.authMethod,
          label: agyMethodDefaultLabel(legacyAuth.authMethod, legacyAuth.gcpProject),
          ...(legacyAuth.gcpProject ? { gcpProject: legacyAuth.gcpProject } : {}),
          ...(legacyAuth.gcpLocation ? { gcpLocation: legacyAuth.gcpLocation } : {}),
          ...(legacyAuth.apiKey ? { hasVaultKey: true } : {}),
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        store.accounts.push(account);
        store.activeAccountId = account.id;
        await this.#save(store);
      }
      return this.#summarize(store);
    });
  }

  #summarize(store: Store): AgyAccountSummary[] {
    return store.accounts.map(a => ({
      ...a,
      active: a.id === store.activeAccountId,
      official: agyUsesGoogle(a.authMethod),
    }));
  }

  list(): Promise<AgyAccountSummary[]> {
    return this.#run(async () => this.#summarize(await this.#load()));
  }

  active(): Promise<AgyAccountSummary | null> {
    return this.#run(async () => {
      const store = await this.#load();
      const found = store.accounts.find(a => a.id === store.activeAccountId);
      return found ? { ...found, active: true, official: agyUsesGoogle(found.authMethod) } : null;
    });
  }

  /** Save a completed Google Personal login from an isolated staging directory (or default profile). */
  savePersonalFromProfile(profileGeminiDir: string, appDataDir = "antigravity-acp", options: { targetId?: string; activate?: boolean; label?: string } = {}): Promise<{ account: AgyAccountSummary; accounts: AgyAccountSummary[] }> {
    return this.#run(async () => {
      const raw = await readTextIfExists(join(profileGeminiDir, appDataDir, TOKEN_FILE));
      const parsed = raw ? parseAgyTokenCredential(raw) : null;
      if (!parsed) throw new ProviderError("未读取到有效的 Antigravity Google 登录凭据");
      const identity = parsed.identity ?? (await this.lookupIdentity(parsed.accessToken));
      const store = await this.#load();
      await this.#reconcileLivePersonalToken(store);

      const sameBySubject = identity?.subject ? store.accounts.find(a => a.authMethod === "oauth-personal" && a.subject === identity.subject) : undefined;
      const sameByEmail = !sameBySubject && identity?.email ? store.accounts.find(a => a.authMethod === "oauth-personal" && a.email?.toLowerCase() === identity.email?.toLowerCase()) : undefined;
      const target = options.targetId ? store.accounts.find(a => a.id === options.targetId) : undefined;
      if (options.targetId && !target) throw new ProviderError("待重新登录的账号不存在");
      if (target && sameBySubject && sameBySubject.id !== target.id) {
        throw new ProviderError("登录的 Google 账号与所选账号不一致，请直接添加新账号");
      }

      const existing = target ?? sameBySubject ?? sameByEmail;
      const id = existing?.id ?? (store.accounts.length === 0 ? "default" : randomUUID());
      const timestamp = this.now();
      const email = identity?.email ?? existing?.email;
      const subject = identity?.subject ?? existing?.subject;
      const defaultLabel = email || `Google 账号 ${store.accounts.filter(a => a.authMethod === "oauth-personal").length + 1}`;
      const label = text(options.label) || (existing?.label && existing.label !== "Google 账号" ? existing.label : defaultLabel);
      const record: AgyStoredAccount = {
        id,
        authMethod: "oauth-personal",
        label,
        ...(email ? { email } : {}),
        ...(subject ? { subject } : {}),
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };

      await atomicWritePrivate(this.#savedTokenPath(id), parsed.contents);
      if (existing) Object.assign(existing, record);
      else store.accounts.push(record);

      const shouldActivate = options.activate === true || store.activeAccountId === null || store.activeAccountId === id;
      if (shouldActivate) {
        await atomicWritePrivate(this.#livePersonalTokenPath(), parsed.contents);
        const activeProfile = agyProfile(this.stateDir, "oauth-personal", "orbis:agy:default");
        await writeAgySettings(activeProfile, { ...DEFAULT_AGY_AUTH, authMethod: "oauth-personal" });
        store.activeAccountId = id;
      }
      await this.#save(store);
      const accounts = this.#summarize(store);
      return { account: accounts.find(a => a.id === id)!, accounts };
    });
  }

  /** Save or update a non-personal AGY account (Enterprise / API Key / Agent Platform). */
  saveAccount(input: {
    id?: string;
    authMethod: AgyAuthMethod;
    label?: string;
    gcpProject?: string;
    gcpLocation?: string;
    hasVaultKey?: boolean;
    activate?: boolean;
  }): Promise<{ account: AgyAccountSummary; accounts: AgyAccountSummary[] }> {
    return this.#run(async () => {
      const store = await this.#load();
      await this.#reconcileLivePersonalToken(store);
      const existing = input.id ? store.accounts.find(a => a.id === input.id) : undefined;
      const id = existing?.id ?? (input.id && /^[a-zA-Z0-9_-]{1,128}$/.test(input.id) ? input.id : (store.accounts.length === 0 ? "default" : randomUUID()));
      const gcpProject = text(input.gcpProject);
      const gcpLocation = text(input.gcpLocation);
      const testConfig = parseAgyAuthConfig({
        authMethod: input.authMethod,
        apiKey: input.hasVaultKey ? "placeholder_valid_key_1234" : "",
        gcpProject,
        gcpLocation,
      });
      if (!testConfig || agyAuthIssue(testConfig)) throw new ProviderError("Antigravity 账号配置不完整");
      const timestamp = this.now();
      const label = text(input.label) || existing?.label || agyMethodDefaultLabel(input.authMethod, gcpProject);
      const record: AgyStoredAccount = {
        id,
        authMethod: input.authMethod,
        label,
        ...(gcpProject ? { gcpProject } : {}),
        ...(gcpLocation ? { gcpLocation } : {}),
        ...(input.hasVaultKey ? { hasVaultKey: true } : {}),
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
      if (existing) Object.assign(existing, record);
      else store.accounts.push(record);
      if (input.activate === true || store.activeAccountId === null) store.activeAccountId = id;
      await this.#save(store);
      const accounts = this.#summarize(store);
      return { account: accounts.find(a => a.id === id)!, accounts };
    });
  }

  /** Switch active AGY account, reconciling any refreshed live token first. */
  select(id: string): Promise<{ account: AgyAccountSummary; accounts: AgyAccountSummary[]; changed: boolean }> {
    return this.#run(async () => {
      const store = await this.#load();
      const target = store.accounts.find(a => a.id === id);
      if (!target) throw new ProviderError("Antigravity 账号不存在，请刷新列表");
      const changed = store.activeAccountId !== id;
      await this.#reconcileLivePersonalToken(store);
      if (target.authMethod === "oauth-personal") {
        const savedToken = await readTextIfExists(this.#savedTokenPath(target.id));
        if (!savedToken || !parseAgyTokenCredential(savedToken)) {
          throw new ProviderError("此 Google 账号凭据已缺失，请重新登录");
        }
        await atomicWritePrivate(this.#livePersonalTokenPath(), savedToken);
        const activeProfile = agyProfile(this.stateDir, "oauth-personal", "orbis:agy:default");
        await writeAgySettings(activeProfile, { ...DEFAULT_AGY_AUTH, authMethod: "oauth-personal" });
      }
      store.activeAccountId = id;
      await this.#save(store);
      const accounts = this.#summarize(store);
      return { account: accounts.find(a => a.id === id)!, accounts, changed };
    });
  }

  rename(id: string, label: string): Promise<AgyAccountSummary[]> {
    const trimmed = label.trim();
    if (!trimmed || trimmed.length > 80) throw new ProviderError("账号名称需为 1–80 个字符");
    return this.#run(async () => {
      const store = await this.#load();
      const target = store.accounts.find(a => a.id === id);
      if (!target) throw new ProviderError("Antigravity 账号不存在");
      target.label = trimmed;
      target.updatedAt = this.now();
      await this.#save(store);
      return this.#summarize(store);
    });
  }

  remove(id: string): Promise<{ accounts: AgyAccountSummary[]; removed: AgyStoredAccount; activeChanged: boolean; nextActive: AgyAccountSummary | null }> {
    return this.#run(async () => {
      const store = await this.#load();
      const target = store.accounts.find(a => a.id === id);
      if (!target) throw new ProviderError("Antigravity 账号不存在");
      const wasActive = store.activeAccountId === id;
      if (wasActive && store.accounts.length > 1) {
        throw new ProviderError("请先切换到其他账号，再移除当前使用中的账号");
      }
      store.accounts = store.accounts.filter(a => a.id !== id);
      await rm(join(this.#accountsDir, id), { recursive: true, force: true }).catch(() => {});
      if (target.authMethod === "oauth-business" && target.id !== "default") {
        const entProfile = agyProfile(this.stateDir, "oauth-business", agyInstanceIdForAccount(target));
        await rm(entProfile.directory, { recursive: true, force: true }).catch(() => {});
      }
      if (wasActive) {
        store.activeAccountId = null;
        if (target.authMethod === "oauth-personal") {
          await rm(this.#livePersonalTokenPath(), { force: true }).catch(() => {});
        }
      }
      await this.#save(store);
      const accounts = this.#summarize(store);
      return {
        accounts,
        removed: target,
        activeChanged: wasActive,
        nextActive: accounts.find(a => a.active) ?? null,
      };
    });
  }

  async hasSavedPersonalToken(accountId: string): Promise<boolean> {
    const p = this.#savedTokenPath(accountId);
    const exists = await stat(p).then(s => s.isFile(), () => false);
    if (!exists) return false;
    const raw = await readTextIfExists(p);
    return raw !== null && parseAgyTokenCredential(raw) !== null;
  }

  /**
   * Lists all stored AGY accounts alongside read-only quota query targets so standby personal/enterprise
   * Google accounts can be queried without mutating `#livePersonalTokenPath()`.
   */
  listQuotaTargets(legacyAuth?: AgyAuthConfig, legacyVerified = false): Promise<AgyAccountQuotaTarget[]> {
    return this.#run(async () => {
      let store = await this.#load();
      if (store.accounts.length === 0 && (legacyAuth || legacyVerified)) {
        const liveRaw = await readTextIfExists(this.#livePersonalTokenPath());
        const liveParsed = liveRaw ? parseAgyTokenCredential(liveRaw) : null;
        const timestamp = this.now();
        if (liveParsed && (!legacyAuth || legacyAuth.authMethod === "oauth-personal")) {
          const identity = liveParsed.identity ?? (await this.lookupIdentity(liveParsed.accessToken).catch(() => null));
          const account: AgyStoredAccount = {
            id: "default",
            authMethod: "oauth-personal",
            label: identity?.email || "Google 账号",
            ...(identity?.email ? { email: identity.email } : {}),
            ...(identity?.subject ? { subject: identity.subject } : {}),
            createdAt: timestamp,
            updatedAt: timestamp,
          };
          await atomicWritePrivate(this.#savedTokenPath(account.id), liveParsed.contents);
          store.accounts.push(account);
          store.activeAccountId = account.id;
          await this.#save(store);
        } else if (legacyVerified && legacyAuth) {
          const account: AgyStoredAccount = {
            id: "default",
            authMethod: legacyAuth.authMethod,
            label: agyMethodDefaultLabel(legacyAuth.authMethod, legacyAuth.gcpProject),
            ...(legacyAuth.gcpProject ? { gcpProject: legacyAuth.gcpProject } : {}),
            ...(legacyAuth.gcpLocation ? { gcpLocation: legacyAuth.gcpLocation } : {}),
            ...(legacyAuth.apiKey ? { hasVaultKey: true } : {}),
            createdAt: timestamp,
            updatedAt: timestamp,
          };
          store.accounts.push(account);
          store.activeAccountId = account.id;
          await this.#save(store);
        }
      } else {
        await this.#reconcileLivePersonalToken(store);
      }
      store = await this.#load();
      const summaries = this.#summarize(store);
      return summaries.map((account) => ({
        account,
        auth: {
          authMethod: account.authMethod,
          apiKey: "",
          gcpProject: account.gcpProject ?? "",
          gcpLocation: account.gcpLocation ?? "",
        },
        instanceId: agyInstanceIdForAccount(account),
        tokenFilePath:
          account.authMethod === "oauth-personal"
            ? (account.active ? null : this.#savedTokenPath(account.id))
            : null,
        allowKeyringFallback: account.active && account.authMethod === "oauth-business",
      }));
    });
  }

  async providerSummaries(envConfigured: boolean, verified: boolean): Promise<ProviderSummary[]> {
    const accounts = await this.list();
    if (envConfigured) {
      return [{
        id: "antigravity", kind: "agy", name: "Antigravity（环境变量）", enabled: true,
        mode: "exclusive", globalDefault: true, official: false, subscriptionSupported: false,
      }];
    }
    if (accounts.length === 0) {
      return [{
        id: "antigravity", kind: "agy", name: "Antigravity", enabled: verified,
        mode: "exclusive", globalDefault: true, official: true, subscriptionSupported: false,
      }];
    }
    return accounts.map(account => ({
      id: account.id,
      kind: "agy",
      name: account.label || account.email || agyMethodDefaultLabel(account.authMethod, account.gcpProject),
      enabled: account.active && verified,
      mode: "exclusive",
      globalDefault: account.active,
      official: account.official,
      subscriptionSupported: verified && agyUsesGoogle(account.authMethod),
      category: account.official ? "official" : "custom",
      notes: account.email && account.email !== account.label ? account.email : account.gcpProject || undefined,
    }));
  }
}
