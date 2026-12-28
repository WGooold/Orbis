import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname } from "node:path";
import {
  executeLocalMcpTool,
  MCP_TOOL_DEFINITIONS,
  type McpContentBlock,
  type McpToolExecutor,
  type McpToolResult,
} from "./mcp-tools.js";
import {
  AGENT_ORCHESTRATION_MCP_TOOL_DEFINITIONS,
  GEMINI_MCP_AGENT_ORCHESTRATION_INSTRUCTIONS,
  GEMINI_MCP_ORCHESTRATION_PLAYBOOK_LINES,
  isAgentOrchestrationMcpToolName,
  type GeminiMcpAgentOrchestrator,
} from "./agent-orchestration-tools.js";
import type { DesktopMcpController } from "../remote-desktop-manager.js";
import type { GeminiMcpToolCallEvent } from "../gemini-web-types.js";

export interface AuthorizedMcpClient {
  id: string;
  name: string;
  redirectHost?: string;
  authorizedAt: number;
  lastUsedAt?: number;
}

export interface LocalMcpAuthState {
  pairingCode: string;
  authorizedClients: number;
  clients: AuthorizedMcpClient[];
}

export interface LocalMcpServerOptions {
  getOrigin: () => string;
  getHostName?: () => string | undefined;
  stateFile: string;
  toolSession?: () => { elevated: boolean; execute: McpToolExecutor };
  desktopControl?: DesktopMcpController;
  agentOrchestrator?: GeminiMcpAgentOrchestrator;
  isAgentOrchestrationEnabled?: () => boolean;
  onStateChange?: (state: LocalMcpAuthState) => void;
  onToolCallEvent?: (event: GeminiMcpToolCallEvent) => void;
}

type ClientAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

interface RegisteredClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  authMethod: ClientAuthMethod;
  secretHash?: string;
  createdAt: number;
}

interface StoredGrantMeta {
  createdAt: number;
  expiresAt?: number;
  clientId?: string;
  lastUsedAt?: number;
}

interface StoredRefreshMeta {
  clientId: string;
  accessHash?: string;
  createdAt: number;
}

interface PersistedGrants {
  version: 1 | 2;
  grants: Array<{ hash: string; createdAt: number; expiresAt?: number; clientId?: string; lastUsedAt?: number }>;
  approvalSecret?: string;
  refreshTokens?: Array<{ hash: string; clientId: string; accessHash?: string; createdAt: number }>;
  clients?: RegisteredClient[];
}

interface SignedApprovalPayload {
  v: 1;
  n: string;
  i: string;
  u: string;
  s: string;
  c: string;
  m: string;
  e: number;
}

interface CompletedApprovalRedirect {
  location: string;
  code: string;
  submittedCodeHash: string;
  expiresAt: number;
}

interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  expiresAt: number;
}

interface EphemeralMediaEntry {
  token: string;
  buf: Buffer;
  mimeType: string;
  ext: string;
  authScope: string;
  expiresAt: number;
}

const DEFAULT_MCP_PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_MCP_VERSIONS = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_PAIRING_ATTEMPTS = 5;
const MAX_CONSUMED_APPROVALS = 256;
const MAX_PENDING_CODES = 32;
const MAX_REGISTERED_CLIENTS = 256;
const APPROVAL_TTL_MS = 15 * 60_000;
const APPROVAL_RETRY_WINDOW_MS = 15_000;
const CODE_TTL_MS = 3 * 60_000;
const ACCESS_TOKEN_TTL_SECONDS = 3600;
const ACCESS_TOKEN_GRACE_MS = 60_000;
const EPHEMERAL_MEDIA_TTL_MS = 5 * 60_000;
const EPHEMERAL_MEDIA_TTL_SECONDS = Math.floor(EPHEMERAL_MEDIA_TTL_MS / 1000);
const MAX_EPHEMERAL_MEDIA_ITEMS = 64;
const MAX_EPHEMERAL_MEDIA_TOTAL_BYTES = 48 * 1024 * 1024;
const EPHEMERAL_MEDIA_PATH_RE = /^\/mcp-media\/([A-Za-z0-9_-]{32,64})(?:\.[a-z0-9]{2,5})?$/;
const VISUAL_INSPECTION_HINT =
  "If your MCP host strips MCP image content blocks (e.g. Gemini Web), download image_download_url(s) in sandbox bash (with Google-Agent User-Agent) to /tmp/ and open with view_file to inspect visually.";

function mediaExtensionForMime(mimeType: string): string {
  const clean = mimeType.trim().toLowerCase();
  if (clean === "image/png") return "png";
  if (clean === "image/jpeg" || clean === "image/jpg") return "jpg";
  if (clean === "image/webp") return "webp";
  if (clean === "image/gif") return "gif";
  return "bin";
}

function resolveReachableMediaOrigin(rawOrigin: string): string | null {
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
    // Bare https://localhost without an explicit port is a pre-tunnel placeholder with no TCP listener.
    if (isLoopback && !parsed.port) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

const GEMINI_REDIRECT_RE =
  /^https:\/\/oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com\/[ar]\/[A-Za-z0-9_-][A-Za-z0-9._~-]*$/;

const TRUSTED_FIRST_PARTY_HOSTS = new Set([
  "gemini.google.com",
  "antigravity.google",
  "antigravity.google.com",
  "chatgpt.com",
  "chat.openai.com",
  "platform.openai.com",
  "claude.ai",
]);

function sha256Buf(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256B64Url(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

function safeEqualText(a: string, b: string): boolean {
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function safeEqualHexHash(candidatePlaintext: string, expectedHex: string): boolean {
  const candidate = Buffer.from(sha256Hex(candidatePlaintext), "hex");
  const expected = Buffer.from(expectedHex, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function normalizePairingCode(raw: string): string {
  return raw.toUpperCase().replace(/[\s-]+/g, "");
}

function generateReadablePairingCode(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += PAIRING_ALPHABET[bytes[i]! % PAIRING_ALPHABET.length]!;
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isTrustedGoogleHost(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h === "gemini.google.com" ||
    h.endsWith(".google.com") ||
    h.endsWith(".googleusercontent.com") ||
    h.endsWith(".googleapis.com")
  );
}

function isValidOAuthRedirectUri(raw: string): boolean {
  if (typeof raw !== "string" || !raw || /[\s\\#*]/.test(raw)) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.hash) return false;
  const isLoopbackHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]");
  if (parsed.protocol !== "https:" && !isLoopbackHttp) return false;
  if (parsed.searchParams.has("iss")) return false;
  return true;
}

/**
 * Unregistered static client_ids are only permitted to redirect back to known
 * first-party AI connector hosts or local CLI loopback callbacks. Arbitrary
 * third-party domains must register via `/auth/register` first.
 */
function isTrustedUnregisteredRedirect(raw: string): boolean {
  if (!isValidOAuthRedirectUri(raw)) return false;
  if (GEMINI_REDIRECT_RE.test(raw)) return true;
  const parsed = new URL(raw);
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "http:" && (host === "127.0.0.1" || host === "localhost" || host === "[::1]")) {
    return true;
  }
  return TRUSTED_FIRST_PARTY_HOSTS.has(host);
}

function parseBasicAuthClientCredentials(req: IncomingMessage): { clientId: string; clientSecret: string } | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Basic ")) return null;
  try {
    const decoded = Buffer.from(header.slice("Basic ".length).trim(), "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon <= 0) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, colon)),
      clientSecret: decodeURIComponent(decoded.slice(colon + 1)),
    };
  } catch {
    return null;
  }
}

function isAllowedCorsOrigin(
  rawOrigin: string | undefined,
  registeredClients?: Iterable<RegisteredClient>,
): boolean {
  if (!rawOrigin) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol === "http:" &&
    (host === "127.0.0.1" || host === "localhost" || host === "[::1]")
  ) {
    return true;
  }
  if (parsed.protocol !== "https:") return false;
  if (TRUSTED_FIRST_PARTY_HOSTS.has(host) || isTrustedGoogleHost(host)) return true;
  if (registeredClients) {
    for (const client of registeredClients) {
      for (const uri of client.redirectUris) {
        try {
          if (new URL(uri).origin === parsed.origin) return true;
        } catch {
          // ignore malformed stored redirect_uri
        }
      }
    }
  }
  return false;
}

function corsHeaders(
  req: IncomingMessage,
  registeredClients?: Iterable<RegisteredClient>,
): Record<string, string> {
  const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  const allowOrigin = isAllowedCorsOrigin(reqOrigin, registeredClients) ? reqOrigin : undefined;
  return {
    ...(allowOrigin ? { "access-control-allow-origin": allowOrigin, vary: "Origin" } : {}),
    "access-control-allow-methods": "POST, GET, DELETE, OPTIONS",
    "access-control-allow-headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
    "access-control-expose-headers": "WWW-Authenticate, Retry-After, MCP-Protocol-Version",
    "access-control-max-age": "600",
  };
}

async function readBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error("body_too_large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
  registeredClients?: Iterable<RegisteredClient>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    "cache-control": "no-store",
    ...corsHeaders(req, registeredClients),
    ...extraHeaders,
  });
  res.end(payload);
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": String(Buffer.byteLength(html)),
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https: http://127.0.0.1:* http://localhost:*",
  });
  res.end(html);
}

function prefersHtml(req: IncomingMessage): boolean {
  const accept = req.headers.accept ?? "";
  return typeof accept === "string" && accept.includes("text/html");
}

function renderInvalidSessionPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Orbis 本机 MCP 授权</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f1115; color: #eceef2; margin: 0; padding: 32px 16px; display: flex; justify-content: center; }
  .card { width: 100%; max-width: 420px; background: #181b22; border: 1px solid #2b303b; border-radius: 14px; padding: 24px; box-sizing: border-box; }
  h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
  p { margin: 8px 0; font-size: 14px; line-height: 1.5; color: #b7becb; }
  .err { color: #ff7b7b; font-size: 13px; background: rgba(255, 123, 123, 0.1); padding: 12px; border-radius: 8px; margin-top: 14px; }
</style>
</head>
<body>
  <div class="card">
    <h1>授权会话已失效</h1>
    <p class="err">当前授权页面已过期或已完成提交。请关闭此窗口，回到 Gemini 重新点击连接。</p>
  </div>
</body>
</html>`;
}

function renderConsentPage(opts: {
  hostName?: string;
  clientName: string;
  callbackHost: string;
  isGoogleHost: boolean;
  elevated: boolean;
  hasActivePairingCode: boolean;
  approvalId?: string;
  csrfToken?: string;
  retryUrl?: string;
  errorMessage?: string;
}): string {
  const safeHostName = opts.hostName ? escapeHtml(opts.hostName) : "";
  const safeClient = escapeHtml(opts.clientName);
  const safeHost = escapeHtml(opts.callbackHost);
  const hostNote = opts.isGoogleHost
    ? `<p class="hint">回调域名为 Google 官方域名 (${safeHost})</p>`
    : `<p class="warn">注意：回调域名 ${safeHost} 不是 Google 官方域名，请确认这是你自己发起的连接</p>`;
  const errorBlock = opts.errorMessage
    ? `<p class="err">${escapeHtml(opts.errorMessage)}</p>`
    : "";
  const retryLink = opts.retryUrl
    ? `<a class="btn" href="${escapeHtml(opts.retryUrl)}">已生成新授权码，重新加载</a>`
    : "";
  const actionBlock = opts.hasActivePairingCode && opts.approvalId && opts.csrfToken
    ? `<form method="POST" action="/auth/approve">
        <input type="hidden" name="approval_id" value="${escapeHtml(opts.approvalId)}" />
        <input type="hidden" name="csrf_token" value="${escapeHtml(opts.csrfToken)}" />
        <label for="pairing_code">输入 Orbis 桌面端显示的一次性授权码</label>
        <input id="pairing_code" name="pairing_code" type="text" autocomplete="off" spellcheck="false" placeholder="例如 ABCD-EFGH" required autofocus />
        <button type="submit">允许此客户端连接本机</button>
      </form>`
    : `<div class="locked">当前未开放新客户端配对。请在 Orbis 桌面端「设置 → Gemini MCP」中点击「生成新授权码」后刷新本页。${retryLink}</div>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeHostName ? `Orbis MCP 授权 · ${safeHostName}` : "Orbis 本机 MCP 授权"}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f1115; color: #eceef2; margin: 0; padding: 32px 16px; display: flex; justify-content: center; }
  .card { width: 100%; max-width: 420px; background: #181b22; border: 1px solid #2b303b; border-radius: 14px; padding: 24px; box-sizing: border-box; }
  h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
  p { margin: 8px 0; font-size: 14px; line-height: 1.5; color: #b7becb; }
  .meta { background: #11141a; border: 1px solid #252a34; border-radius: 10px; padding: 12px; margin: 14px 0; font-size: 13px; }
  .meta strong { color: #f3f5f9; }
  .hint { color: #7fd19a; font-size: 13px; }
  .warn { color: #f5b962; font-size: 13px; }
  .err { color: #ff7b7b; font-size: 13px; background: rgba(255, 123, 123, 0.1); padding: 10px; border-radius: 8px; }
  .locked { background: #141820; border: 1px solid #2c3240; border-radius: 10px; padding: 14px; font-size: 13px; color: #cfd5e2; margin-top: 16px; }
  label { display: block; font-size: 13px; color: #d7dce6; margin: 16px 0 6px; }
  input[type=text] { width: 100%; box-sizing: border-box; padding: 11px 12px; border-radius: 8px; border: 1px solid #353c4b; background: #0f1218; color: #fff; font-size: 16px; letter-spacing: 1px; text-transform: uppercase; }
  button, a.btn { display: block; width: 100%; box-sizing: border-box; margin-top: 14px; padding: 11px 14px; border: 0; border-radius: 8px; background: #3b82f6; color: #fff; font-size: 14px; font-weight: 600; text-align: center; text-decoration: none; cursor: pointer; }
  button:hover, a.btn:hover { background: #2563eb; }
</style>
</head>
<body>
  <div class="card">
    <h1>${safeHostName ? `授权连接到 ${safeHostName}` : "授权连接到你的本机 Orbis"}</h1>
    <p>授权后，该客户端可通过端到端加密通道操作本机文件并执行命令。</p>
    ${opts.elevated ? '<p class="warn">当前已开启系统管理员权限。此客户端也将以管理员身份执行操作。</p>' : ""}
    <div class="meta">
      ${safeHostName ? `<div>目标电脑：<strong>${safeHostName}</strong></div>` : ""}
      <div>客户端：<strong>${safeClient}</strong></div>
      <div>回调地址：<strong>${safeHost}</strong></div>
    </div>
    ${hostNote}
    ${errorBlock}
    ${actionBlock}
  </div>
</body>
</html>`;
}

export class LocalGeminiMcpServer {
  private readonly options: LocalMcpServerOptions;
  private readonly grants = new Map<string, StoredGrantMeta>();
  private readonly refreshTokens = new Map<string, StoredRefreshMeta>();
  private readonly registeredClients = new Map<string, RegisteredClient>();
  private readonly consumedApprovals = new Map<string, number>();
  private readonly completedApprovals = new Map<string, CompletedApprovalRedirect>();
  private readonly pendingCodes = new Map<string, PendingCode>();
  private readonly ephemeralMedia = new Map<string, EphemeralMediaEntry>();
  private ephemeralMediaBytes = 0;
  private approvalSecret = "";
  private pairingCode = "";
  private failedPairingAttempts = 0;
  private loaded = false;
  private persistence = Promise.resolve();

  constructor(options: LocalMcpServerOptions) {
    this.options = options;
  }

  private pruneExpiredGrants(): boolean {
    const now = Date.now();
    let removed = false;
    for (const [hash, meta] of this.grants) {
      if (meta.expiresAt !== undefined && meta.expiresAt <= now) {
        this.grants.delete(hash);
        removed = true;
      }
    }
    return removed;
  }

  private listAuthorizedClients(): AuthorizedMcpClient[] {
    const byId = new Map<string, AuthorizedMcpClient>();
    const upsert = (id: string, createdAt: number, lastUsedAt?: number, isStandalone = false) => {
      const existing = byId.get(id);
      if (existing) {
        existing.authorizedAt = Math.min(existing.authorizedAt, createdAt);
        if (lastUsedAt !== undefined) {
          existing.lastUsedAt = existing.lastUsedAt !== undefined ? Math.max(existing.lastUsedAt, lastUsedAt) : lastUsedAt;
        }
        return;
      }
      const reg = !isStandalone ? this.registeredClients.get(id) : undefined;
      let redirectHost: string | undefined;
      if (reg?.redirectUris?.[0]) {
        try {
          redirectHost = new URL(reg.redirectUris[0]).hostname;
        } catch {
          redirectHost = undefined;
        }
      }
      const fallbackName = isStandalone ? "本机授权令牌" : "Gemini 客户端";
      byId.set(id, {
        id,
        name: (reg?.clientName || "").trim() || fallbackName,
        ...(redirectHost ? { redirectHost } : {}),
        authorizedAt: createdAt,
        ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
      });
    };

    for (const [hash, meta] of this.grants) {
      if (meta.clientId) {
        upsert(meta.clientId, meta.createdAt, meta.lastUsedAt, false);
      } else {
        upsert(`grant:${hash.slice(0, 16)}`, meta.createdAt, meta.lastUsedAt, true);
      }
    }
    for (const rt of this.refreshTokens.values()) {
      if (rt.clientId) {
        upsert(rt.clientId, rt.createdAt, undefined, false);
      }
    }
    return [...byId.values()].sort((a, b) => (b.lastUsedAt ?? b.authorizedAt) - (a.lastUsedAt ?? a.authorizedAt));
  }

  getAuthState(): LocalMcpAuthState {
    this.pruneExpiredGrants();
    const clients = this.listAuthorizedClients();
    return {
      pairingCode: this.pairingCode,
      authorizedClients: clients.length,
      clients,
    };
  }

  private resolveHostName(): string {
    return (this.options.getHostName?.() ?? "").trim();
  }

  private notifyStateChange(): void {
    this.options.onStateChange?.(this.getAuthState());
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    let needsPersist = false;
    try {
      const parsed = JSON.parse(await readFile(this.options.stateFile, "utf8")) as PersistedGrants;
      if ((parsed.version === 1 || parsed.version === 2) && Array.isArray(parsed.grants)) {
        const now = Date.now();
        for (const g of parsed.grants) {
          if (typeof g.hash === "string") {
            if (typeof g.expiresAt === "number" && g.expiresAt <= now) {
              needsPersist = true;
              continue;
            }
            this.grants.set(g.hash, {
              createdAt: typeof g.createdAt === "number" ? g.createdAt : now,
              ...(typeof g.expiresAt === "number" ? { expiresAt: g.expiresAt } : {}),
              ...(typeof g.clientId === "string" ? { clientId: g.clientId } : {}),
              ...(typeof g.lastUsedAt === "number" ? { lastUsedAt: g.lastUsedAt } : {}),
            });
          }
        }
        if (Array.isArray(parsed.refreshTokens)) {
          for (const rt of parsed.refreshTokens) {
            if (typeof rt.hash === "string" && typeof rt.clientId === "string") {
              this.refreshTokens.set(rt.hash, {
                clientId: rt.clientId,
                ...(typeof rt.accessHash === "string" ? { accessHash: rt.accessHash } : {}),
                createdAt: rt.createdAt ?? now,
              });
            }
          }
        }
        if (Array.isArray(parsed.clients)) {
          for (const c of parsed.clients) {
            if (typeof c.clientId === "string" && Array.isArray(c.redirectUris)) {
              this.registeredClients.set(c.clientId, c);
            }
          }
        }
      }
      if (typeof parsed.approvalSecret === "string" && parsed.approvalSecret.length >= 32) {
        this.approvalSecret = parsed.approvalSecret;
      } else {
        this.approvalSecret = randomBytes(32).toString("base64url");
        needsPersist = true;
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      this.approvalSecret = randomBytes(32).toString("base64url");
      needsPersist = true;
    }
    if (needsPersist) {
      await this.persist();
    }
  }

  async ensureLoadedAndReady(): Promise<LocalMcpAuthState> {
    await this.ensureLoaded();
    this.pruneExpiredGrants();
    if (this.grants.size === 0 && !this.pairingCode) {
      this.pairingCode = generateReadablePairingCode();
      this.failedPairingAttempts = 0;
    }
    this.notifyStateChange();
    return this.getAuthState();
  }

  async generatePairingCode(): Promise<string> {
    await this.ensureLoaded();
    this.pairingCode = generateReadablePairingCode();
    this.failedPairingAttempts = 0;
    this.notifyStateChange();
    return this.pairingCode;
  }

  clearEphemeralMedia(scopeMatcher?: (authScope: string) => boolean): void {
    if (!scopeMatcher) {
      this.ephemeralMedia.clear();
      this.ephemeralMediaBytes = 0;
      return;
    }
    for (const [token, entry] of this.ephemeralMedia) {
      if (scopeMatcher(entry.authScope)) {
        this.ephemeralMedia.delete(token);
        this.ephemeralMediaBytes = Math.max(0, this.ephemeralMediaBytes - entry.buf.length);
      }
    }
  }

  private pruneExpiredEphemeralMedia(now = Date.now()): void {
    for (const [token, entry] of this.ephemeralMedia) {
      if (entry.expiresAt <= now) {
        this.ephemeralMedia.delete(token);
        this.ephemeralMediaBytes = Math.max(0, this.ephemeralMediaBytes - entry.buf.length);
      }
    }
  }

  private isAuthScopeActive(authScope: string): boolean {
    this.pruneExpiredGrants();
    if (authScope.startsWith("client:")) {
      const clientId = authScope.slice("client:".length);
      if (!clientId) return false;
      for (const meta of this.grants.values()) {
        if (meta.clientId === clientId) return true;
      }
      for (const rt of this.refreshTokens.values()) {
        if (rt.clientId === clientId) return true;
      }
      return false;
    }
    if (authScope.startsWith("grant:")) {
      const hash = authScope.slice("grant:".length);
      if (!hash) return false;
      if (this.grants.has(hash)) return true;
      for (const rt of this.refreshTokens.values()) {
        if (!rt.clientId && rt.accessHash === hash) return true;
      }
      return false;
    }
    return false;
  }

  private stageEphemeralMedia(
    base64Data: string,
    mimeType: string,
    origin: string,
    authScope: string,
  ): string | null {
    if (!base64Data || !mimeType) return null;
    const reachableOrigin = resolveReachableMediaOrigin(origin);
    if (!reachableOrigin) return null;
    const rawBase64 = base64Data.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
    if (!rawBase64 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(rawBase64)) return null;
    let buf: Buffer;
    try {
      buf = Buffer.from(rawBase64, "base64");
    } catch {
      return null;
    }
    if (buf.length === 0 || buf.length > MAX_EPHEMERAL_MEDIA_TOTAL_BYTES) return null;
    const now = Date.now();
    this.pruneExpiredEphemeralMedia(now);
    while (
      this.ephemeralMedia.size > 0 &&
      (this.ephemeralMedia.size >= MAX_EPHEMERAL_MEDIA_ITEMS ||
        this.ephemeralMediaBytes + buf.length > MAX_EPHEMERAL_MEDIA_TOTAL_BYTES)
    ) {
      const oldestKey = this.ephemeralMedia.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.ephemeralMedia.get(oldestKey);
      this.ephemeralMedia.delete(oldestKey);
      if (oldest) {
        this.ephemeralMediaBytes = Math.max(0, this.ephemeralMediaBytes - oldest.buf.length);
      }
    }
    const token = randomBytes(32).toString("base64url");
    const ext = mediaExtensionForMime(mimeType);
    this.ephemeralMedia.set(token, {
      token,
      buf,
      mimeType,
      ext,
      authScope,
      expiresAt: now + EPHEMERAL_MEDIA_TTL_MS,
    });
    this.ephemeralMediaBytes += buf.length;
    return `${reachableOrigin}/mcp-media/${token}.${ext}`;
  }

  private attachEphemeralImageUrls(
    toolResult: McpToolResult,
    origin: string,
    authScope: string,
  ): McpToolResult {
    if (toolResult.isError === true || !Array.isArray(toolResult.content)) {
      return toolResult;
    }
    const urls: string[] = [];
    for (const block of toolResult.content) {
      if (
        block &&
        block.type === "image" &&
        typeof block.data === "string" &&
        block.data.length > 0 &&
        typeof block.mimeType === "string"
      ) {
        const stagedUrl = this.stageEphemeralMedia(block.data, block.mimeType, origin, authScope);
        if (stagedUrl) urls.push(stagedUrl);
      }
    }
    if (urls.length === 0) return toolResult;

    const nextContent: McpContentBlock[] = [...toolResult.content];
    const textIdx = nextContent.findIndex((b) => b && b.type === "text" && typeof b.text === "string");

    if (textIdx === -1) {
      nextContent.push({
        type: "text",
        text: JSON.stringify(
          {
            image_download_url: urls[0],
            ...(urls.length > 1 ? { image_download_urls: urls } : {}),
            image_url_expires_in_seconds: EPHEMERAL_MEDIA_TTL_SECONDS,
            visual_inspection_hint: VISUAL_INSPECTION_HINT,
          },
          null,
          2,
        ),
      });
      return { ...toolResult, content: nextContent };
    }

    const existingBlock = nextContent[textIdx] as { type: "text"; text: string };
    const trimmed = existingBlock.text.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const enriched = {
            ...(parsed as Record<string, unknown>),
            image_download_url: urls[0],
            ...(urls.length > 1 ? { image_download_urls: urls } : {}),
            image_url_expires_in_seconds: EPHEMERAL_MEDIA_TTL_SECONDS,
            visual_inspection_hint: VISUAL_INSPECTION_HINT,
          };
          nextContent[textIdx] = {
            type: "text",
            text: JSON.stringify(enriched, null, 2),
          };
          return { ...toolResult, content: nextContent };
        }
      } catch {
        // Fall through to structured text section injection.
      }
    }

    const urlLines =
      urls.length === 1
        ? `image_download_url (TTL ${EPHEMERAL_MEDIA_TTL_SECONDS}s): ${urls[0]}\nvisual_inspection_hint: ${VISUAL_INSPECTION_HINT}`
        : [
            `image_download_urls (TTL ${EPHEMERAL_MEDIA_TTL_SECONDS}s — ${VISUAL_INSPECTION_HINT}):`,
            ...urls.map((u, i) => `  #${i + 1}: ${u}`),
          ].join("\n");

    const splitIdx = existingBlock.text.indexOf("\n\n");
    const updatedText =
      splitIdx !== -1 && existingBlock.text.startsWith("[Document Summary]")
        ? `${existingBlock.text.slice(0, splitIdx)}\n${urlLines}${existingBlock.text.slice(splitIdx)}`
        : `${existingBlock.text}\n\n${urlLines}`;
    nextContent[textIdx] = { type: "text", text: updatedText };
    return { ...toolResult, content: nextContent };
  }

  async revokeAllGrants(): Promise<LocalMcpAuthState> {
    await this.ensureLoaded();
    this.grants.clear();
    this.refreshTokens.clear();
    this.completedApprovals.clear();
    this.pendingCodes.clear();
    this.clearEphemeralMedia();
    await this.persist();
    this.pairingCode = generateReadablePairingCode();
    this.failedPairingAttempts = 0;
    this.notifyStateChange();
    return this.getAuthState();
  }

  async revokeClient(id: string): Promise<LocalMcpAuthState> {
    await this.ensureLoaded();
    const target = id.trim();
    if (!target) return this.getAuthState();
    let changed = false;
    if (target.startsWith("grant:")) {
      const prefix = target.slice("grant:".length);
      const revokedHashes = new Set<string>();
      for (const [hash, meta] of this.grants) {
        if (!meta.clientId && hash.startsWith(prefix)) {
          this.grants.delete(hash);
          revokedHashes.add(hash);
          changed = true;
        }
      }
      for (const [rtHash, rt] of this.refreshTokens) {
        if (!rt.clientId && rt.accessHash && (revokedHashes.has(rt.accessHash) || rt.accessHash.startsWith(prefix))) {
          this.refreshTokens.delete(rtHash);
          changed = true;
        }
      }
    } else {
      for (const [hash, meta] of this.grants) {
        if (meta.clientId === target) {
          this.grants.delete(hash);
          changed = true;
        }
      }
      for (const [hash, rt] of this.refreshTokens) {
        if (rt.clientId === target) {
          this.refreshTokens.delete(hash);
          changed = true;
        }
      }
      for (const [code, pending] of this.pendingCodes) {
        if (pending.clientId === target) {
          this.pendingCodes.delete(code);
          changed = true;
        }
      }
    }
    if (changed) {
      if (target.startsWith("grant:")) {
        const prefix = target.slice("grant:".length);
        this.clearEphemeralMedia((scope) => scope.startsWith(`grant:${prefix}`));
      } else {
        this.clearEphemeralMedia((scope) => scope === `client:${target}`);
      }
      await this.persist();
      if (this.listAuthorizedClients().length === 0 && !this.pairingCode) {
        this.pairingCode = generateReadablePairingCode();
        this.failedPairingAttempts = 0;
      }
      this.notifyStateChange();
    }
    return this.getAuthState();
  }

  private persist(): Promise<void> {
    const stateFile = this.options.stateFile;
    if (!this.approvalSecret) {
      this.approvalSecret = randomBytes(32).toString("base64url");
    }
    this.pruneExpiredGrants();
    const data: PersistedGrants = {
      version: 2,
      grants: [...this.grants.entries()].map(([hash, meta]) => ({
        hash,
        createdAt: meta.createdAt,
        ...(meta.expiresAt !== undefined ? { expiresAt: meta.expiresAt } : {}),
        ...(meta.clientId !== undefined ? { clientId: meta.clientId } : {}),
        ...(meta.lastUsedAt !== undefined ? { lastUsedAt: meta.lastUsedAt } : {}),
      })),
      approvalSecret: this.approvalSecret,
      refreshTokens: [...this.refreshTokens.entries()].map(([hash, meta]) => ({
        hash,
        clientId: meta.clientId,
        ...(meta.accessHash !== undefined ? { accessHash: meta.accessHash } : {}),
        createdAt: meta.createdAt,
      })),
      clients: [...this.registeredClients.values()],
    };
    const pending = this.persistence.then(async () => {
      const tmp = `${stateFile}.${process.pid}.tmp`;
      await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
      await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      await chmod(tmp, 0o600).catch(() => {});
      await rename(tmp, stateFile);
    });
    this.persistence = pending.catch(() => {});
    return pending;
  }

  private issueSignedApproval(input: {
    clientId: string;
    redirectUri: string;
    state: string;
    challenge: string;
    clientName: string;
  }): { approvalId: string; csrfToken: string } {
    const payload: SignedApprovalPayload = {
      v: 1,
      n: randomBytes(16).toString("base64url"),
      i: input.clientId,
      u: input.redirectUri,
      s: input.state,
      c: input.challenge,
      m: input.clientName,
      e: Date.now() + APPROVAL_TTL_MS,
    };
    const approvalId = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const csrfToken = createHmac("sha256", this.approvalSecret).update(approvalId, "utf8").digest("base64url");
    return { approvalId, csrfToken };
  }

  private verifySignedApproval(approvalId: string, csrfToken: string): SignedApprovalPayload | null {
    if (!approvalId || !csrfToken || !this.approvalSecret) return null;
    const expectedCsrf = createHmac("sha256", this.approvalSecret).update(approvalId, "utf8").digest("base64url");
    if (!safeEqualText(csrfToken, expectedCsrf)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(approvalId, "base64url").toString("utf8")) as Partial<SignedApprovalPayload>;
      if (
        parsed.v !== 1 ||
        typeof parsed.n !== "string" ||
        !parsed.n ||
        typeof parsed.i !== "string" ||
        typeof parsed.u !== "string" ||
        !isValidOAuthRedirectUri(parsed.u) ||
        typeof parsed.s !== "string" ||
        typeof parsed.c !== "string" ||
        !parsed.c ||
        typeof parsed.m !== "string" ||
        typeof parsed.e !== "number" ||
        parsed.e < Date.now()
      ) {
        return null;
      }
      return parsed as SignedApprovalPayload;
    } catch {
      return null;
    }
  }

  private markApprovalConsumed(nonce: string, expiresAt: number): void {
    if (this.consumedApprovals.size >= MAX_CONSUMED_APPROVALS) {
      const oldestKey = this.consumedApprovals.keys().next().value;
      if (oldestKey) this.consumedApprovals.delete(oldestKey);
    }
    this.consumedApprovals.set(nonce, expiresAt);
  }

  async issueGrant(): Promise<string> {
    await this.ensureLoaded();
    const issued = randomBytes(32).toString("base64url");
    this.grants.set(sha256Hex(issued), { createdAt: Date.now() });
    await this.persist();
    this.notifyStateChange();
    return issued;
  }

  private async issueTokenPair(
    clientId: string,
    replaceAccessHash?: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    await this.ensureLoaded();
    this.pruneExpiredGrants();
    if (replaceAccessHash) {
      this.grants.delete(replaceAccessHash);
    }
    const now = Date.now();
    const accessToken = randomBytes(32).toString("base64url");
    const refreshToken = randomBytes(32).toString("base64url");
    const accessHash = sha256Hex(accessToken);
    if (replaceAccessHash && !clientId) {
      const oldScope = `grant:${replaceAccessHash}`;
      const newScope = `grant:${accessHash}`;
      for (const entry of this.ephemeralMedia.values()) {
        if (entry.authScope === oldScope) {
          entry.authScope = newScope;
        }
      }
    }
    this.grants.set(accessHash, {
      createdAt: now,
      expiresAt: now + ACCESS_TOKEN_TTL_SECONDS * 1000 + ACCESS_TOKEN_GRACE_MS,
      ...(clientId ? { clientId } : {}),
    });
    this.refreshTokens.set(sha256Hex(refreshToken), {
      clientId,
      accessHash,
      createdAt: now,
    });
    await this.persist();
    this.notifyStateChange();
    return { accessToken, refreshToken };
  }

  private authorizeRequest(req: IncomingMessage): string | null {
    const auth = req.headers.authorization;
    if (!auth?.startsWith("Bearer ")) return null;
    this.pruneExpiredGrants();
    const candidate = Buffer.from(sha256Hex(auth.slice("Bearer ".length).trim()), "hex");
    for (const [storedHex, meta] of this.grants.entries()) {
      const stored = Buffer.from(storedHex, "hex");
      if (stored.length === candidate.length && timingSafeEqual(stored, candidate)) {
        const now = Date.now();
        const prev = meta.lastUsedAt ?? 0;
        meta.lastUsedAt = now;
        if (now - prev >= 30_000) {
          this.notifyStateChange();
        }
        return meta.clientId ? `client:${meta.clientId}` : `grant:${storedHex}`;
      }
    }
    return null;
  }

  private authenticateTokenClient(
    req: IncomingMessage,
    params: URLSearchParams,
    expectedClientId?: string,
  ): { ok: true; clientId: string } | { ok: false; status: number; error: string } {
    const basic = parseBasicAuthClientCredentials(req);
    const bodyClientId = params.get("client_id") ?? "";
    const bodyClientSecret = params.get("client_secret") ?? "";

    if (basic && bodyClientId && basic.clientId !== bodyClientId) {
      return { ok: false, status: 400, error: "invalid_request" };
    }

    const clientId = basic?.clientId || bodyClientId || expectedClientId || "";
    if (expectedClientId && clientId !== expectedClientId) {
      return { ok: false, status: 400, error: "invalid_grant" };
    }

    const registered = clientId ? this.registeredClients.get(clientId) : undefined;
    if (registered) {
      if (registered.authMethod === "client_secret_basic") {
        if (!registered.secretHash || !basic?.clientSecret || bodyClientSecret || !safeEqualHexHash(basic.clientSecret, registered.secretHash)) {
          return { ok: false, status: 401, error: "invalid_client" };
        }
      } else if (registered.authMethod === "client_secret_post") {
        if (!registered.secretHash || !bodyClientSecret || basic !== null || !safeEqualHexHash(bodyClientSecret, registered.secretHash)) {
          return { ok: false, status: 401, error: "invalid_client" };
        }
      } else if (basic !== null || bodyClientSecret) {
        return { ok: false, status: 400, error: "invalid_request" };
      }
    }

    return { ok: true, clientId };
  }

  private evictOneRegisteredClientIfFull(): void {
    if (this.registeredClients.size < MAX_REGISTERED_CLIENTS) return;
    const activeClients = new Set<string>();
    for (const g of this.grants.values()) {
      if (g.clientId) activeClients.add(g.clientId);
    }
    for (const rt of this.refreshTokens.values()) {
      if (rt.clientId) activeClients.add(rt.clientId);
    }
    for (const candidateId of this.registeredClients.keys()) {
      if (!activeClients.has(candidateId)) {
        this.registeredClients.delete(candidateId);
        return;
      }
    }
    const oldestKey = this.registeredClients.keys().next().value;
    if (oldestKey) this.registeredClients.delete(oldestKey);
  }

  private pruneExpired(): void {
    const now = Date.now();
    this.pruneExpiredGrants();
    for (const [k, expiresAt] of this.consumedApprovals) {
      if (expiresAt <= now) this.consumedApprovals.delete(k);
    }
    for (const [k, v] of this.completedApprovals) {
      if (v.expiresAt <= now) this.completedApprovals.delete(k);
    }
    for (const [k, v] of this.pendingCodes) {
      if (v.expiresAt <= now) this.pendingCodes.delete(k);
    }
    this.pruneExpiredEphemeralMedia(now);
  }

  private isValidHostHeader(req: IncomingMessage, origin: string): boolean {
    const expectedHost = new URL(origin).hostname.toLowerCase();
    if (expectedHost === "localhost" || expectedHost === "127.0.0.1") return true;
    const rawHost = req.headers.host;
    if (!rawHost) return false;
    const hostOnly = rawHost.trim().toLowerCase().replace(/:\d+$/, "");
    return hostOnly === expectedHost;
  }

  async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await this.ensureLoaded();
    const origin = this.options.getOrigin();
    const elevated = () => this.options.toolSession?.().elevated === true;
    if (!this.isValidHostHeader(req, origin)) {
      sendJson(req, res, 421, { error: "misdirected_request" });
      return;
    }

    const replyJson = (status: number, body: unknown, extraHeaders?: Record<string, string>): void => {
      sendJson(req, res, status, body, extraHeaders, this.registeredClients.values());
    };

    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders(req, this.registeredClients.values()));
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", origin);
    const pathname = url.pathname;

    const mediaMatch = EPHEMERAL_MEDIA_PATH_RE.exec(pathname);
    if (mediaMatch) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        replyJson(405, { error: "method_not_allowed" }, { allow: "GET, HEAD, OPTIONS" });
        return;
      }
      this.pruneExpired();
      const mediaToken = mediaMatch[1]!;
      const entry = this.ephemeralMedia.get(mediaToken);
      if (!entry || !this.isAuthScopeActive(entry.authScope)) {
        if (entry) {
          this.ephemeralMedia.delete(mediaToken);
          this.ephemeralMediaBytes = Math.max(0, this.ephemeralMediaBytes - entry.buf.length);
        }
        replyJson(404, { error: "media_not_found_or_expired" }, { "cache-control": "no-store" });
        return;
      }
      // Refresh LRU position without extending the hard TTL ceiling.
      this.ephemeralMedia.delete(mediaToken);
      this.ephemeralMedia.set(mediaToken, entry);
      // Capability media endpoint: omit ACAO CORS headers to prevent cross-origin browser JS reads.
      res.writeHead(200, {
        "content-type": entry.mimeType,
        "content-length": String(entry.buf.length),
        "cache-control": "no-store, private, max-age=0",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "cross-origin-resource-policy": "same-origin",
        "x-robots-tag": "noindex, nofollow",
        "content-disposition": `inline; filename="mcp-image.${entry.ext}"`,
      });
      res.end(req.method === "HEAD" ? undefined : entry.buf);
      return;
    }

    if (
      req.method === "GET" &&
      (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp")
    ) {
      replyJson(200, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        scopes_supported: ["orbis.mcp"],
      });
      return;
    }

    if (
      req.method === "GET" &&
      (pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/openid-configuration")
    ) {
      replyJson(200, {
        issuer: origin,
        authorization_endpoint: `${origin}/auth/start`,
        token_endpoint: `${origin}/auth/exchange`,
        registration_endpoint: `${origin}/auth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
        scopes_supported: ["orbis.mcp"],
      });
      return;
    }

    if (req.method === "POST" && pathname === "/auth/register") {
      let raw: {
        client_name?: unknown;
        redirect_uris?: unknown;
        token_endpoint_auth_method?: unknown;
      };
      try {
        raw = JSON.parse(await readBody(req)) as typeof raw;
      } catch {
        replyJson(400, { error: "invalid_request" });
        return;
      }
      const redirectUris = Array.isArray(raw.redirect_uris)
        ? raw.redirect_uris.filter((u): u is string => typeof u === "string" && isValidOAuthRedirectUri(u))
        : [];
      if (redirectUris.length === 0) {
        replyJson(400, { error: "invalid_redirect_uri" });
        return;
      }

      const requestedMethod = raw.token_endpoint_auth_method;
      let authMethod: ClientAuthMethod = "none";
      if (requestedMethod === "client_secret_post" || requestedMethod === "client_secret_basic") {
        authMethod = requestedMethod;
      } else if (requestedMethod !== undefined && requestedMethod !== "none") {
        replyJson(400, { error: "invalid_client_metadata" });
        return;
      }

      const clientId = `orbis_mcp_${randomBytes(12).toString("hex")}`;
      const clientSecret = authMethod === "none" ? undefined : randomBytes(32).toString("base64url");
      const clientName = typeof raw.client_name === "string" && raw.client_name.trim()
        ? raw.client_name.trim().slice(0, 128)
        : "Gemini";
      this.evictOneRegisteredClientIfFull();
      this.registeredClients.set(clientId, {
        clientId,
        clientName,
        redirectUris,
        authMethod,
        ...(clientSecret ? { secretHash: sha256Hex(clientSecret) } : {}),
        createdAt: Date.now(),
      });
      await this.persist();
      replyJson(201, {
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
        client_name: clientName,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: authMethod,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      });
      return;
    }

    if (req.method === "GET" && pathname === "/auth/start") {
      this.pruneExpired();
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const challenge = url.searchParams.get("code_challenge") ?? "";
      const method = url.searchParams.get("code_challenge_method") ?? "";
      const responseType = url.searchParams.get("response_type") ?? "code";
      const clientId = url.searchParams.get("client_id") ?? "";
      if (!isValidOAuthRedirectUri(redirectUri)) {
        replyJson(400, { error: "invalid_redirect_uri" });
        return;
      }
      if (responseType !== "code" || !challenge || method !== "S256") {
        replyJson(400, { error: "invalid_request" });
        return;
      }
      const parsedRedirect = new URL(redirectUri);
      const registered = clientId ? this.registeredClients.get(clientId) : undefined;
      if (registered) {
        if (!registered.redirectUris.includes(redirectUri)) {
          replyJson(400, { error: "invalid_redirect_uri" });
          return;
        }
      } else if (!isTrustedUnregisteredRedirect(redirectUri)) {
        replyJson(400, { error: "invalid_redirect_uri" });
        return;
      }

      const clientName = registered?.clientName ?? "Gemini";
      const callbackHost = parsedRedirect.host;
      const isGoogleHost = isTrustedGoogleHost(parsedRedirect.hostname);
      const retryUrl = `${url.pathname}${url.search}`;

      if (!this.pairingCode) {
        sendHtml(
          res,
          200,
          renderConsentPage({
            hostName: this.resolveHostName(),
            elevated: elevated(),
            clientName,
            callbackHost,
            isGoogleHost,
            hasActivePairingCode: false,
            retryUrl,
          }),
        );
        return;
      }

      const { approvalId, csrfToken } = this.issueSignedApproval({
        clientId,
        redirectUri,
        state,
        challenge,
        clientName,
      });

      sendHtml(
        res,
        200,
        renderConsentPage({
          hostName: this.resolveHostName(),
          elevated: elevated(),
          clientName,
          callbackHost,
          isGoogleHost,
          hasActivePairingCode: true,
          approvalId,
          csrfToken,
        }),
      );
      return;
    }

    if (req.method === "POST" && pathname === "/auth/approve") {
      this.pruneExpired();
      const rawBody = await readBody(req);
      const isJson = (req.headers["content-type"] ?? "").includes("application/json");
      let params: URLSearchParams;
      try {
        params = isJson
          ? new URLSearchParams(Object.entries(JSON.parse(rawBody) as Record<string, string>))
          : new URLSearchParams(rawBody);
      } catch {
        replyJson(400, { error: "invalid_request" });
        return;
      }
      const approvalId = params.get("approval_id") ?? "";
      const csrfToken = params.get("csrf_token") ?? "";
      const submittedCode = params.get("pairing_code") ?? "";
      const sendInvalidSession = (): void => {
        if (prefersHtml(req)) {
          sendHtml(res, 400, renderInvalidSessionPage());
        } else {
          replyJson(400, { error: "invalid_approval_session" });
        }
      };

      const approval = this.verifySignedApproval(approvalId, csrfToken);
      if (!approval) {
        sendInvalidSession();
        return;
      }

      if (this.consumedApprovals.has(approval.n)) {
        const completed = this.completedApprovals.get(approval.n);
        const normalizedRetry = normalizePairingCode(submittedCode);
        if (
          completed &&
          completed.expiresAt >= Date.now() &&
          this.pendingCodes.has(completed.code) &&
          normalizedRetry &&
          safeEqualText(sha256Hex(normalizedRetry), completed.submittedCodeHash)
        ) {
          res.writeHead(302, { location: completed.location, "cache-control": "no-store" });
          res.end();
          return;
        }
        sendInvalidSession();
        return;
      }

      const callbackUrl = new URL(approval.u);
      const isGoogleHost = isTrustedGoogleHost(callbackUrl.hostname);
      const retryStartUrl = `/auth/start?${new URLSearchParams({
        ...(approval.i ? { client_id: approval.i } : {}),
        redirect_uri: approval.u,
        ...(approval.s ? { state: approval.s } : {}),
        code_challenge: approval.c,
        code_challenge_method: "S256",
      }).toString()}`;

      if (!this.pairingCode) {
        sendHtml(
          res,
          403,
          renderConsentPage({
            hostName: this.resolveHostName(),
            elevated: elevated(),
            clientName: approval.m,
            callbackHost: callbackUrl.host,
            isGoogleHost,
            hasActivePairingCode: false,
            retryUrl: retryStartUrl,
            errorMessage: "当前没有可用的授权码，请先在 Orbis 桌面端生成新授权码。",
          }),
        );
        return;
      }
      const normalizedSubmitted = normalizePairingCode(submittedCode);
      const normalizedExpected = normalizePairingCode(this.pairingCode);
      if (!normalizedSubmitted || !safeEqualText(normalizedSubmitted, normalizedExpected)) {
        this.failedPairingAttempts += 1;
        if (this.failedPairingAttempts >= MAX_PAIRING_ATTEMPTS) {
          this.pairingCode = "";
          this.markApprovalConsumed(approval.n, approval.e);
          this.notifyStateChange();
          sendHtml(
            res,
            429,
            renderConsentPage({
              hostName: this.resolveHostName(),
              elevated: elevated(),
              clientName: approval.m,
              callbackHost: callbackUrl.host,
              isGoogleHost,
              hasActivePairingCode: false,
              retryUrl: retryStartUrl,
              errorMessage: "授权码错误次数过多，当前授权码已自动作废，请在 Orbis 桌面端重新生成。",
            }),
          );
          return;
        }
        sendHtml(
          res,
          403,
          renderConsentPage({
            hostName: this.resolveHostName(),
            elevated: elevated(),
            clientName: approval.m,
            callbackHost: callbackUrl.host,
            isGoogleHost,
            hasActivePairingCode: true,
            approvalId,
            csrfToken,
            errorMessage: `授权码不正确（剩余尝试次数：${MAX_PAIRING_ATTEMPTS - this.failedPairingAttempts}）`,
          }),
        );
        return;
      }

      // Pairing code is single-use: burn immediately on successful authorization.
      this.pairingCode = "";
      this.failedPairingAttempts = 0;
      this.markApprovalConsumed(approval.n, approval.e);

      if (this.pendingCodes.size >= MAX_PENDING_CODES) {
        const oldestKey = this.pendingCodes.keys().next().value;
        if (oldestKey) this.pendingCodes.delete(oldestKey);
      }
      const code = randomBytes(24).toString("base64url");
      this.pendingCodes.set(code, {
        clientId: approval.i,
        redirectUri: approval.u,
        challenge: approval.c,
        expiresAt: Date.now() + CODE_TTL_MS,
      });
      this.notifyStateChange();

      const target = new URL(approval.u);
      target.searchParams.set("code", code);
      if (approval.s) target.searchParams.set("state", approval.s);
      target.searchParams.set("iss", origin);
      const location = target.toString();
      this.completedApprovals.set(approval.n, {
        location,
        code,
        submittedCodeHash: sha256Hex(normalizedSubmitted),
        expiresAt: Date.now() + APPROVAL_RETRY_WINDOW_MS,
      });
      res.writeHead(302, { location, "cache-control": "no-store" });
      res.end();
      return;
    }

    if (req.method === "POST" && pathname === "/auth/exchange") {
      this.pruneExpired();
      const rawBody = await readBody(req);
      const isJson = (req.headers["content-type"] ?? "").includes("application/json");
      let params: URLSearchParams;
      try {
        params = isJson
          ? new URLSearchParams(Object.entries(JSON.parse(rawBody) as Record<string, string>))
          : new URLSearchParams(rawBody);
      } catch {
        replyJson(400, { error: "invalid_request" });
        return;
      }
      const grantType = params.get("grant_type") ?? "authorization_code";

      if (grantType === "refresh_token") {
        const rawRefresh = params.get("refresh_token") ?? "";
        if (!rawRefresh) {
          replyJson(400, { error: "invalid_request" });
          return;
        }
        const refreshHash = sha256Hex(rawRefresh);
        const existingRefresh = this.refreshTokens.get(refreshHash);
        if (!existingRefresh) {
          replyJson(400, { error: "invalid_grant" });
          return;
        }
        const clientAuth = this.authenticateTokenClient(req, params, existingRefresh.clientId);
        if (!clientAuth.ok) {
          replyJson(clientAuth.status, { error: clientAuth.error });
          return;
        }
        // Rotate refresh token and replace its paired access token on use.
        this.refreshTokens.delete(refreshHash);
        const { accessToken, refreshToken } = await this.issueTokenPair(
          existingRefresh.clientId,
          existingRefresh.accessHash,
        );
        replyJson(200, {
          access_token: accessToken,
          refresh_token: refreshToken,
          token_type: "Bearer",
          expires_in: ACCESS_TOKEN_TTL_SECONDS,
        });
        return;
      }

      if (grantType !== "authorization_code") {
        replyJson(400, { error: "unsupported_grant_type" });
        return;
      }

      const code = params.get("code") ?? "";
      const verifier = params.get("code_verifier") ?? "";
      const redirectUri = params.get("redirect_uri") ?? "";
      const record = this.pendingCodes.get(code);
      this.pendingCodes.delete(code);
      if (!record || record.expiresAt < Date.now() || !redirectUri || record.redirectUri !== redirectUri) {
        replyJson(400, { error: "invalid_grant" });
        return;
      }
      const clientAuth = this.authenticateTokenClient(req, params, record.clientId);
      if (!clientAuth.ok) {
        replyJson(clientAuth.status, { error: clientAuth.error });
        return;
      }
      const expected = sha256B64Url(verifier);
      if (!verifier || !safeEqualText(expected, record.challenge)) {
        replyJson(400, { error: "invalid_grant" });
        return;
      }
      const { accessToken, refreshToken } = await this.issueTokenPair(record.clientId);
      replyJson(200, {
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_SECONDS,
      });
      return;
    }

    if (pathname === "/mcp") {
      const authScope = this.authorizeRequest(req);
      if (!authScope) {
        replyJson(
          401,
          { error: "unauthorized" },
          { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` },
        );
        return;
      }

      if (req.method === "DELETE") {
        res.writeHead(204, corsHeaders(req, this.registeredClients.values()));
        res.end();
        return;
      }
      if (req.method !== "POST") {
        replyJson(405, { error: "method_not_allowed" }, { allow: "POST, DELETE, OPTIONS" });
        return;
      }

      const orchestrationEnabled = () =>
        Boolean(this.options.agentOrchestrator && this.options.isAgentOrchestrationEnabled?.() === true);

      // Bind the authorized request before awaiting the body. It cannot cross a privilege change.
      const session = this.options.toolSession?.() ?? {
        elevated: false,
        execute: (name: string, args: Record<string, unknown>, requestSignal?: AbortSignal) => {
          if (isAgentOrchestrationMcpToolName(name)) {
            if (!orchestrationEnabled() || !this.options.agentOrchestrator) {
              return Promise.resolve({
                isError: true,
                content: [
                  {
                    type: "text" as const,
                    text: "Agent orchestration tools are currently disabled on this computer. Enable 'Agent 编排调度' in Orbis Desktop → Gemini MCP to allow organizing and dispatching local coding agents.",
                  },
                ],
              });
            }
            return this.options.agentOrchestrator.executeTool(name, args, requestSignal);
          }
          return executeLocalMcpTool(
            name,
            args,
            {
              ...(this.options.desktopControl ? { desktopControl: this.options.desktopControl } : {}),
              ...(requestSignal ? { signal: requestSignal } : {}),
            },
          );
        },
      };
      let rpc: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
      try {
        rpc = JSON.parse(await readBody(req)) as typeof rpc;
      } catch {
        replyJson(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      if (rpc.id === undefined && rpc.method?.startsWith("notifications/")) {
        res.writeHead(202, corsHeaders(req, this.registeredClients.values()));
        res.end();
        return;
      }

      const id = rpc.id ?? null;
      if (rpc.method === "initialize") {
        const requestedVersion = typeof rpc.params?.protocolVersion === "string" ? rpc.params.protocolVersion : "";
        const protocolVersion = SUPPORTED_MCP_VERSIONS.has(requestedVersion)
          ? requestedVersion
          : DEFAULT_MCP_PROTOCOL_VERSION;
        const hostName = this.resolveHostName();
        const displayName = hostName ? `Orbis · ${hostName}` : "orbis-local-mcp";
        const hostLabel = hostName ? ` (${hostName})` : "";
        const baseInstructions = [
          `Provides direct, authenticated access to the user's local computer${hostLabel} for inspecting, searching, and editing local files, directories, and source repositories, as well as running local shell, build, test, and system commands. Check system_info for the current privilege level.`,
          "Multimodal image inspection: read_image, desktop_screenshot, desktop_wait, desktop_batch, and visual read_document return standard MCP image blocks plus short-lived image_download_url(s) in their text output; if your MCP host strips MCP image blocks (such as Gemini Web), download image_download_url(s) in sandbox bash (with Google-Agent User-Agent) to /tmp/ and open with view_file to inspect pixels directly.",
        ].join("\n");
        const activeOrchestration = orchestrationEnabled();
        if (activeOrchestration) {
          this.options.agentOrchestrator?.notifyClientInitialized?.();
        }
        replyJson(200, {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: true },
              ...(this.options.agentOrchestrator ? { prompts: { listChanged: true } } : {}),
            },
            serverInfo: {
              name: displayName,
              ...(hostName ? { title: displayName } : {}),
              version: "1.1.0",
              elevated: elevated(),
              ...(this.options.agentOrchestrator ? { agentOrchestrationEnabled: activeOrchestration } : {}),
            },
            instructions: activeOrchestration
              ? `${baseInstructions}\n\n${GEMINI_MCP_AGENT_ORCHESTRATION_INSTRUCTIONS}`
              : baseInstructions,
          },
        });
        return;
      }
      if (rpc.method === "ping") {
        replyJson(200, { jsonrpc: "2.0", id, result: {} });
        return;
      }
      if (rpc.method === "prompts/list") {
        const prompts = orchestrationEnabled()
          ? [
              {
                name: "agent_orchestration_sop",
                title: "Orbis Local Agent Orchestration Playbook",
                description:
                  "Standard workflow SOP for preflighting, dispatching isolated Git worktree coding agents, waiting zero-polling, verifying diffs, and cleaning up worktrees.",
              },
            ]
          : [];
        replyJson(200, { jsonrpc: "2.0", id, result: { prompts } });
        return;
      }
      if (rpc.method === "prompts/get") {
        const promptName = typeof rpc.params?.name === "string" ? rpc.params.name : "";
        if (!orchestrationEnabled() || promptName !== "agent_orchestration_sop") {
          replyJson(200, {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown or disabled prompt: ${promptName}` },
          });
          return;
        }
        replyJson(200, {
          jsonrpc: "2.0",
          id,
          result: {
            description: "Orbis Local Coding Agent Orchestration Playbook (ADR-0116 / ADR-0129)",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: [
                    GEMINI_MCP_AGENT_ORCHESTRATION_INSTRUCTIONS,
                    "",
                    `Quick start: call agent_radar({ repoPath }) -> agent_dispatch(...) -> agent_wait(...) -> agent_inspect({ targetId, includeDiff: true }) -> agent_manage({ action: "cleanup_worktree", itemId }).`,
                    `Rule count: ${GEMINI_MCP_ORCHESTRATION_PLAYBOOK_LINES.length}`,
                  ].join("\n"),
                },
              },
            ],
          },
        });
        return;
      }
      if (rpc.method === "tools/list") {
        const tools = orchestrationEnabled()
          ? [...MCP_TOOL_DEFINITIONS, ...AGENT_ORCHESTRATION_MCP_TOOL_DEFINITIONS]
          : MCP_TOOL_DEFINITIONS;
        replyJson(200, { jsonrpc: "2.0", id, result: { tools } });
        return;
      }
      if (rpc.method === "tools/call") {
        const toolName = typeof rpc.params?.name === "string" ? rpc.params.name : "";
        const args = (rpc.params?.arguments && typeof rpc.params.arguments === "object"
          ? rpc.params.arguments
          : {}) as Record<string, unknown>;
        const safeArgs = Array.isArray(args) ? {} : args;
        const callId = `mcp-${randomBytes(8).toString("hex")}`;
        const startedAt = Date.now();
        const emitToolCall = (event: GeminiMcpToolCallEvent): void => {
          try {
            this.options.onToolCallEvent?.(event);
          } catch {
            // Observer failures must never affect MCP tool responses.
          }
        };
        const summarizeResult = (toolResult: { isError?: boolean; content?: Array<{ type?: string; text?: string }> }): void => {
          const texts = Array.isArray(toolResult.content)
            ? toolResult.content.flatMap(block => (block && block.type === "text" && typeof block.text === "string" ? [block.text] : []))
            : [];
          const fullText = texts.join("\n");
          const ok = toolResult.isError !== true;
          emitToolCall({
            callId,
            toolName,
            args: safeArgs,
            phase: "finish",
            startedAt,
            completedAt: Date.now(),
            ok,
            preview: fullText.slice(0, 240),
            fullText: fullText.slice(0, 256_000),
            ...(ok ? {} : { error: fullText.slice(0, 512) || "mcp_tool_error" }),
          });
        };
        if (!Array.isArray(args) && isAgentOrchestrationMcpToolName(toolName)) {
          if (!orchestrationEnabled()) {
            replyJson(200, {
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: "Agent orchestration tools are currently disabled on this computer. Enable 'Agent 编排调度' in Orbis Desktop → Gemini MCP to allow organizing and dispatching local coding agents.",
                  },
                ],
              },
            });
            return;
          }
          emitToolCall({ callId, toolName, args: safeArgs, phase: "start", startedAt });
          const reqAbort = new AbortController();
          const onClose = () => {
            if (!res.writableEnded) reqAbort.abort();
          };
          res.once?.("close", onClose);
          try {
            const toolResult = await session.execute(toolName, args, reqAbort.signal);
            summarizeResult(toolResult);
            const enriched = this.attachEphemeralImageUrls(toolResult, origin, authScope);
            replyJson(200, { jsonrpc: "2.0", id, result: enriched });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            emitToolCall({ callId, toolName, args: safeArgs, phase: "finish", startedAt, completedAt: Date.now(), ok: false, error: msg.slice(0, 512) });
            throw err;
          } finally {
            res.off?.("close", onClose);
          }
          return;
        }
        const known = MCP_TOOL_DEFINITIONS.some(tool => tool.name === toolName) && !Array.isArray(args);
        if (known) emitToolCall({ callId, toolName, args: safeArgs, phase: "start", startedAt });
        const reqAbort = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) reqAbort.abort();
        };
        res.once?.("close", onClose);
        try {
          const toolResult = known
            ? await session.execute(toolName, args, reqAbort.signal)
            : { isError: true, content: [{ type: "text" as const, text: "Unknown tool or invalid arguments" }] };
          if (known) summarizeResult(toolResult);
          const enriched = known
            ? this.attachEphemeralImageUrls(toolResult, origin, authScope)
            : toolResult;
          replyJson(200, { jsonrpc: "2.0", id, result: enriched });
        } catch (err) {
          if (known) {
            const msg = err instanceof Error ? err.message : String(err);
            emitToolCall({ callId, toolName, args: safeArgs, phase: "finish", startedAt, completedAt: Date.now(), ok: false, error: msg.slice(0, 512) });
          }
          throw err;
        } finally {
          res.off?.("close", onClose);
        }
        return;
      }

      replyJson(200, {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${String(rpc.method)}` },
      });
      return;
    }

    replyJson(404, { error: "not_found" });
  }
}
