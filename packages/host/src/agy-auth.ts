import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { agyKey } from "./agy-credential.js";

export const AGY_ACP_TOKEN_FILE = "antigravity-oauth-token";
export const AGY_HUB_TOKEN_FILE = "jetski-standalone-oauth-token";
export const AGY_UNIFIED_TOKEN_FILE = "antigravity-oauth-token-unified";

export const AGY_AUTH_METHODS = ["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"] as const;
export type AgyAuthMethod = typeof AGY_AUTH_METHODS[number];
export type AgyAuthConfig = { authMethod: AgyAuthMethod; apiKey: string; gcpProject: string; gcpLocation: string };
export const DEFAULT_AGY_AUTH: AgyAuthConfig = { authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" };
export const agyUsesGoogle = (method: AgyAuthMethod): boolean => method === "oauth-personal" || method === "oauth-business";

export function parseAgyAuthConfig(value: unknown): AgyAuthConfig | undefined {
  if (typeof value === "string") {
    const apiKey = agyKey(value);
    return apiKey ? { ...DEFAULT_AGY_AUTH, authMethod: "gemini-api-key", apiKey } : undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const authMethod = AGY_AUTH_METHODS.find(method => method === input.authMethod);
  if (!authMethod) return undefined;
  const projectMode = authMethod === "oauth-business" || authMethod === "agent-platform";
  const setting = (raw: unknown, length: number) => raw === undefined ? ""
    : typeof raw === "string" && raw.length <= length && !/\p{Cc}/u.test(raw) ? raw.trim() : undefined;
  const gcpProject = projectMode ? setting(input.gcpProject, 256) : "";
  const gcpLocation = projectMode ? setting(input.gcpLocation, 128) : "";
  const apiKey = agyUsesGoogle(authMethod) || input.apiKey === "" || input.apiKey === undefined ? "" : agyKey(input.apiKey);
  if (apiKey === undefined || gcpProject === undefined || gcpLocation === undefined) return undefined;
  return { authMethod, apiKey, gcpProject, gcpLocation };
}

export function agyAuthIssue(auth: AgyAuthConfig): string | undefined {
  if (auth.authMethod === "oauth-business" && (!auth.gcpProject || !auth.gcpLocation)) return "Gemini Enterprise 需要 GCP project 和 location";
  if (auth.authMethod === "gemini-api-key" && !auth.apiKey) return "请在 Host 配置 Gemini API Key";
  if (auth.authMethod === "agent-platform" && !auth.apiKey && (!auth.gcpProject || !auth.gcpLocation)) {
    return "Agent Platform 需要 API Key，或 GCP project 和 location";
  }
  return undefined;
}

/** One Host instance uses a hashed native profile. Keep the released API-Key profile intact. */
export function agyProfile(stateDir: string, authMethod: AgyAuthMethod, instanceId = "orbis:agy:default") {
  const legacy = authMethod === "gemini-api-key";
  const instance = createHash("sha256").update(instanceId).digest("hex");
  const directory = legacy ? resolve(stateDir, "agy-acp") : resolve(stateDir, "providers", "antigravity", instance);
  const home = join(directory, "home");
  const geminiDir = legacy ? join(home, ".gemini") : directory;
  const appDataDir = legacy ? "orbis-agy" : "antigravity-acp";
  return { directory, home, temp: join(directory, "tmp"), lock: join(directory, "owner.lock"),
    geminiDir, appDataDir, brain: join(geminiDir, appDataDir, "brain") };
}

export type AgyProfileLayout = ReturnType<typeof agyProfile>;

export function agyAcpTokenPath(profile: Pick<AgyProfileLayout, "geminiDir" | "appDataDir">): string {
  return join(profile.geminiDir, profile.appDataDir, AGY_ACP_TOKEN_FILE);
}

export function agyHubTokenPath(profile: Pick<AgyProfileLayout, "geminiDir">): string {
  return join(profile.geminiDir, AGY_HUB_TOKEN_FILE);
}

export function agyUnifiedTokenPath(cliDir: string): string {
  return join(cliDir, AGY_UNIFIED_TOKEN_FILE);
}

async function atomicWriteTokenFile(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  const temp = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { mode: 0o600, flag: "wx" });
    await rename(temp, targetPath);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

function parseRawExpiryMs(value: unknown): { present: boolean; expiryMs: number | null } {
  if (value === undefined || value === null || value === "") {
    return { present: false, expiryMs: null };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return { present: true, expiryMs: null };
    return {
      present: true,
      expiryMs: value < 10_000_000_000 ? Math.floor(value * 1000) : Math.floor(value),
    };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return { present: false, expiryMs: null };
    if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return {
          present: true,
          expiryMs: num < 10_000_000_000 ? Math.floor(num * 1000) : Math.floor(num),
        };
      }
    }
    const parsed = Date.parse(trimmed);
    return { present: true, expiryMs: Number.isFinite(parsed) && parsed > 0 ? parsed : null };
  }
  return { present: true, expiryMs: null };
}

function decodeJwtClaims(idToken: unknown): { subject: string | null; email: string | null } {
  if (typeof idToken !== "string") return { subject: null, email: null };
  const parts = idToken.split(".");
  if (parts.length !== 3 || !/^[\w-]+$/u.test(parts[1] ?? "")) return { subject: null, email: null };
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as unknown;
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) return { subject: null, email: null };
    const rec = claims as Record<string, unknown>;
    if (!["accounts.google.com", "https://accounts.google.com"].includes(String(rec.iss))) {
      return { subject: null, email: null };
    }
    const sub = typeof rec.sub === "string" && rec.sub.trim() ? rec.sub.trim() : null;
    if (!sub) return { subject: null, email: null };
    const email = rec.email_verified === true && typeof rec.email === "string" && rec.email.trim()
      ? rec.email.trim()
      : null;
    return { subject: sub, email };
  } catch {
    return { subject: null, email: null };
  }
}

export interface AgyOAuthTokenMetadata {
  readonly valid: boolean;
  readonly accessToken: string;
  readonly hasExpiryField: boolean;
  readonly expiryMs: number | null;
  readonly subject: string | null;
  readonly email: string | null;
}

export function parseAgyOAuthTokenMetadata(raw: string): AgyOAuthTokenMetadata {
  const invalid: AgyOAuthTokenMetadata = {
    valid: false,
    accessToken: "",
    hasExpiryField: false,
    expiryMs: null,
    subject: null,
    email: null,
  };
  if (!raw || Buffer.byteLength(raw, "utf8") > 64 * 1024) return invalid;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return invalid;
    const root = parsed as Record<string, unknown>;
    const legacy = !Object.hasOwn(root, "token") && !Object.hasOwn(root, "auth_method");
    const tokenObj = (legacy ? root : root.token) as Record<string, unknown> | undefined;
    if (!tokenObj || typeof tokenObj !== "object" || Array.isArray(tokenObj)) return invalid;
    const accessToken = typeof tokenObj.access_token === "string" ? tokenObj.access_token.trim() : "";
    if (!accessToken) return invalid;
    const expiryInfo = tokenObj.expiry !== undefined
      ? parseRawExpiryMs(tokenObj.expiry)
      : parseRawExpiryMs(tokenObj.expiry_date);
    const jwt = decodeJwtClaims(root.id_token ?? tokenObj.id_token);
    const idTokenEmail =
      typeof root.id_token_email === "string" && root.id_token_email.trim()
        ? root.id_token_email.trim()
        : null;
    return {
      valid: true,
      accessToken,
      hasExpiryField: expiryInfo.present,
      expiryMs: expiryInfo.expiryMs,
      subject: jwt.subject,
      email: jwt.email ?? idTokenEmail,
    };
  } catch {
    return invalid;
  }
}

export function tokensHaveConflictingIdentity(a: AgyOAuthTokenMetadata, b: AgyOAuthTokenMetadata): boolean {
  if (a.subject && b.subject) return a.subject !== b.subject;
  if (a.email && b.email) return a.email.toLowerCase() !== b.email.toLowerCase();
  return false;
}

/**
 * Read and bidirectionally reconcile `<geminiDir>/<appDataDir>/antigravity-oauth-token` (ACP)
 * and `<geminiDir>/jetski-standalone-oauth-token` (Hub SSH file-auth mode).
 * - If the two files belong to different Google identities (`sub`/`email`), prefers the more recently
 *   written file (`mtimeMs`) so an older account's long-lived token never clobbers a fresh login/switch.
 * - For the same account, prefers a valid future `expiryMs` (or newer `mtimeMs` when expiry is absent/tied).
 */
export async function syncAgyProfileOAuthTokens(
  profile: Pick<AgyProfileLayout, "geminiDir" | "appDataDir">,
): Promise<string | null> {
  const acpPath = agyAcpTokenPath(profile);
  const hubPath = agyHubTokenPath(profile);
  const readCandidate = async (p: string) => {
    try {
      const [raw, info] = await Promise.all([readFile(p, "utf8"), stat(p)]);
      return { raw, mtimeMs: info.mtimeMs, meta: parseAgyOAuthTokenMetadata(raw) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  const [acp, hub] = await Promise.all([readCandidate(acpPath), readCandidate(hubPath)]);
  const candidates = [acp, hub].filter((item): item is NonNullable<typeof acp> => Boolean(item?.meta.valid));
  if (candidates.length === 0) return null;

  let chosen: string;
  if (candidates.length === 2) {
    const [c0, c1] = candidates as [NonNullable<typeof acp>, NonNullable<typeof acp>];
    if (tokensHaveConflictingIdentity(c0.meta, c1.meta)) {
      chosen = c0.mtimeMs >= c1.mtimeMs ? c0.raw : c1.raw;
    } else if (c0.meta.expiryMs !== null && c1.meta.expiryMs !== null && c0.meta.expiryMs !== c1.meta.expiryMs) {
      chosen = c0.meta.expiryMs > c1.meta.expiryMs ? c0.raw : c1.raw;
    } else {
      const now = Date.now();
      if (c0.meta.expiryMs !== null && c0.meta.expiryMs <= now && c1.meta.expiryMs === null && !c1.meta.hasExpiryField) {
        chosen = c1.raw;
      } else if (c1.meta.expiryMs !== null && c1.meta.expiryMs <= now && c0.meta.expiryMs === null && !c0.meta.hasExpiryField) {
        chosen = c0.raw;
      } else {
        chosen = c0.mtimeMs >= c1.mtimeMs ? c0.raw : c1.raw;
      }
    }
  } else {
    chosen = candidates[0]!.raw;
  }

  const writes: Promise<void>[] = [];
  if (!acp || !acp.meta.valid || acp.raw !== chosen) writes.push(atomicWriteTokenFile(acpPath, chosen));
  if (!hub || !hub.meta.valid || hub.raw !== chosen) writes.push(atomicWriteTokenFile(hubPath, chosen));
  if (writes.length > 0) await Promise.all(writes);
  return chosen;
}

export async function writeAgyProfileOAuthTokens(
  profile: Pick<AgyProfileLayout, "geminiDir" | "appDataDir">,
  contents: string,
): Promise<void> {
  await Promise.all([
    atomicWriteTokenFile(agyAcpTokenPath(profile), contents),
    atomicWriteTokenFile(agyHubTokenPath(profile), contents),
  ]);
}

export async function removeAgyProfileOAuthTokens(
  profile: Pick<AgyProfileLayout, "geminiDir" | "appDataDir">,
): Promise<void> {
  await Promise.all([
    rm(agyAcpTokenPath(profile), { force: true }).catch(() => {}),
    rm(agyHubTokenPath(profile), { force: true }).catch(() => {}),
  ]);
}

function normalizeLinkComparisonPath(p: string): string {
  let normalized = p;
  if (process.platform === "win32") {
    normalized = normalized.replace(/^\\\\\?\\/u, "");
  }
  normalized = resolve(normalized);
  if (process.platform === "win32") {
    return normalized.replace(/[\\/]+$/u, "").toLowerCase();
  }
  return normalized;
}

/**
 * `agy --hub` ignores `--gemini-dir` and `GEMINI_HOME`, always resolving `<HOME>/.gemini/<app_data_dir>`.
 * Bridge `<profile.home>/.gemini -> <profile.geminiDir>` so isolated Orbis profiles share the exact
 * same conversations SQLite directory and token files across `agy --hub` and `agy acp`.
 */
export async function ensureAgyHubHomeBridge(
  profile: Pick<AgyProfileLayout, "home" | "geminiDir">,
): Promise<void> {
  const linkPath = resolve(profile.home, ".gemini");
  const targetPath = resolve(profile.geminiDir);
  if (normalizeLinkComparisonPath(linkPath) === normalizeLinkComparisonPath(targetPath)) {
    await mkdir(targetPath, { recursive: true, mode: 0o700 });
    return;
  }
  await Promise.all([
    mkdir(profile.home, { recursive: true, mode: 0o700 }),
    mkdir(targetPath, { recursive: true, mode: 0o700 }),
  ]);
  const existing = await lstat(linkPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing) {
    if (existing.isSymbolicLink()) {
      const currentTarget = await readlink(linkPath).catch(() => "");
      if (currentTarget) {
        const strippedTarget = process.platform === "win32" ? currentTarget.replace(/^\\\\\?\\/u, "") : currentTarget;
        const resolvedCurrent = resolve(dirname(linkPath), strippedTarget);
        if (normalizeLinkComparisonPath(resolvedCurrent) === normalizeLinkComparisonPath(targetPath)) {
          return;
        }
      }
      await unlink(linkPath);
    } else if (existing.isDirectory()) {
      const entries = await readdir(linkPath);
      if (entries.length > 0) {
        throw new Error("Antigravity 隔离目录 .gemini 已存在非空真实目录，拒绝覆盖");
      }
      await rm(linkPath, { recursive: true, force: true });
    } else {
      throw new Error("Antigravity 隔离目录 .gemini 已被非目录文件占用");
    }
  }
  await symlink(targetPath, linkPath, process.platform === "win32" ? "junction" : "dir");
}
