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
import {
  isGeminiWebExtensionOutdated,
  type GeminiWebApprovedMcpHint,
  type GeminiWebControlSync,
  type GeminiWebDetectedInteraction,
  type GeminiWebDirectoryBrowseResult,
  type GeminiWebInteractionAck,
  type GeminiWebInteractionAction,
  type GeminiWebInteractionOption,
  type GeminiWebInteractionQuestion,
  type GeminiWebMode,
  type GeminiWebModelChoice,
  type GeminiWebPageContextSnapshot,
  type GeminiWebPageContextUpdate,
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
  readonly account?: string | undefined;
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
  readonly interaction?: GeminiWebDetectedInteraction | null | undefined;
  readonly approvedMcp?: GeminiWebApprovedMcpHint | undefined;
};
export type GeminiWebBridgeProgressControl = {
  readonly mcpBusy?: boolean | undefined;
  readonly mode?: GeminiWebMode | undefined;
};
export type GeminiWebPassiveTurn = {
  readonly chatUrl: string;
  readonly userText: string;
  readonly thinkingText: string;
  readonly responseText: string;
  readonly phase?: "progress" | "completed" | "cancelled" | undefined;
  readonly cancelReason?: string | undefined;
  readonly turnKey?: string | undefined;
  readonly liveObserved?: boolean | undefined;
  readonly cwd?: string | undefined;
  readonly mode?: GeminiWebMode | undefined;
  readonly model?: string | undefined;
  readonly modelLabel?: string | undefined;
  readonly account?: string | undefined;
  readonly interaction?: GeminiWebDetectedInteraction | null | undefined;
  readonly approvedMcp?: GeminiWebApprovedMcpHint | undefined;
};
export type GeminiWebPassiveTurnControl = {
  readonly deferCompletion?: boolean | undefined;
  readonly mcpBusy?: boolean | undefined;
  readonly mode?: GeminiWebMode | undefined;
};
export type GeminiWebExtensionHeartbeat = {
  readonly at: number;
  readonly activeTabs: number;
  readonly hasGeminiTab: boolean;
  readonly activeChatUrls: readonly string[];
  readonly availableMcps?: readonly string[] | undefined;
  readonly availableModels?: readonly GeminiWebModelChoice[] | undefined;
  readonly activeModel?: GeminiWebModelChoice | undefined;
  readonly blockedReason: string;
  readonly account: string;
  readonly extensionVersion: string;
  readonly browserKind?: GeminiWebBrowserKind | undefined;
};
export type GeminiWebBridgeOptions = {
  readonly stateDir: string;
  readonly port?: number | undefined;
  readonly onHeartbeat?: ((heartbeat: GeminiWebExtensionHeartbeat | undefined) => void) | undefined;
  readonly onProgress?: ((progress: GeminiWebBridgeProgress) => GeminiWebBridgeProgressControl | void) | undefined;
  readonly onPassiveTurn?: ((turn: GeminiWebPassiveTurn) => GeminiWebPassiveTurnControl | void | Promise<GeminiWebPassiveTurnControl | void>) | undefined;
  readonly onGetWebContext?: ((chatUrl: string) => Promise<GeminiWebPageContextSnapshot>) | undefined;
  readonly onUpdateWebContext?: ((update: GeminiWebPageContextUpdate) => Promise<GeminiWebPageContextSnapshot>) | undefined;
  readonly onDeleteWebChats?: ((chatIds: readonly string[], chatUrl: string, account?: string) => Promise<GeminiWebPageContextSnapshot>) | undefined;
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
  hardDeadlineAt: number;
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
const INTERACTION_CLAIM_LEASE_MS = 3_500;

type PendingInteractionDispatch = {
  action: GeminiWebInteractionAction;
  claimedAt: number;
  settled: boolean;
  resolve: (ack: GeminiWebInteractionAck) => void;
  result: Promise<GeminiWebInteractionAck>;
  timer: NodeJS.Timeout | undefined;
};
type JsonRecord = Record<string, unknown>;

function object(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function text(value: unknown, maximum: number): string | undefined {
  return typeof value === "string" && value.length <= maximum ? value : undefined;
}
function cleanSingleLine(value: unknown, maximum: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\r\n\0]+/gu, " ").replace(/\s+/gu, " ").trim();
  return cleaned && cleaned.length <= maximum ? cleaned : undefined;
}
function cleanMultiLine(value: unknown, maximum: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/\0+/gu, "").trim();
  return cleaned ? cleaned.slice(0, maximum) : undefined;
}
function parseInteractionOptions(raw: unknown): GeminiWebInteractionOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: GeminiWebInteractionOption[] = [];
  for (const item of raw) {
    if (!object(item)) continue;
    const value = cleanSingleLine(item.value, 256);
    const label = cleanSingleLine(item.label, 512);
    const description = cleanMultiLine(item.description, 2000);
    if (!value || !label || seen.has(value)) continue;
    seen.add(value);
    out.push({
      value,
      label,
      ...(description ? { description } : {}),
    });
    if (out.length >= 32) break;
  }
  return out;
}
function parseInteractionQuestions(raw: unknown): GeminiWebInteractionQuestion[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: GeminiWebInteractionQuestion[] = [];
  for (const item of raw) {
    if (!object(item)) continue;
    const id = cleanSingleLine(item.id, 256);
    const question = cleanMultiLine(item.question, 4000);
    const header = cleanSingleLine(item.header, 100);
    if (!id || !question || seen.has(id)) continue;
    const options = parseInteractionOptions(item.options);
    const allowOther = item.allowOther === true;
    const multiSelect = item.multiSelect === true;
    if (options.length === 0 && !allowOther) continue;
    seen.add(id);
    out.push({
      id,
      question,
      options,
      ...(header ? { header } : {}),
      ...(multiSelect ? { multiSelect: true } : {}),
      ...(allowOther ? { allowOther: true } : {}),
    });
    if (out.length >= 16) break;
  }
  return out;
}
function parseDetectedInteraction(raw: unknown): GeminiWebDetectedInteraction | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!object(raw)) return null;
  const fingerprint = cleanSingleLine(raw.fingerprint, 256);
  const title = cleanMultiLine(raw.title, 512);
  const subkind = raw.subkind;
  const kind = raw.kind;
  if (
    !fingerprint ||
    !title ||
    (subkind !== "mcp_tool" && subkind !== "action_confirm" && subkind !== "questionnaire" && subkind !== "input") ||
    (kind !== "confirm" && kind !== "select" && kind !== "multi-select" && kind !== "input" && kind !== "questionnaire")
  ) {
    return null;
  }
  const description = cleanMultiLine(raw.description, 4000);
  const toolName = cleanSingleLine(raw.toolName, 256);
  const argumentSummary = cleanMultiLine(raw.argumentSummary, 4000);
  const confirmLabel = cleanSingleLine(raw.confirmLabel, 128);
  const cancelLabel = cleanSingleLine(raw.cancelLabel, 128);
  const placeholder = cleanSingleLine(raw.placeholder, 256);
  const base: Omit<GeminiWebDetectedInteraction, "options" | "questions" | "minSelections" | "maxSelections"> = {
    fingerprint,
    subkind,
    kind,
    title,
    ...(description ? { description } : {}),
    ...(toolName ? { toolName } : {}),
    ...(argumentSummary ? { argumentSummary } : {}),
    ...(confirmLabel ? { confirmLabel } : {}),
    ...(cancelLabel ? { cancelLabel } : {}),
    ...(placeholder ? { placeholder } : {}),
  };
  if (kind === "confirm" || kind === "input") {
    return base;
  }
  if (kind === "select" || kind === "multi-select") {
    const options = parseInteractionOptions(raw.options);
    if (options.length === 0) return null;
    const minSel = typeof raw.minSelections === "number" && Number.isInteger(raw.minSelections) && raw.minSelections >= 0 ? raw.minSelections : undefined;
    const maxSel = typeof raw.maxSelections === "number" && Number.isInteger(raw.maxSelections) && raw.maxSelections >= 1 ? raw.maxSelections : undefined;
    return {
      ...base,
      options,
      ...(kind === "multi-select" && minSel !== undefined ? { minSelections: minSel } : {}),
      ...(kind === "multi-select" && maxSel !== undefined && (minSel === undefined || maxSel >= minSel) ? { maxSelections: maxSel } : {}),
    };
  }
  const questions = parseInteractionQuestions(raw.questions);
  if (questions.length === 0) return null;
  return { ...base, questions };
}
function parseApprovedMcpHint(raw: unknown): GeminiWebApprovedMcpHint | undefined {
  if (!object(raw)) return undefined;
  const toolName = cleanSingleLine(raw.toolName, 256);
  const argumentSummary = cleanMultiLine(raw.argumentSummary, 4000);
  if (!toolName && !argumentSummary) return undefined;
  return {
    ...(toolName ? { toolName } : {}),
    ...(argumentSummary ? { argumentSummary } : {}),
  };
}
function parseModelChoice(item: unknown): GeminiWebModelChoice | undefined {
  if (!object(item)) return undefined;
  const value = text(item.value, 64)?.trim().toLowerCase();
  const label = text(item.label, 64)?.trim();
  const description = text(item.description, 160)?.trim();
  if (!value || !label || !/^[a-z0-9._-]+$/u.test(value) || /[\r\n\0]/u.test(label)) return undefined;
  return {
    value,
    label,
    ...(description && !/[\r\n\0]/u.test(description) ? { description } : {}),
  };
}
function parseAvailableModels(raw: unknown): GeminiWebModelChoice[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: GeminiWebModelChoice[] = [];
  for (const item of raw) {
    const parsed = parseModelChoice(item);
    if (!parsed || seen.has(parsed.value)) continue;
    seen.add(parsed.value);
    result.push(parsed);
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
function renderSetupGuideHtml(
  requestedBrowser: GeminiWebBrowserKind | undefined,
  updateRequested = false,
): string {
  const initial = geminiWebBrowserDescriptor(requestedBrowser);
  const initialJson = JSON.stringify({
    kind: initial.kind,
    label: initial.label,
    extensionsUrl: initial.extensionsUrl,
    explicit: requestedBrowser !== undefined,
    updateRequested,
    expectedVersion: GEMINI_WEB_EXTENSION_VERSION,
  });
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Gemini Web 接入指南 · Orbis</title>
<style>
:root{color-scheme:light dark;--bg:#f4f5f7;--card:#ffffff;--tile:#f8f9fb;--ink:#1b222c;--muted:#5e6878;--line:#dde2ea;--accent:#2f65dc;--accent-soft:rgba(47,101,220,.085);--accent-ink:#ffffff;--ok-bg:#eaf7ef;--ok-ink:#186a3b;--wait-bg:#fff7e8;--wait-ink:#8a5600;--warn-line:#f0c472;--pill:#eef1f6}
@media(prefers-color-scheme:dark){:root{--bg:#12161d;--card:#1a202b;--tile:#202736;--ink:#e9eef6;--muted:#9ca8ba;--line:#2b3444;--accent:#4d82f3;--accent-soft:rgba(77,130,243,.14);--accent-ink:#ffffff;--ok-bg:#143022;--ok-ink:#7be0a3;--wait-bg:#302410;--wait-ink:#f6c26b;--warn-line:#6e4e18;--pill:#232b39}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14.5px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;padding:36px 20px}
.wrap{max-width:780px;margin:0 auto}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:28px;box-shadow:0 10px 30px rgba(0,0,0,.05)}
h1{margin:0 0 4px;font-size:21px;font-weight:650}
.sub{margin:0 0 18px;color:var(--muted);font-size:13.5px}
.banner{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-radius:12px;font-size:14px;font-weight:600;margin-bottom:18px;background:var(--wait-bg);color:var(--wait-ink)}
.banner.ok{background:var(--ok-bg);color:var(--ok-ink)}
.prereqs{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:16px}
.prereqs-label{font-size:12.5px;font-weight:650;color:var(--muted);margin-right:4px}
.chip{display:inline-flex;align-items:center;height:26px;padding:0 12px;border-radius:999px;background:var(--pill);border:1px solid var(--line);font-size:12px;color:var(--ink)}
.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
@media(max-width:640px){.grid{grid-template-columns:1fr}}
.step{background:var(--tile);border:1px solid var(--line);border-radius:14px;padding:15px 16px;display:flex;flex-direction:column;gap:8px}
.step.callout{background:var(--wait-bg);border-color:var(--warn-line)}
.step-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px}
.step-title{font-weight:650;display:flex;align-items:center;gap:8px;font-size:14.5px}
.num{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:50%;background:var(--accent-soft);color:var(--accent);font-size:12px;font-weight:700;flex-shrink:0}
.path-pill{background:var(--accent-soft);color:var(--accent);border-radius:8px;padding:6px 10px;font-size:12.5px;font-weight:600;line-height:1.45}
.dev-pill{display:inline-flex;align-items:center;gap:7px;background:var(--card);border:1px solid var(--warn-line);border-radius:999px;padding:3px 10px;font-size:12px;font-weight:650;color:var(--ink)}
.dev-switch{display:inline-flex;align-items:center;justify-content:flex-end;width:26px;height:14px;border-radius:999px;background:var(--accent);padding:2px}
.dev-switch i{display:block;width:10px;height:10px;border-radius:50%;background:#fff}
.step p{margin:0;color:var(--muted);font-size:12.5px;line-height:1.45}
.step.callout p{color:var(--ink)}
.row{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:2px}
code{background:var(--pill);padding:4px 9px;border-radius:7px;font:600 12.5px ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--ink);user-select:all}
button,a.btn{display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 13px;border-radius:9px;border:1px solid var(--line);background:var(--card);color:var(--ink);font:600 12.5px inherit;cursor:pointer;text-decoration:none}
button.primary,a.btn.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
.divider{height:1px;background:var(--line);margin:18px 0 14px}
.footer-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}
@media(max-width:640px){.footer-grid{grid-template-columns:1fr}}
.foot-item strong{display:block;font-size:12.5px;margin-bottom:3px}
.foot-item span{display:block;font-size:12px;color:var(--muted);line-height:1.45}
</style>
</head>
<body>
<div class="wrap">
  <main class="card">
    <h1>Gemini Web 接入指南</h1>
    <p class="sub">4 步完成本地浏览器扩展连接，扩展自动读取配对配置，无需手动填写端口或密钥。</p>
    <div id="banner" class="banner">
      <span id="statusText">正在等待浏览器扩展加载…</span>
      <a id="openGemini" class="btn primary" href="https://gemini.google.com/app" style="display:none">打开 Gemini 网页</a>
    </div>
    <div class="prereqs">
      <span class="prereqs-label">前置条件</span>
      <span class="chip">Chrome / Edge 浏览器</span>
      <span class="chip" id="prereqDevMode">${initial.kind === "edge" ? "开启开发人员模式" : "开启右上角开发者模式"}</span>
      <span class="chip">直接拖入整个文件夹</span>
      <span class="chip">已登录 Google 账号</span>
    </div>
    <div class="grid">
      <section class="step">
        <div class="step-title"><span class="num">1</span><span>打开 <span id="browserName">${initial.label}</span> 扩展页</span></div>
        <div class="path-pill">顶部地址栏粘贴（<span id="pasteKey">Ctrl+V</span>）→ 回车进入扩展管理页</div>
        <div class="row">
          <code id="extUrl">${initial.extensionsUrl}</code>
          <button id="copyBtn" type="button">复制扩展页地址</button>
        </div>
        <p>由于浏览器安全限制无法由网页直接跳转内部设置页，粘贴回车即可打开。</p>
      </section>
      <section class="step callout">
        <div class="step-head">
          <div class="step-title"><span class="num">2</span><span id="devModeTitle">${initial.kind === "edge" ? "开启「开发人员模式」开关" : "开启右上角「开发者模式」"}</span></div>
          <span class="dev-pill"><span id="devPillText">${initial.kind === "edge" ? "开发人员模式" : "右上角 · 开发者模式"}</span><span class="dev-switch"><i></i></span></span>
        </div>
        <div class="path-pill" id="devPathPill">${initial.kind === "edge" ? "扩展页右上角（或左侧栏）→ 打开「开发人员模式」开关" : "扩展管理页右上角 → 打开「开发者模式」开关"}</div>
        <p><strong>必开：未开启此开关时，拖入文件夹不会安装扩展</strong>（只会当成普通目录打开）。开启后页面左上角会出现「加载已解压的扩展程序」。</p>
      </section>
      <section class="step">
        <div class="step-title"><span class="num">3</span><span>拖入已高亮的扩展文件夹</span></div>
        <div class="path-pill">Orbis Host 点「定位扩展文件夹」→ 将 <code>chrome-extension</code> 整个拖入扩展页</div>
        <p>无需双击点进目录内部；也可点击页面左上角「加载已解压的扩展程序」后粘贴已复制的文件夹路径。</p>
      </section>
      <section class="step">
        <div class="step-title"><span class="num">4</span><span>自动回连并在手机 / 工作台对话</span></div>
        <div class="path-pill">状态自动变为「桥已就绪 / 已连接」→ 手机或工作台直接发起会话</div>
        <p>连接成功后上方横幅将自动变绿；后续新建或恢复会话时，后台将自动无感唤醒浏览器标签页。</p>
      </section>
    </div>
    <div class="divider"></div>
    <div class="footer-grid">
      <div class="foot-item"><strong>本机回环隔离</strong><span>仅监听 127.0.0.1 随机端口与本地密钥，公网与局域网均无法访问。</span></div>
      <div class="foot-item"><strong>无感热更新</strong><span>Host 升级扩展文件后后台自动重载，无需重新拖拽或重填配置。</span></div>
      <div class="foot-item"><strong>起会话自动唤醒</strong><span>记住已配对浏览器，新建或恢复会话时后台自动预热标签页。</span></div>
    </div>
  </main>
</div>
<script>
(() => {
  const init = ${initialJson};
  const isMac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
  document.getElementById("pasteKey").textContent = isMac ? "⌘L 后按 ⌘V" : "Ctrl+L 后按 Ctrl+V";
  function applyBrowser(kind, label, url) {
    document.getElementById("browserName").textContent = label;
    document.getElementById("extUrl").textContent = url;
    const isEdge = kind === "edge";
    document.getElementById("devModeTitle").textContent = isEdge
      ? "开启「开发人员模式」开关"
      : "开启右上角「开发者模式」";
    document.getElementById("devPillText").textContent = isEdge ? "开发人员模式" : "右上角 · 开发者模式";
    document.getElementById("devPathPill").textContent = isEdge
      ? "扩展页右上角（或左侧栏）→ 打开「开发人员模式」开关"
      : "扩展管理页右上角 → 打开「开发者模式」开关";
    document.getElementById("prereqDevMode").textContent = isEdge ? "开启开发人员模式" : "开启右上角开发者模式";
  }
  if (!init.explicit) {
    const ua = navigator.userAgent || "";
    if (/\\bEdg\\//i.test(ua)) applyBrowser("edge", "Microsoft Edge", "edge://extensions");
    else if (navigator.brave && typeof navigator.brave.isBrave === "function") {
      Promise.resolve(navigator.brave.isBrave()).then(ok => { if (ok) applyBrowser("brave", "Brave", "brave://extensions"); }).catch(() => {});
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
      const banner = document.getElementById("banner");
      const statusEl = document.getElementById("statusText");
      const extUrl = document.getElementById("extUrl").textContent || "chrome://extensions";
      if (data && data.connected && data.extensionOutdated) {
        banner.classList.remove("ok");
        statusEl.textContent = "检测到旧版浏览器扩展（v" + (data.extensionVersion || "?") + " → v" + (data.expectedExtensionVersion || init.expectedVersion) + "）：正在自动更新，若未自动刷新请打开 " + extUrl + " 点击刷新图标（⟳）";
        document.getElementById("openGemini").style.display = "none";
      } else if (data && data.connected) {
        banner.classList.add("ok");
        const verSuffix = data.extensionVersion ? "（v" + data.extensionVersion + "）" : "";
        statusEl.textContent = "浏览器扩展已成功连接 Orbis Host" + verSuffix;
        document.getElementById("openGemini").style.display = "inline-flex";
        return;
      } else if (init.updateRequested) {
        statusEl.textContent = "正在唤醒浏览器并更新扩展至 v" + init.expectedVersion + "（也可打开 " + extUrl + " 点击刷新图标 ⟳）…";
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
    ...(fields.account ? { account: fields.account } : {}),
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
  readonly #controlSyncQueue: GeminiWebControlSync[] = [];
  readonly #interactionDispatches = new Map<string, PendingInteractionDispatch>();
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
  #pendingForceReloadUntil = 0;
  #contextRevision = 1;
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
    this.#pendingForceReloadUntil = 0;
    for (const task of this.#tasks.values()) {
      if (task.status === "queued" || task.status === "running") this.#settle(task, "cancelled", { errorCode: "host_stopped", errorMessage: "Gemini Web bridge stopped" });
    }
    for (const item of this.#interactionDispatches.values()) {
      this.#settleInteractionDispatch(item, { actionId: item.action.actionId, ok: false, error: "host_stopped" });
    }
    this.#interactionDispatches.clear();
    this.#pendingCancels.clear();
    this.#controlSyncQueue.length = 0;
    const server = this.#server;
    this.#server = undefined;
    this.#boundPort = 0;
    this.#heartbeat = undefined;
    this.#options.onHeartbeat?.(undefined);
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await this.#persistBrowserChain.catch(() => undefined);
  }

  get contextRevision(): number { return this.#contextRevision; }

  bumpContextRevision(): number {
    this.#contextRevision += 1;
    return this.#contextRevision;
  }

  requestExtensionReload(): void {
    if (this.#stopped) return;
    this.#pendingForceReloadUntil = Date.now() + 30_000;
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
    const now = Date.now();
    const hardCeilingMs = Math.max(timeoutMs * 6, 3_600_000);
    const task: MutableTask = {
      id, input: normalizedInput, status: "queued", createdAt: now, hardDeadlineAt: now + hardCeilingMs, cancelRequested: false,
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
    for (let i = this.#controlSyncQueue.length - 1; i >= 0; i--) {
      const sync = this.#controlSyncQueue[i]!;
      if (sync.sessionUuid === input.sessionUuid && !sync.stopPassive) {
        this.#controlSyncQueue.splice(i, 1);
      }
    }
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

  touchTask(id: string): void {
    const task = this.#tasks.get(id);
    if (!task || task.status !== "running" || task.cancelRequested) return;
    this.#armRunningTaskTimer(task);
  }

  queueInteractionAction(
    input: Omit<GeminiWebInteractionAction, "actionId">,
    timeoutMs = 8_000,
  ): { readonly actionId: string; readonly result: Promise<GeminiWebInteractionAck> } {
    if (!this.#server || this.#stopped) throw new Error("gemini_web_bridge_not_started");
    if (!UUID.test(input.sessionUuid)) throw new Error("invalid_session_uuid");
    const cleanChatUrl = (input.chatUrl ?? "").trim().split("#")[0] ?? "";
    if (cleanChatUrl && !GEMINI_CHAT_URL.test(cleanChatUrl)) throw new Error("invalid_gemini_chat_url");
    for (const existing of [...this.#interactionDispatches.values()]) {
      if (existing.action.sessionUuid === input.sessionUuid || existing.action.requestId === input.requestId) {
        this.#settleInteractionDispatch(existing, { actionId: existing.action.actionId, ok: false, error: "superseded" });
      }
    }
    const actionId = randomUUID();
    const action: GeminiWebInteractionAction = {
      actionId,
      requestId: input.requestId,
      sessionUuid: input.sessionUuid,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      chatUrl: cleanChatUrl,
      fingerprint: input.fingerprint,
      response: input.response,
    };
    let resolveAck!: (ack: GeminiWebInteractionAck) => void;
    const result = new Promise<GeminiWebInteractionAck>(resolve => { resolveAck = resolve; });
    const entry: PendingInteractionDispatch = {
      action,
      claimedAt: 0,
      settled: false,
      resolve: resolveAck,
      result,
      timer: undefined,
    };
    const effectiveTimeout = Math.min(30_000, Math.max(1_000, timeoutMs));
    entry.timer = setTimeout(() => {
      this.#settleInteractionDispatch(entry, { actionId, ok: false, error: "interaction_dispatch_timeout" });
    }, effectiveTimeout);
    entry.timer.unref();
    this.#interactionDispatches.set(actionId, entry);
    return { actionId, result };
  }

  cancelInteractionActionsForSession(sessionUuid: string): void {
    for (const entry of [...this.#interactionDispatches.values()]) {
      if (entry.action.sessionUuid === sessionUuid) {
        this.#settleInteractionDispatch(entry, { actionId: entry.action.actionId, ok: false, error: "cancelled" });
      }
    }
  }

  cancelInteractionActionForRequest(requestId: string): void {
    for (const entry of [...this.#interactionDispatches.values()]) {
      if (entry.action.requestId === requestId) {
        this.#settleInteractionDispatch(entry, { actionId: entry.action.actionId, ok: false, error: "superseded" });
      }
    }
  }

  #isInteractionDispatchClaimed(entry: PendingInteractionDispatch, now = Date.now()): boolean {
    return entry.claimedAt > 0 && now - entry.claimedAt < INTERACTION_CLAIM_LEASE_MS;
  }

  #settleInteractionDispatch(entry: PendingInteractionDispatch, ack: GeminiWebInteractionAck): void {
    if (entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    this.#interactionDispatches.delete(entry.action.actionId);
    entry.resolve(ack);
  }

  #armRunningTaskTimer(task: MutableTask, stage = "generating"): void {
    if (task.status !== "running") return;
    clearTimeout(task.timer);
    const baseTimeoutMs = task.input.timeoutMs ?? 300_000;
    const runningGraceMs = Math.min(15_000, Math.max(1_000, Math.floor(baseTimeoutMs * 0.5)));
    const remainingHardMs = Math.max(1_000, task.hardDeadlineAt - Date.now());
    const wantedMs = stage === "waiting_interaction" || stage === "awaiting_mcp_confirmation"
      ? Math.max(baseTimeoutMs + runningGraceMs, 30 * 60_000)
      : baseTimeoutMs + runningGraceMs;
    const delayMs = Math.min(remainingHardMs, wantedMs);
    task.timer = setTimeout(() => {
      if (task.status === "running") {
        task.cancelRequested = true;
        this.#pendingCancels.set(task.id, Date.now() + 15_000);
        this.#settle(task, "failed", { errorCode: "task_timeout", errorMessage: "Gemini Web task timed out" });
      }
    }, delayMs);
    task.timer.unref();
  }

  queueControlSync(sync: Omit<GeminiWebControlSync, "id">): GeminiWebControlSync | undefined {
    if (!this.#server || this.#stopped) return undefined;
    if (!UUID.test(sync.sessionUuid)) return undefined;
    const cleanChatUrl = (sync.chatUrl ?? "").trim().split("#")[0] ?? "";
    if (cleanChatUrl && !GEMINI_CHAT_URL.test(cleanChatUrl)) return undefined;
    for (let i = this.#controlSyncQueue.length - 1; i >= 0; i--) {
      const existing = this.#controlSyncQueue[i]!;
      if (existing.sessionUuid === sync.sessionUuid || (cleanChatUrl && existing.chatUrl === cleanChatUrl)) {
        if (!existing.stopPassive || sync.stopPassive) {
          this.#controlSyncQueue.splice(i, 1);
        }
      }
    }
    const item: GeminiWebControlSync = {
      id: randomUUID(),
      sessionUuid: sync.sessionUuid,
      chatUrl: cleanChatUrl,
      model: sync.model.trim().toLowerCase() || "auto",
      thinking: sync.thinking.trim().toLowerCase() || "auto",
      mode: sync.mode === "chat" ? "chat" : "task",
      ...(sync.stopPassive ? { stopPassive: true } : {}),
    };
    this.#controlSyncQueue.push(item);
    if (this.#controlSyncQueue.length > 16) {
      this.#controlSyncQueue.splice(0, this.#controlSyncQueue.length - 16);
    }
    return item;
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
    for (const entry of [...this.#interactionDispatches.values()]) {
      if (entry.action.taskId === task.id) {
        this.#settleInteractionDispatch(entry, {
          actionId: entry.action.actionId,
          ok: false,
          error: status === "cancelled" ? "cancelled" : "task_settled",
        });
      }
    }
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
          const updateRequested = parsedPublic.searchParams.get("update") === "1";
          const html = renderSetupGuideHtml(requestedBrowser, updateRequested);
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
        const extensionOutdated = hb
          ? isGeminiWebExtensionOutdated(hb.extensionVersion, GEMINI_WEB_EXTENSION_VERSION)
          : false;
        const payload = JSON.stringify({
          ok: true,
          connected: hb !== undefined,
          hasGeminiTab: hb?.hasGeminiTab === true,
          browserKind: hb?.browserKind ?? null,
          extensionVersion: hb?.extensionVersion || null,
          expectedExtensionVersion: GEMINI_WEB_EXTENSION_VERSION,
          extensionOutdated,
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
        const hb = this.extensionHeartbeat;
        const extensionOutdated = hb
          ? isGeminiWebExtensionOutdated(hb.extensionVersion, GEMINI_WEB_EXTENSION_VERSION)
          : false;
        reply(res, 200, {
          ok: true,
          service: "gemini-web-bridge",
          port: this.#boundPort,
          extensionOnline: hb !== undefined,
          expectedExtensionVersion: GEMINI_WEB_EXTENSION_VERSION,
          ...(hb ? {
            extensionVersion: hb.extensionVersion,
            extensionOutdated,
            activeTabs: hb.activeTabs,
            activeModel: hb.activeModel ?? null,
            availableModels: hb.availableModels ?? [],
            ...(hb.browserKind ? { browserKind: hb.browserKind } : {}),
          } : {}),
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
        const rawModel = text(body.model, 64)?.trim();
        const model = rawModel && !/[\r\n\0]/u.test(rawModel) ? rawModel : undefined;
        const rawModelLabel = text(body.modelLabel, 64)?.trim();
        const modelLabel = rawModelLabel && !/[\r\n\0]/u.test(rawModelLabel) ? rawModelLabel : undefined;
        const mcpAttachment = text(body.mcpAttachment, 512);
        const sessionId = text(body.sessionId, 128);
        const title = text(body.title, 256);
        const createNewInCwd = typeof body.createNewInCwd === "boolean" ? body.createNewInCwd : undefined;
        const archived = typeof body.archived === "boolean" ? body.archived : undefined;
        const account = text(body.account, 256);
        const handoffSessionId = text(body.handoffSessionId, 128);
        const snapshot = await this.#options.onUpdateWebContext({
          ...(chatUrl !== undefined ? { chatUrl } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(mode !== undefined ? { mode } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(modelLabel !== undefined ? { modelLabel } : {}),
          ...(mcpAttachment !== undefined ? { mcpAttachment } : {}),
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(createNewInCwd !== undefined ? { createNewInCwd } : {}),
          ...(archived !== undefined ? { archived } : {}),
          ...(account !== undefined ? { account } : {}),
          ...(handoffSessionId !== undefined ? { handoffSessionId } : {}),
        });
        reply(res, 200, { ok: true, context: snapshot }, origin);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/ext/deleted-chats") {
        if (!this.#options.onDeleteWebChats) {
          reply(res, 501, { error: "delete_sync_unavailable" }, origin);
          return;
        }
        const body = await readJson(req);
        const rawList = Array.isArray(body.chatIds) ? body.chatIds : [];
        const chatIds = [...new Set(
          rawList
            .filter((item): item is string => typeof item === "string")
            .map(item => item.trim())
            .filter(item => item.length > 0 && item.length <= 4096 && !/[\r\n\0]/u.test(item)),
        )].slice(0, 64);
        const chatUrl = text(body.chatUrl ?? "", 4096) ?? "";
        const account = text(body.account, 256);
        const snapshot = await this.#options.onDeleteWebChats(chatIds, chatUrl, account);
        reply(res, 200, { ok: true, context: snapshot, contextRevision: this.#contextRevision }, origin);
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
        const parsedActiveModel = parseModelChoice(body.activeModel);
        const activeModel = parsedActiveModel ?? this.#heartbeat?.activeModel;
        const userAgent = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined;
        const browserKind = parseGeminiWebBrowserKind(body.browserKind, userAgent) ?? this.#heartbeat?.browserKind;
        const heartbeat: GeminiWebExtensionHeartbeat = {
          at: Date.now(), activeTabs, hasGeminiTab, activeChatUrls, availableMcps,
          ...(availableModels.length > 0 ? { availableModels } : {}),
          ...(activeModel ? { activeModel } : {}),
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
          this.#armRunningTaskTimer(task);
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
        const pollNow = Date.now();
        const interactionActions: GeminiWebInteractionAction[] = [];
        for (const entry of this.#interactionDispatches.values()) {
          if (entry.settled || this.#isInteractionDispatchClaimed(entry, pollNow)) continue;
          if (entry.action.taskId) {
            const ownerTask = this.#tasks.get(entry.action.taskId);
            if (ownerTask && ownerTask.status === "running" && !ownerTask.cancelRequested) continue;
          }
          entry.claimedAt = pollNow;
          interactionActions.push(entry.action);
          if (interactionActions.length >= 16) break;
        }
        const controlSync = !task && interactionActions.length === 0 && this.#controlSyncQueue.length > 0
          ? this.#controlSyncQueue.shift()!
          : null;
        let forceReload = false;
        if (!task && this.#pendingForceReloadUntil > Date.now()) {
          forceReload = true;
          this.#pendingForceReloadUntil = 0;
        }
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
          controlSync,
          ...(interactionActions.length > 0 ? { interactionActions } : {}),
          contextRevision: this.#contextRevision,
          expectedExtensionVersion: GEMINI_WEB_EXTENSION_VERSION,
          ...(forceReload ? { forceReload: true } : {}),
          ...(warmupUrl ? { warmupUrl } : {}),
        }, origin);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/ext/interactions/ack") {
        const body = await readJson(req);
        const actionId = text(body.actionId, 128)?.trim() ?? "";
        if (!UUID.test(actionId)) {
          reply(res, 400, { error: "invalid_action_id" }, origin);
          return;
        }
        const entry = this.#interactionDispatches.get(actionId);
        if (!entry) {
          reply(res, 200, { ok: true, alreadySettled: true }, origin);
          return;
        }
        const ok = body.ok === true;
        const applied = body.applied === true;
        const alreadyResolved = body.alreadyResolved === true;
        const error = cleanSingleLine(body.error, 256);
        this.#settleInteractionDispatch(entry, {
          actionId,
          ok,
          ...(applied ? { applied: true } : {}),
          ...(alreadyResolved ? { alreadyResolved: true } : {}),
          ...(error ? { error } : {}),
        });
        reply(res, 200, { ok: true }, origin);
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
          const textAdvanced = thinkingText !== task.thinkingText || responseText !== task.responseText;
          const waitingInteractive = stage === "approving_mcp" || stage === "waiting_interaction" || stage === "awaiting_mcp_confirmation";
          const interaction = parseDetectedInteraction(body.interaction);
          const approvedMcp = parseApprovedMcpHint(body.approvedMcp);
          task.thinkingText = thinkingText;
          task.responseText = responseText;
          if (chatUrl) task.chatUrl = chatUrl;
          const control = this.#options.onProgress?.({
            taskId: task.id,
            stage,
            thinkingText,
            responseText,
            chatUrl: task.chatUrl,
            ...(interaction !== undefined ? { interaction } : {}),
            ...(approvedMcp ? { approvedMcp } : {}),
          });
          if ((textAdvanced || waitingInteractive || interaction !== undefined || control?.mcpBusy === true) && !task.cancelRequested) {
            this.#armRunningTaskTimer(task, stage);
          }
          let interactionAction: GeminiWebInteractionAction | undefined;
          if (!task.cancelRequested) {
            const progressNow = Date.now();
            for (const entry of this.#interactionDispatches.values()) {
              if (entry.settled || this.#isInteractionDispatchClaimed(entry, progressNow)) continue;
              if (entry.action.taskId === task.id || entry.action.sessionUuid === task.input.sessionUuid) {
                entry.claimedAt = progressNow;
                interactionAction = entry.action;
                break;
              }
            }
          }
          reply(res, 200, {
            ok: true,
            cancelRequested: task.cancelRequested,
            ...(control?.mcpBusy ? { mcpBusy: true } : {}),
            ...(control?.mode ? { mode: control.mode } : {}),
            ...(interactionAction ? { interactionAction } : {}),
          }, origin);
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
          const account = text(body.account, 256);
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
            ...(account ? { account } : {}),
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
        const rawPhase = body.phase;
        if (rawPhase !== undefined && rawPhase !== "progress" && rawPhase !== "completed" && rawPhase !== "cancelled") {
          reply(res, 400, { error: "invalid_passive_turn" }, origin);
          return;
        }
        const phase: "progress" | "completed" | "cancelled" =
          rawPhase === "progress" || rawPhase === "cancelled" ? rawPhase : "completed";
        const validResponse = phase === "completed" ? Boolean(responseText?.trim()) : responseText !== undefined;
        if (!chatUrl || !GEMINI_CHAT_URL.test(chatUrl) || !userText?.trim() || thinkingText === undefined || !validResponse) {
          reply(res, 400, { error: "invalid_passive_turn" }, origin);
          return;
        }
        const rawCancelReason = text(body.cancelReason, 256)?.trim();
        const cancelReason = rawCancelReason && !/[\r\n\0]/u.test(rawCancelReason) ? rawCancelReason : undefined;
        const rawTurnKey = text(body.turnKey, 128)?.trim();
        const turnKey = rawTurnKey && !/[\r\n\0]/u.test(rawTurnKey) ? rawTurnKey : undefined;
        const liveObserved = typeof body.liveObserved === "boolean" ? body.liveObserved : undefined;
        const rawCwd = text(body.cwd, 4096)?.trim();
        const cwd = rawCwd && !/[\r\n\0]/u.test(rawCwd) ? rawCwd : undefined;
        const mode: GeminiWebMode | undefined = body.mode === "task" || body.mode === "chat" ? body.mode : undefined;
        const rawModel = text(body.model, 64)?.trim();
        const model = rawModel && !/[\r\n\0]/u.test(rawModel) ? rawModel : undefined;
        const rawModelLabel = text(body.modelLabel, 64)?.trim();
        const modelLabel = rawModelLabel && !/[\r\n\0]/u.test(rawModelLabel) ? rawModelLabel : undefined;
        const account = text(body.account, 256);
        const interaction = phase === "progress" ? parseDetectedInteraction(body.interaction) : null;
        const approvedMcp = parseApprovedMcpHint(body.approvedMcp);
        if (this.#heartbeat) this.#heartbeat = { ...this.#heartbeat, at: Date.now() };
        const passiveControl = await this.#options.onPassiveTurn?.({
          chatUrl,
          userText,
          thinkingText,
          responseText: responseText ?? "",
          phase,
          ...(cancelReason !== undefined ? { cancelReason } : {}),
          ...(turnKey !== undefined ? { turnKey } : {}),
          ...(liveObserved !== undefined ? { liveObserved } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(mode !== undefined ? { mode } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(modelLabel !== undefined ? { modelLabel } : {}),
          ...(account !== undefined ? { account } : {}),
          ...(interaction !== undefined ? { interaction } : {}),
          ...(approvedMcp ? { approvedMcp } : {}),
        });
        reply(res, 200, {
          ok: true,
          ...(passiveControl?.deferCompletion ? { deferCompletion: true } : {}),
          ...(passiveControl?.mcpBusy ? { mcpBusy: true } : {}),
          ...(passiveControl?.mode ? { mode: passiveControl.mode } : {}),
        }, origin);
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
