import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, extname, join } from "node:path";
import {
  geminiWebBrowserDescriptor,
  isGeminiWebBrowserKind,
  openChromiumBrowserUrl,
  parseGeminiWebBrowserKind,
  type GeminiWebBrowserKind,
} from "./gemini-web-browser.js";
import { GEMINI_WEB_EXTENSION_VERSION } from "./gemini-web-extension.js";
import { GEMINI_BOUND_URL_RE } from "./gemini-web-store.js";
import type {
  GeminiWebDirectoryBrowseResult,
  GeminiWebMode,
  GeminiWebModelChoice,
  GeminiWebPageContextSnapshot,
  GeminiWebPageContextUpdate,
} from "./gemini-web-types.js";

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;
const GEMINI_CHAT_URL = GEMINI_BOUND_URL_RE;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

type TaskStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "blocked";
export type GeminiWebBridgeReference = {
  readonly idx: number;
  readonly name: string;
  readonly mime: string;
  readonly bytes: Uint8Array;
};
export type GeminiWebBridgeArtifact = {
  readonly kind: "image" | "video" | "file";
  readonly name: string;
  readonly path: string;
  readonly mime: string;
  readonly size: number;
  readonly sha256: string;
};
export type GeminiWebBridgeTaskInput = {
  readonly sessionUuid: string;
  readonly prompt: string;
  readonly workspacePrefix?: string | undefined;
  readonly chatUrl?: string | undefined;
  readonly model?: string | undefined;
  readonly thinking?: string | undefined;
  readonly mode?: "task" | "chat" | undefined;
  readonly mcpHandles?: readonly string[] | undefined;
  readonly inlineMcpHandles?: readonly string[] | undefined;
  readonly refs?: readonly GeminiWebBridgeReference[] | undefined;
  readonly timeoutMs?: number | undefined;
};
export type GeminiWebBridgeTaskResult = {
  readonly id: string;
  readonly status: Exclude<TaskStatus, "queued" | "running">;
  readonly text: string;
  readonly thinkingText: string;
  readonly chatUrl?: string | undefined;
  readonly errorCode?: string | undefined;
  readonly errorMessage?: string | undefined;
  readonly artifacts: readonly GeminiWebBridgeArtifact[];
};
export type GeminiWebBridgeProgress = {
  readonly taskId: string;
  readonly stage: string;
  readonly thinkingText: string;
  readonly responseText: string;
  readonly chatUrl: string;
};
export type GeminiWebPassiveTurn = {
  readonly chatUrl: string;
  readonly userText: string;
  readonly thinkingText: string;
  readonly responseText: string;
};
export type GeminiWebExtensionHeartbeat = {
  readonly at: number;
  readonly activeTabs: number;
  readonly hasGeminiTab: boolean;
  readonly activeChatUrls: readonly string[];
  readonly availableMcps?: readonly string[] | undefined;
  readonly availableModels?: readonly GeminiWebModelChoice[] | undefined;
  readonly blockedReason: string;
  readonly account: string;
  readonly extensionVersion: string;
  readonly browserKind?: GeminiWebBrowserKind | undefined;
};
export type GeminiWebBridgeOptions = {
  readonly stateDir: string;
  readonly port?: number | undefined;
  readonly onHeartbeat?: ((heartbeat: GeminiWebExtensionHeartbeat | undefined) => void) | undefined;
  readonly onProgress?: ((progress: GeminiWebBridgeProgress) => void) | undefined;
  readonly onPassiveTurn?: ((turn: GeminiWebPassiveTurn) => void | Promise<void>) | undefined;
  readonly onGetWebContext?: ((chatUrl: string) => Promise<GeminiWebPageContextSnapshot>) | undefined;
  readonly onUpdateWebContext?: ((update: GeminiWebPageContextUpdate) => Promise<GeminiWebPageContextSnapshot>) | undefined;
  readonly onBrowseDirectory?: ((rawPath: string | undefined) => Promise<GeminiWebDirectoryBrowseResult>) | undefined;
};
export type GeminiWebBridgeTaskHandle = {
  readonly id: string;
  readonly result: Promise<GeminiWebBridgeTaskResult>;
};

type MutableTask = {
  id: string;
  input: GeminiWebBridgeTaskInput;
  status: TaskStatus;
  createdAt: number;
  settledAt?: number | undefined;
  cancelRequested: boolean;
  thinkingText: string;
  responseText: string;
  chatUrl: string;
  artifacts: GeminiWebBridgeArtifact[];
  resolve: (result: GeminiWebBridgeTaskResult) => void;
  result: Promise<GeminiWebBridgeTaskResult>;
  resultResolved: boolean;
  timer: NodeJS.Timeout | undefined;
};
type JsonRecord = Record<string, unknown>;

function object(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function text(value: unknown, maximum: number): string | undefined {
  return typeof value === "string" && value.length <= maximum ? value : undefined;
}
function parseAvailableModels(raw: unknown): GeminiWebModelChoice[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: GeminiWebModelChoice[] = [];
  for (const item of raw) {
    if (!object(item)) continue;
    const value = text(item.value, 64)?.trim().toLowerCase();
    const label = text(item.label, 64)?.trim();
    const description = text(item.description, 160)?.trim();
    if (!value || !label || !/^[a-z0-9._-]+$/u.test(value) || /[\r\n\0]/u.test(label) || seen.has(value)) continue;
    seen.add(value);
    result.push({
      value,
      label,
      ...(description && !/[\r\n\0]/u.test(description) ? { description } : {}),
    });
    if (result.length >= 16) break;
  }
  return result;
}
function safeTokenEqual(candidate: string, expected: string): boolean {
  const left = createHash("sha256").update(candidate, "utf8").digest();
  const right = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(left, right);
}
function safeFileName(value: string): string {
  const cleaned = Array.from(basename(value), ch => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || code === 0x7f || ch === "/" || ch === "\\" || ch === ":" ? "_" : ch;
  }).join("").trim().slice(0, 120);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "artifact";
}
function mimeExtension(mime: string): string {
  const known: Readonly<Record<string, string>> = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif", "image/avif": ".avif",
    "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov",
  };
  return known[mime.toLowerCase()] ?? "";
}
function allowedOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  return /^chrome-extension:\/\/[a-p]{32}$/iu.test(origin);
}
function isLoopbackHost(raw: string | undefined, port: number): boolean {
  if (!raw || raw.length > 255 || /[\s/@\\]/u.test(raw)) return false;
  try {
    const parsed = new URL(`http://${raw}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return false;
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return false;
    return parsed.port === String(port) || port === 80 && parsed.port === "";
  } catch { return false; }
}
async function readBody(req: IncomingMessage, maximum: number): Promise<Buffer> {
  const contentLength = req.headers["content-length"];
  if (typeof contentLength === "string" && Number(contentLength) > maximum) throw new Error("body_too_large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maximum) throw new Error("body_too_large");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}
async function readJson(req: IncomingMessage): Promise<JsonRecord> {
  const bytes = await readBody(req, MAX_JSON_BYTES);
  const parsed: unknown = JSON.parse(bytes.toString("utf8"));
  if (!object(parsed)) throw new Error("invalid_json_object");
  return parsed;
}
function reply(res: ServerResponse, status: number, body: unknown, origin?: string): void {
  if (res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    "cache-control": "no-store",
    ...(origin ? { "access-control-allow-origin": origin, vary: "Origin" } : {}),
  });
  res.end(payload);
}
function renderSetupGuideHtml(requestedBrowser: GeminiWebBrowserKind | undefined): string {
  const initial = geminiWebBrowserDescriptor(requestedBrowser);
  const initialJson = JSON.stringify({
    kind: initial.kind,
    label: initial.label,
    extensionsUrl: initial.extensionsUrl,
    explicit: requestedBrowser !== undefined,
  });
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>连接 Orbis Gemini Web 浏览器扩展</title>
<style>
:root{color-scheme:light dark;--bg:#f4f5f7;--card:#ffffff;--ink:#1b222c;--muted:#5e6878;--line:#dde2ea;--accent:#2f65dc;--accent-ink:#ffffff;--ok-bg:#eaf7ef;--ok-ink:#186a3b;--wait-bg:#fff7e8;--wait-ink:#8a5600;--pill:#eef1f6}
@media(prefers-color-scheme:dark){:root{--bg:#12161d;--card:#1a202b;--ink:#e9eef6;--muted:#9ca8ba;--line:#2b3444;--accent:#4d82f3;--accent-ink:#ffffff;--ok-bg:#143022;--ok-ink:#7be0a3;--wait-bg:#302410;--wait-ink:#f6c26b;--pill:#232b39}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;padding:40px 20px}
.wrap{max-width:620px;margin:0 auto}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:28px;box-shadow:0 10px 30px rgba(0,0,0,.05)}
h1{margin:0 0 6px;font-size:21px;font-weight:650}
.sub{margin:0 0 20px;color:var(--muted);font-size:14px}
.banner{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-radius:12px;font-size:14px;font-weight:600;margin-bottom:20px;background:var(--wait-bg);color:var(--wait-ink)}
.banner.ok{background:var(--ok-bg);color:var(--ok-ink)}
.step{border:1px solid var(--line);border-radius:14px;padding:16px 18px;margin-bottom:14px}
.step-title{font-weight:650;margin-bottom:6px;display:flex;align-items:center;gap:8px}
.num{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:50%;background:var(--accent);color:var(--accent-ink);font-size:12px;font-weight:700;flex-shrink:0}
.step p{margin:0;color:var(--muted);font-size:13.5px}
.row{display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin-top:12px}
code{background:var(--pill);padding:5px 10px;border-radius:8px;font:600 13px ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--ink);user-select:all}
button,a.btn{display:inline-flex;align-items:center;justify-content:center;height:36px;padding:0 15px;border-radius:10px;border:1px solid var(--line);background:var(--pill);color:var(--ink);font:600 13.5px inherit;cursor:pointer;text-decoration:none}
button.primary,a.btn.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
.hint{font-size:12.5px;color:var(--muted);margin-top:14px}
</style>
</head>
<body>
<div class="wrap">
  <main class="card">
    <h1>连接 Orbis Gemini Web 扩展</h1>
    <p class="sub">只需一次本地加载，扩展将自动读取配对配置，无需手动填写端口或密钥。</p>
    <div id="banner" class="banner">
      <span id="statusText">正在等待浏览器扩展加载…</span>
      <a id="openGemini" class="btn primary" href="https://gemini.google.com/app" style="display:none">打开 Gemini 网页</a>
    </div>
    <section class="step">
      <div class="step-title"><span class="num">1</span><span>打开 <span id="browserName">${initial.label}</span> 扩展页并开启「开发者模式」</span></div>
      <p>点击上方浏览器地址栏粘贴（<span id="pasteKey">Ctrl+V</span>）并回车，打开页面右上角的<strong>开发者模式</strong>开关。</p>
      <div class="row">
        <code id="extUrl">${initial.extensionsUrl}</code>
        <button id="copyBtn" type="button">复制扩展页地址</button>
      </div>
    </section>
    <section class="step">
      <div class="step-title"><span class="num">2</span><span>直接拖入已高亮的 <code>chrome-extension</code> 文件夹</span></div>
      <p>在 Orbis Host 点击「定位扩展文件夹」，把文件管理器中已选中的 <code>chrome-extension</code> 文件夹<strong>直接拖进扩展管理页面</strong>即可完成连接。</p>
    </section>
    <p class="hint">若通过「加载已解压的扩展程序」按钮选择，可在 Orbis Host 点击「复制文件夹路径」后直接粘贴到系统文件框地址栏。</p>
  </main>
</div>
<script>
(() => {
  const init = ${initialJson};
  const isMac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
  document.getElementById("pasteKey").textContent = isMac ? "⌘L 后按 ⌘V" : "Ctrl+L 后按 Ctrl+V";
  function applyBrowser(label, url) {
    document.getElementById("browserName").textContent = label;
    document.getElementById("extUrl").textContent = url;
  }
  if (!init.explicit) {
    const ua = navigator.userAgent || "";
    if (/\\bEdg\\//i.test(ua)) applyBrowser("Microsoft Edge", "edge://extensions");
    else if (navigator.brave && typeof navigator.brave.isBrave === "function") {
      Promise.resolve(navigator.brave.isBrave()).then(ok => { if (ok) applyBrowser("Brave", "brave://extensions"); }).catch(() => {});
    }
  }
  const copyBtn = document.getElementById("copyBtn");
  copyBtn.addEventListener("click", async () => {
    const target = document.getElementById("extUrl").textContent || "chrome://extensions";
    try {
      await navigator.clipboard.writeText(target);
      copyBtn.textContent = "已复制";
      setTimeout(() => { copyBtn.textContent = "复制扩展页地址"; }, 1600);
    } catch (_) {}
  });
  async function pollStatus() {
    try {
      const res = await fetch("/api/setup-status", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.connected) {
        const banner = document.getElementById("banner");
        banner.classList.add("ok");
        document.getElementById("statusText").textContent = "浏览器扩展已成功连接 Orbis Host";
        document.getElementById("openGemini").style.display = "inline-flex";
        return;
      }
    } catch (_) {}
    setTimeout(pollStatus, 700);
  }
  void pollStatus();
})();
</script>
</body>
</html>`;
}

function isSafeLoopbackSetupRequest(req: IncomingMessage, port: number): boolean {
  if (req.method !== "GET" || !isLoopbackHost(req.headers.host, port)) return false;
  const origin = req.headers.origin;
  if (
    origin !== undefined &&
    origin !== `http://127.0.0.1:${port}` &&
    origin !== `http://localhost:${port}`
  ) {
    return false;
  }
  const fetchSite = req.headers["sec-fetch-site"];
  if (typeof fetchSite === "string" && fetchSite !== "none" && fetchSite !== "same-origin") {
    return false;
  }
  return true;
}

function resultFor(task: MutableTask, status: GeminiWebBridgeTaskResult["status"], fields: Partial<GeminiWebBridgeTaskResult> = {}): GeminiWebBridgeTaskResult {
  return {
    id: task.id,
    status,
    text: fields.text ?? task.responseText,
    thinkingText: fields.thinkingText ?? task.thinkingText,
    ...(fields.chatUrl ?? task.chatUrl ? { chatUrl: fields.chatUrl ?? task.chatUrl } : {}),
    ...(fields.errorCode ? { errorCode: fields.errorCode } : {}),
    ...(fields.errorMessage ? { errorMessage: fields.errorMessage } : {}),
    artifacts: fields.artifacts ?? task.artifacts,
  };
}

/** A narrow authenticated HTTP bridge available only on IPv4 loopback. */
export class GeminiWebBridge {
  readonly #options: GeminiWebBridgeOptions;
  readonly #tasks = new Map<string, MutableTask>();
  readonly #queue: string[] = [];
  readonly #pendingCancels = new Map<string, number>();
  #server: Server | undefined;
  #token = "";
  #boundPort = 0;
  #heartbeat: GeminiWebExtensionHeartbeat | undefined;
  #hasEverPaired = false;
  #lastPairedBrowser: GeminiWebBrowserKind | undefined;
  #persistedPaired = false;
  #persistedBrowserKind: GeminiWebBrowserKind | undefined;
  #persistBrowserChain: Promise<void> = Promise.resolve();
  #pendingWarmup: { url: string; expiresAt: number } | undefined;
  #stopped = false;

  constructor(options: GeminiWebBridgeOptions) { this.#options = options; }

  get port(): number { return this.#boundPort; }
  get token(): string { return this.#token; }
  get baseUrl(): string { return `http://127.0.0.1:${this.#boundPort}`; }
  get hasEverPaired(): boolean { return this.#hasEverPaired || this.#heartbeat !== undefined; }
  get lastPairedBrowserKind(): GeminiWebBrowserKind | undefined {
    return this.extensionHeartbeat?.browserKind ?? this.#heartbeat?.browserKind ?? this.#lastPairedBrowser;
  }
  get extensionHeartbeat(): GeminiWebExtensionHeartbeat | undefined {
    if (!this.#heartbeat || Date.now() - this.#heartbeat.at > 35_000) return undefined;
    return this.#heartbeat;
  }
  get statusInfo(): { readonly port: number; readonly extensionOnline: boolean; readonly heartbeat?: GeminiWebExtensionHeartbeat | undefined } {
    const heartbeat = this.extensionHeartbeat;
    return { port: this.#boundPort, extensionOnline: heartbeat !== undefined, ...(heartbeat ? { heartbeat } : {}) };
  }

  async start(): Promise<void> {
    if (this.#server) return;
    this.#stopped = false;
    const root = join(this.#options.stateDir, "gemini-web");
    await mkdir(root, { recursive: true, mode: 0o700 });
    await chmod(root, 0o700);
    try {
      const storedBrowser = JSON.parse(await readFile(join(root, "last-browser.json"), "utf8")) as Record<string, unknown>;
      if (storedBrowser && typeof storedBrowser === "object") {
        if (storedBrowser.paired === true) {
          this.#hasEverPaired = true;
          this.#persistedPaired = true;
        }
        const savedKind = typeof storedBrowser.browserKind === "string" ? storedBrowser.browserKind.trim().toLowerCase() : "";
        if (isGeminiWebBrowserKind(savedKind)) {
          this.#lastPairedBrowser = savedKind;
          this.#persistedBrowserKind = savedKind;
          this.#hasEverPaired = true;
          this.#persistedPaired = true;
        }
      }
    } catch {
      // No saved browser pairing yet.
    }
    const tokenPath = join(root, "token.txt");
    try {
      const stored = (await readFile(tokenPath, "utf8")).trim();
      this.#token = /^[a-f0-9]{64}$/iu.test(stored) ? stored : randomBytes(32).toString("hex");
    } catch {
      this.#token = randomBytes(32).toString("hex");
    }
    const temporary = `${tokenPath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${this.#token}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(temporary, 0o600).catch(() => undefined);
    const retryCodes = new Set(["EPERM", "EACCES", "EBUSY"]);
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(temporary, tokenPath);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
          if (!retryCodes.has(code) || attempt >= 4) throw error;
          await new Promise(resolveDelay => setTimeout(resolveDelay, 20 * (attempt + 1)));
        }
      }
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    const requestedPort = this.#options.port ?? (Number(process.env.ORBIS_GEMINI_WEB_PORT) || 0);
    if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) throw new Error("invalid_gemini_web_port");
    const server = createServer((req, res) => { void this.#handle(req, res); });
    server.on("clientError", (_error, socket) => socket.destroy());
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(requestedPort, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch (error) {
      await new Promise<void>(resolve => server.close(() => resolve()));
      throw error;
    }
    const address = server.address();
    if (!address || typeof address === "string") {
      await new Promise<void>(resolve => server.close(() => resolve()));
      throw new Error("gemini_web_bridge_bind_failed");
    }
    this.#boundPort = address.port;
    this.#server = server;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#pendingWarmup = undefined;
    for (const task of this.#tasks.values()) {
      if (task.status === "queued" || task.status === "running") this.#settle(task, "cancelled", { errorCode: "host_stopped", errorMessage: "Gemini Web bridge stopped" });
    }
    this.#pendingCancels.clear();
    const server = this.#server;
    this.#server = undefined;
    this.#boundPort = 0;
    this.#heartbeat = undefined;
    this.#options.onHeartbeat?.(undefined);
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await this.#persistBrowserChain.catch(() => undefined);
  }

  requestTabWarmup(rawUrl = "https://gemini.google.com/app"): void {
    if (this.#stopped) return;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "https:" || parsed.hostname !== "gemini.google.com" || parsed.username || parsed.password) return;
      this.#pendingWarmup = { url: parsed.toString(), expiresAt: Date.now() + 30_000 };
    } catch {
      // Ignore malformed URL.
    }
  }

  #recordPairedBrowser(browserKind: GeminiWebBrowserKind | undefined): void {
    if (this.#stopped) return;
    this.#hasEverPaired = true;
    if (browserKind !== undefined) this.#lastPairedBrowser = browserKind;
    const desiredKind = this.#lastPairedBrowser;
    if (this.#persistedPaired && desiredKind === this.#persistedBrowserKind) return;
    const root = join(this.#options.stateDir, "gemini-web");
    const targetPath = join(root, "last-browser.json");
    this.#persistBrowserChain = this.#persistBrowserChain
      .catch(() => undefined)
      .then(async () => {
        if (this.#stopped) return;
        const currentDesiredKind = this.#lastPairedBrowser;
        if (this.#persistedPaired && currentDesiredKind === this.#persistedBrowserKind) return;
        const payload = JSON.stringify({
          paired: true,
          ...(currentDesiredKind ? { browserKind: currentDesiredKind } : {}),
          updatedAt: Date.now(),
        }) + "\n";
        const temporary = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
        const retryCodes = new Set(["EPERM", "EACCES", "EBUSY"]);
        try {
          await writeFile(temporary, payload, { encoding: "utf8", mode: 0o600 });
          await chmod(temporary, 0o600).catch(() => undefined);
          for (let attempt = 0; ; attempt++) {
            if (this.#stopped) {
              await rm(temporary, { force: true }).catch(() => undefined);
              return;
            }
            try {
              await rename(temporary, targetPath);
              this.#persistedPaired = true;
              this.#persistedBrowserKind = currentDesiredKind;
              break;
            } catch (error) {
              const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
              if (!retryCodes.has(code) || attempt >= 4) throw error;
              await new Promise(resolveDelay => setTimeout(resolveDelay, 20 * (attempt + 1)));
            }
          }
        } catch {
          await rm(temporary, { force: true }).catch(() => undefined);
        }
      });
  }

  createTask(input: GeminiWebBridgeTaskInput): GeminiWebBridgeTaskHandle {
    if (!this.#server || this.#stopped) throw new Error("gemini_web_bridge_not_started");
    if (!UUID.test(input.sessionUuid)) throw new Error("invalid_session_uuid");
    const id = randomUUID();
    let resolveResult!: (result: GeminiWebBridgeTaskResult) => void;
    const result = new Promise<GeminiWebBridgeTaskResult>(resolve => { resolveResult = resolve; });
    const timeoutMs = Number.isSafeInteger(input.timeoutMs) ? Math.min(1_800_000, Math.max(1000, input.timeoutMs!)) : 300_000;
    const normalizedInput = { ...input, timeoutMs };
    const task: MutableTask = {
      id, input: normalizedInput, status: "queued", createdAt: Date.now(), cancelRequested: false,
      thinkingText: "", responseText: "", chatUrl: input.chatUrl ?? "", artifacts: [], resolve: resolveResult, result, resultResolved: false,
      timer: undefined,
    };
    task.timer = setTimeout(() => {
      if (task.status === "queued") {
        this.#settle(task, "failed", { errorCode: "task_timeout", errorMessage: "Gemini Web task timed out before Chrome accepted it" });
      } else if (task.status === "running") {
        task.cancelRequested = true;
        this.#pendingCancels.set(task.id, Date.now() + 15_000);
        this.#settle(task, "failed", { errorCode: "task_timeout", errorMessage: "Gemini Web task timed out" });
      }
    }, timeoutMs);
    task.timer.unref();
    this.#tasks.set(id, task);
    this.#queue.push(id);
    this.#pruneTasks();
    return { id, result };
  }

  cancelTask(id: string): boolean {
    const task = this.#tasks.get(id);
    if (!task || task.status === "completed" || task.status === "failed" || task.status === "cancelled" || task.status === "blocked") return false;
    task.cancelRequested = true;
    if (task.status === "queued") {
      this.#settle(task, "cancelled", { errorCode: "cancelled", errorMessage: "Cancelled before Chrome started" });
    } else {
      this.#pendingCancels.set(task.id, Date.now() + 15_000);
      this.#settle(task, "cancelled", { errorCode: "cancelled", errorMessage: "Cancellation requested" });
    }
    return true;
  }

  findTask(id: string): Readonly<{ status: TaskStatus; cancelRequested: boolean }> | undefined {
    const task = this.#tasks.get(id);
    return task ? { status: task.status, cancelRequested: task.cancelRequested } : undefined;
  }

  #setHeartbeat(value: GeminiWebExtensionHeartbeat): void {
    this.#heartbeat = value;
    this.#options.onHeartbeat?.(value);
  }

  #settle(task: MutableTask, status: GeminiWebBridgeTaskResult["status"], fields: Partial<GeminiWebBridgeTaskResult> = {}): void {
    if (task.status === "completed" || task.status === "failed" || task.status === "cancelled" || task.status === "blocked") return;
    clearTimeout(task.timer);
    task.timer = undefined;
    task.status = status;
    task.settledAt = Date.now();
    if (task.input.refs?.length) {
      task.input = { ...task.input, refs: [] };
    }
    task.responseText = fields.text ?? task.responseText;
    task.thinkingText = fields.thinkingText ?? task.thinkingText;
    task.chatUrl = fields.chatUrl ?? task.chatUrl;
    if (fields.artifacts) task.artifacts = [...fields.artifacts];
    if (!task.resultResolved) {
      task.resultResolved = true;
      task.resolve(resultFor(task, status, fields));
    }
    this.#pruneTasks();
  }

  #pruneTasks(now = Date.now()): void {
    for (const [cancelId, expiresAt] of this.#pendingCancels) {
      if (expiresAt <= now) this.#pendingCancels.delete(cancelId);
    }
    const settled: MutableTask[] = [];
    for (const [id, item] of this.#tasks) {
      if (item.status === "queued" || item.status === "running") continue;
      if (item.settledAt !== undefined && now - item.settledAt > 5 * 60_000 && !this.#pendingCancels.has(id)) {
        this.#tasks.delete(id);
      } else {
        settled.push(item);
      }
    }
    if (settled.length > 128) {
      settled.sort((a, b) => (a.settledAt ?? a.createdAt) - (b.settledAt ?? b.createdAt));
      for (const stale of settled.slice(0, settled.length - 128)) {
        if (!this.#pendingCancels.has(stale.id)) this.#tasks.delete(stale.id);
      }
    }
  }

  #auth(req: IncomingMessage, res: ServerResponse): string | undefined {
    const originValue = req.headers.origin;
    const origin = typeof originValue === "string" ? originValue : undefined;
    if (!isLoopbackHost(req.headers.host, this.#boundPort) || !allowedOrigin(origin)) {
      req.socket.destroy();
      return undefined;
    }
    if (req.method === "OPTIONS") {
      const requestedMethod = req.headers["access-control-request-method"];
      const requestedHeaders = String(req.headers["access-control-request-headers"] ?? "").toLowerCase().split(",").map(value => value.trim()).filter(Boolean);
      const allowedHeaders = new Set(["content-type", "x-bridge-token"]);
      if (!origin || requestedMethod !== "GET" && requestedMethod !== "POST" || requestedHeaders.some(value => !allowedHeaders.has(value))) {
        req.socket.destroy();
        return undefined;
      }
      res.writeHead(204, {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "Content-Type, X-Bridge-Token",
        "access-control-max-age": "600",
        "cache-control": "no-store",
        vary: "Origin",
      });
      res.end();
      return undefined;
    }
    const supplied = req.headers["x-bridge-token"];
    if (typeof supplied !== "string" || supplied.length > 512 || !safeTokenEqual(supplied, this.#token)) {
      req.socket.destroy();
      return undefined;
    }
    return origin;
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? "/";
    if (rawUrl.length <= 4096) {
      let parsedPublic: URL | undefined;
      try {
        parsedPublic = new URL(rawUrl, this.baseUrl);
      } catch {
        parsedPublic = undefined;
      }
      if (
        parsedPublic &&
        !parsedPublic.username &&
        !parsedPublic.password &&
        parsedPublic.hostname === "127.0.0.1" &&
        (parsedPublic.pathname === "/setup" || parsedPublic.pathname === "/api/setup-status")
      ) {
        if (!isSafeLoopbackSetupRequest(req, this.#boundPort)) {
          req.socket.destroy();
          return;
        }
        if (parsedPublic.pathname === "/setup") {
          const browserParam = (parsedPublic.searchParams.get("browser") ?? "").trim().toLowerCase();
          const requestedBrowser = isGeminiWebBrowserKind(browserParam) ? browserParam : undefined;
          const html = renderSetupGuideHtml(requestedBrowser);
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "content-length": String(Buffer.byteLength(html)),
            "cache-control": "no-store",
            "x-frame-options": "DENY",
            "cross-origin-resource-policy": "same-origin",
            "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          });
          res.end(html);
          return;
        }
        const hb = this.extensionHeartbeat;
        const payload = JSON.stringify({
          ok: true,
          connected: hb !== undefined,
          hasGeminiTab: hb?.hasGeminiTab === true,
          browserKind: hb?.browserKind ?? null,
        });
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-length": String(Buffer.byteLength(payload)),
          "cache-control": "no-store",
          "x-frame-options": "DENY",
          "cross-origin-resource-policy": "same-origin",
        });
        res.end(payload);
        return;
      }
    }
    const origin = this.#auth(req, res);
    if (req.socket.destroyed || req.method === "OPTIONS") return;
    try {
      if (rawUrl.length > 4096) { reply(res, 414, { error: "url_too_long" }, origin); return; }
      const url = new URL(rawUrl, this.baseUrl);
      if (url.username || url.password || url.hostname !== "127.0.0.1") { req.socket.destroy(); return; }
      if (req.method === "GET" && url.pathname === "/api/status") {
        reply(res, 200, {
          ok: true,
          service: "gemini-web-bridge",
          port: this.#boundPort,
          extensionOnline: this.extensionHeartbeat !== undefined,
          expectedExtensionVersion: GEMINI_WEB_EXTENSION_VERSION,
        }, origin);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/ext/context") {
        if (!this.#options.onGetWebContext) {
          reply(res, 501, { error: "context_unavailable" }, origin);
          return;
        }
        const rawChatUrl = text(url.searchParams.get("chatUrl") ?? "", 4096) ?? "";
        const snapshot = await this.#options.onGetWebContext(rawChatUrl);
        reply(res, 200, { ok: true, context: snapshot }, origin);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/ext/context") {
        if (!this.#options.onUpdateWebContext) {
          reply(res, 501, { error: "context_unavailable" }, origin);
          return;
        }
        const body = await readJson(req);
        const chatUrl = text(body.chatUrl, 4096);
        const cwd = text(body.cwd, 4096);
        const rawMode = body.mode;
        const mode: GeminiWebMode | undefined = rawMode === "task" || rawMode === "chat" ? rawMode : undefined;
        if (rawMode !== undefined && mode === undefined) {
          reply(res, 400, { error: "invalid_mode" }, origin);
          return;
        }
        const mcpAttachment = text(body.mcpAttachment, 512);
        const sessionId = text(body.sessionId, 128);
        const title = text(body.title, 256);
        const createNewInCwd = typeof body.createNewInCwd === "boolean" ? body.createNewInCwd : undefined;
        const archived = typeof body.archived === "boolean" ? body.archived : undefined;
        const snapshot = await this.#options.onUpdateWebContext({
          ...(chatUrl !== undefined ? { chatUrl } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(mode !== undefined ? { mode } : {}),
          ...(mcpAttachment !== undefined ? { mcpAttachment } : {}),
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(createNewInCwd !== undefined ? { createNewInCwd } : {}),
          ...(archived !== undefined ? { archived } : {}),
        });
        reply(res, 200, { ok: true, context: snapshot }, origin);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/ext/browse") {
        if (!this.#options.onBrowseDirectory) {
          reply(res, 501, { error: "browse_unavailable" }, origin);
          return;
        }
        const rawPath = text(url.searchParams.get("path") ?? "", 4096) || undefined;
        const listing = await this.#options.onBrowseDirectory(rawPath);
        reply(res, 200, { ok: true, browse: listing }, origin);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/ext/poll") {
        const body = await readJson(req);
        const activeTabs = Number.isInteger(body.activeTabs) && Number(body.activeTabs) >= 0 && Number(body.activeTabs) <= 1000 ? Number(body.activeTabs) : 0;
        const hasGeminiTab = body.hasGeminiTab === true;
        const activeChatUrls = Array.isArray(body.activeChatUrls)
          ? body.activeChatUrls.filter((item): item is string => typeof item === "string" && item.length <= 4096 && /^https:\/\/gemini\.google\.com\//u.test(item)).slice(0, 100)
          : [];
        const parsedMcps = Array.isArray(body.availableMcps)
          ? [...new Set(body.availableMcps
              .filter((item): item is string => typeof item === "string")
              .map(item => item.replace(/^@+/u, "").trim())
              .filter(item => item.length > 0 && item.length <= 128 && !/[\r\n\0]/u.test(item)))].slice(0, 32)
          : [];
        const availableMcps = parsedMcps.length > 0 || body.authoritativeMcps === true
          ? parsedMcps
          : (this.#heartbeat?.availableMcps ?? []);
        const parsedModels = parseAvailableModels(body.availableModels);
        const availableModels = parsedModels.length > 0 ? parsedModels : (this.#heartbeat?.availableModels ?? []);
        const userAgent = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined;
        const browserKind = parseGeminiWebBrowserKind(body.browserKind, userAgent) ?? this.#heartbeat?.browserKind;
        const heartbeat: GeminiWebExtensionHeartbeat = {
          at: Date.now(), activeTabs, hasGeminiTab, activeChatUrls, availableMcps,
          ...(availableModels.length > 0 ? { availableModels } : {}),
          ...(browserKind ? { browserKind } : {}),
          blockedReason: text(body.blockedReason, 128) ?? "", account: text(body.account, 256) ?? "",
          extensionVersion: text(body.extensionVersion, 64) ?? "",
        };
        this.#setHeartbeat(heartbeat);
        this.#recordPairedBrowser(browserKind);
        let task: MutableTask | undefined;
        while (this.#queue.length > 0 && !task) {
          const id = this.#queue.shift();
          const queued = id ? this.#tasks.get(id) : undefined;
          if (queued?.status === "queued" && !queued.cancelRequested) task = queued;
        }
        if (task) {
          this.#pendingWarmup = undefined;
          task.status = "running";
          clearTimeout(task.timer);
          const runningGraceMs = Math.min(15_000, Math.max(1_000, Math.floor((task.input.timeoutMs ?? 300_000) * 0.5)));
          task.timer = setTimeout(() => {
            if (task.status === "running") {
              task.cancelRequested = true;
              this.#pendingCancels.set(task.id, Date.now() + 15_000);
              this.#settle(task, "failed", { errorCode: "task_timeout", errorMessage: "Gemini Web task timed out" });
            }
          }, (task.input.timeoutMs ?? 300_000) + runningGraceMs);
          task.timer.unref();
        }
        let warmupUrl: string | undefined;
        if (hasGeminiTab) {
          this.#pendingWarmup = undefined;
        } else if (!task && !heartbeat.blockedReason && this.#pendingWarmup) {
          if (Date.now() <= this.#pendingWarmup.expiresAt) {
            warmupUrl = this.#pendingWarmup.url;
          }
          this.#pendingWarmup = undefined;
        }
        this.#pruneTasks();
        const cancelTaskIds = [...new Set([
          ...[...this.#tasks.values()].filter(item => item.cancelRequested && item.status === "running").map(item => item.id),
          ...this.#pendingCancels.keys(),
        ])].slice(0, 64);
        reply(res, 200, {
          task: task ? {
            id: task.id, sessionUuid: task.input.sessionUuid, prompt: task.input.prompt,
            workspacePrefix: task.input.workspacePrefix ?? "", chatUrl: task.input.chatUrl ?? "",
            model: task.input.model ?? "auto", thinking: task.input.thinking ?? "auto",
            mode: task.input.mode === "chat" ? "chat" : "task",
            mcpHandles: [...(task.input.mcpHandles ?? [])],
            inlineMcpHandles: [...(task.input.inlineMcpHandles ?? [])],
            timeoutMs: task.input.timeoutMs ?? 300_000,
            refs: (task.input.refs ?? []).map(ref => ({ idx: ref.idx, name: ref.name, mime: ref.mime })),
          } : null,
          cancelTaskIds,
          expectedExtensionVersion: GEMINI_WEB_EXTENSION_VERSION,
          ...(warmupUrl ? { warmupUrl } : {}),
        }, origin);
        return;
      }
      const taskRoute = /^\/api\/ext\/tasks\/([^/]+)(?:\/(progress|finish|artifact)|\/ref\/([^/]+))?$/u.exec(url.pathname);
      if (taskRoute && req.method === "GET" && taskRoute[3] !== undefined) {
        const id = decodeURIComponent(taskRoute[1]!);
        const index = Number(decodeURIComponent(taskRoute[3]!));
        const task = this.#tasks.get(id);
        const ref = task?.input.refs?.find(item => item.idx === index);
        if (!task || (task.status !== "running" && task.status !== "queued") || !Number.isSafeInteger(index) || index < 0 || !ref) {
          reply(res, 404, { error: "reference_not_found" }, origin);
          return;
        }
        res.writeHead(200, {
          "content-type": ref.mime,
          "content-length": String(ref.bytes.byteLength),
          "content-disposition": `attachment; filename="${safeFileName(ref.name)}"`,
          "cache-control": "no-store",
          ...(origin ? { "access-control-allow-origin": origin, vary: "Origin" } : {}),
        });
        res.end(Buffer.from(ref.bytes));
        return;
      }
      if (taskRoute && req.method === "POST") {
        const id = decodeURIComponent(taskRoute[1]!);
        const task = this.#tasks.get(id);
        if (!UUID.test(id) || !task) { reply(res, 404, { error: "task_not_found" }, origin); return; }
        const action = taskRoute[2];
        if (action === "progress") {
          const body = await readJson(req);
          if (this.#heartbeat) this.#heartbeat = { ...this.#heartbeat, at: Date.now() };
          if (task.status !== "running") {
            reply(res, 200, { ok: false, error: "task_not_running", cancelRequested: task.cancelRequested }, origin);
            return;
          }
          const stage = text(body.stage, 128);
          const thinkingText = text(body.thinkingText, 500_000);
          const responseText = text(body.responseText, 500_000);
          const chatUrl = text(body.chatUrl, 4096);
          if (!stage || thinkingText === undefined || responseText === undefined || chatUrl === undefined || chatUrl && !GEMINI_CHAT_URL.test(chatUrl)) {
            reply(res, 400, { error: "invalid_progress" }, origin);
            return;
          }
          task.thinkingText = thinkingText;
          task.responseText = responseText;
          if (chatUrl) task.chatUrl = chatUrl;
          this.#options.onProgress?.({ taskId: task.id, stage, thinkingText, responseText, chatUrl: task.chatUrl });
          reply(res, 200, { ok: true, cancelRequested: task.cancelRequested }, origin);
          return;
        }
        if (action === "finish") {
          const body = await readJson(req);
          this.#pendingCancels.delete(task.id);
          if (task.status !== "running") { reply(res, 200, { ok: true, alreadySettled: true }, origin); return; }
          const status = body.status;
          if (status !== "completed" && status !== "failed" && status !== "cancelled" && status !== "blocked") {
            reply(res, 400, { error: "invalid_finish_status" }, origin);
            return;
          }
          const responseText = text(body.text, 500_000);
          const thinkingText = text(body.thinkingText, 500_000);
          const chatUrl = text(body.chatUrl, 4096);
          const errorCode = text(body.errorCode, 128);
          const errorMessage = text(body.errorMessage, 2000);
          if (responseText === undefined || thinkingText === undefined || chatUrl === undefined || chatUrl && !GEMINI_CHAT_URL.test(chatUrl) ||
              body.artifacts !== undefined && !Array.isArray(body.artifacts)) {
            reply(res, 400, { error: "invalid_finish" }, origin);
            return;
          }
          if (chatUrl) task.chatUrl = chatUrl;
          this.#settle(task, status, {
            text: responseText, thinkingText, chatUrl: task.chatUrl,
            ...(errorCode ? { errorCode } : {}), ...(errorMessage ? { errorMessage } : {}), artifacts: task.artifacts,
          });
          reply(res, 200, { ok: true }, origin);
          return;
        }
        if (action === "artifact") {
          if (task.status !== "running") { reply(res, 409, { error: "task_not_running" }, origin); return; }
          const idx = Number(url.searchParams.get("idx"));
          const kindValue = url.searchParams.get("kind");
          const mime = url.searchParams.get("mime") ?? "application/octet-stream";
          const fileName = safeFileName(url.searchParams.get("name") ?? "artifact");
          if (!Number.isSafeInteger(idx) || idx < 0 || idx > 255 || (kindValue !== "image" && kindValue !== "video" && kindValue !== "file") || mime.length > 128 || /[\r\n]/u.test(mime)) {
            reply(res, 400, { error: "invalid_artifact_metadata" }, origin);
            return;
          }
          const body = await readBody(req, MAX_ARTIFACT_BYTES);
          if (body.length === 0) { reply(res, 400, { error: "empty_artifact" }, origin); return; }
          const sha256 = createHash("sha256").update(body).digest("hex");
          const artifactsDir = join(this.#options.stateDir, "gemini-web", "artifacts", task.input.sessionUuid);
          await mkdir(artifactsDir, { recursive: true, mode: 0o700 });
          await chmod(artifactsDir, 0o700);
          const extension = mimeExtension(mime) || extname(fileName).slice(0, 12);
          const artifactName = `${String(idx).padStart(3, "0")}-${randomUUID()}-${fileName.slice(0, 80)}${extension && !fileName.toLowerCase().endsWith(extension) ? extension : ""}`;
          const artifactPath = join(artifactsDir, artifactName);
          await writeFile(artifactPath, body, { flag: "wx", mode: 0o600 });
          await chmod(artifactPath, 0o600);
          const artifact: GeminiWebBridgeArtifact = { kind: kindValue, name: fileName, path: artifactPath, mime, size: body.length, sha256 };
          task.artifacts.push(artifact);
          reply(res, 200, { ok: true, artifact }, origin);
          return;
        }
      }
      if (req.method === "POST" && url.pathname === "/api/ext/passive-turn") {
        const body = await readJson(req);
        const chatUrl = text(body.chatUrl, 4096), userText = text(body.userText, 100_000);
        const thinkingText = text(body.thinkingText, 500_000), responseText = text(body.responseText, 500_000);
        if (!chatUrl || !GEMINI_CHAT_URL.test(chatUrl) || !userText?.trim() || thinkingText === undefined || !responseText?.trim()) {
          reply(res, 400, { error: "invalid_passive_turn" }, origin);
          return;
        }
        await this.#options.onPassiveTurn?.({ chatUrl, userText, thinkingText, responseText });
        reply(res, 200, { ok: true }, origin);
        return;
      }
      reply(res, 404, { error: "not_found" }, origin);
    } catch (error) {
      const message = error instanceof Error ? error.message : "bridge_request_failed";
      const status = message === "body_too_large" ? 413 : message === "invalid_json_object" ? 400 : 400;
      reply(res, status, { error: message.slice(0, 256) }, origin);
    }
  }
}

/** Launches a Gemini or local setup URL in the detected or specified Chromium browser without a shell-interpolated URL. */
export async function openChromeTab(
  url: string,
  platformOrOptions:
    | NodeJS.Platform
    | {
        readonly platform?: NodeJS.Platform | undefined;
        readonly browserKind?: GeminiWebBrowserKind | undefined;
        readonly allowLocalSetupUrl?: boolean | undefined;
      } = process.platform,
): Promise<GeminiWebBrowserKind> {
  const options = typeof platformOrOptions === "string"
    ? { platform: platformOrOptions }
    : platformOrOptions;
  return openChromiumBrowserUrl(url, {
    ...(options.browserKind ? { browserKind: options.browserKind } : {}),
    ...(options.allowLocalSetupUrl ? { allowLocalSetupUrl: options.allowLocalSetupUrl } : {}),
    ...(options.platform ? { deps: { platform: options.platform } } : {}),
  });
}
