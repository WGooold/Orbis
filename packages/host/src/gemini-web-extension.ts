import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type GeminiWebExtensionConfig = {
  readonly serverUrl: string;
  readonly token: string;
  readonly updatedAt?: number | undefined;
};

const MANIFEST = {
  manifest_version: 3,
  name: "Orbis Gemini Web Bridge",
  version: "1.0.0",
  description: "Connects an authenticated Gemini Web tab to the local Orbis Host.",
  permissions: ["tabs", "storage", "alarms", "scripting"],
  host_permissions: [
    "https://gemini.google.com/*",
    "https://*.googleusercontent.com/*",
    "https://lh3.google.com/*",
    "http://127.0.0.1/*",
    "http://localhost/*",
  ],
  background: { service_worker: "background.js" },
  content_scripts: [{ matches: ["https://gemini.google.com/*"], js: ["content.js"], run_at: "document_idle" }],
  options_page: "options.html",
} as const;

const BACKGROUND_JS = String.raw`
const GEMINI_PATTERN = "https://gemini.google.com/*";
const APP_URL = "https://gemini.google.com/app";
const ALARM = "orbis-gemini-poll";
let activeTaskId = null;
let activeTabId = null;
let cancelIds = new Set();
let lastPageState = { blockedReason: "", account: "", availableMcps: [] };
let pollBusy = false;
let pollTimer = null;

async function readBundledConfig() {
  try {
    const response = await fetch(chrome.runtime.getURL("bridge-config.json"), { cache: "no-store" });
    if (!response.ok) return null;
    const data = await response.json();
    if (typeof data.serverUrl !== "string" || typeof data.token !== "string") return null;
    return { serverUrl: data.serverUrl.replace(/\/+$/, ""), token: data.token };
  } catch (_) { return null; }
}
async function config(forceBundled = false) {
  const saved = await chrome.storage.local.get(["serverUrl", "token"]);
  const hasOverride = !forceBundled && (typeof saved.serverUrl === "string" && !!saved.serverUrl.trim() || typeof saved.token === "string" && !!saved.token.trim());
  if (hasOverride) return { serverUrl: String(saved.serverUrl || "").replace(/\/+$/, ""), token: String(saved.token || "").trim(), override: true };
  const bundled = await readBundledConfig();
  if (bundled) return { ...bundled, override: false };
  return { serverUrl: "http://127.0.0.1:0", token: "", override: false };
}
function timeoutFetch(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 35000);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}
async function bridgeRequest(path, options = {}, retryDefault = true) {
  let cfg = await config();
  if (!cfg.token || !cfg.serverUrl || cfg.serverUrl.endsWith(":0")) throw new Error("bridge_config_unavailable");
  const headers = { ...(options.headers || {}), "X-Bridge-Token": cfg.token };
  if (options.body && !(options.body instanceof Blob) && !(options.body instanceof ArrayBuffer) && !(options.body instanceof Uint8Array)) headers["Content-Type"] = "application/json; charset=utf-8";
  try {
    const response = await timeoutFetch(cfg.serverUrl + path, { ...options, headers, cache: "no-store" }, options.timeoutMs || 35000);
    if ((response.status === 401 || response.status === 403) && retryDefault && !cfg.override && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(cfg.serverUrl)) {
      cfg = await config(true);
      return await bridgeRequestOnce(cfg, path, options);
    }
    if (!response.ok) throw new Error("HTTP " + response.status + ": " + (await response.text().catch(() => "")).slice(0, 200));
    return await response.json();
  } catch (error) {
    if (retryDefault && !cfg.override && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(cfg.serverUrl)) {
      const refreshed = await config(true);
      if (refreshed.serverUrl !== cfg.serverUrl || refreshed.token !== cfg.token) return await bridgeRequestOnce(refreshed, path, options);
    }
    throw error;
  }
}
async function bridgeRequestOnce(cfg, path, options) {
  if (!cfg.token || !cfg.serverUrl) throw new Error("bridge_config_unavailable");
  const headers = { ...(options.headers || {}), "X-Bridge-Token": cfg.token };
  if (options.body && !(options.body instanceof Blob) && !(options.body instanceof ArrayBuffer) && !(options.body instanceof Uint8Array)) headers["Content-Type"] = "application/json; charset=utf-8";
  const response = await timeoutFetch(cfg.serverUrl + path, { ...options, headers, cache: "no-store" }, options.timeoutMs || 35000);
  if (!response.ok) throw new Error("HTTP " + response.status + ": " + (await response.text().catch(() => "")).slice(0, 200));
  return await response.json();
}
function bytesToBase64(bytes) {
  let output = "";
  for (let offset = 0; offset < bytes.length; offset += 32768) output += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 32768));
  return btoa(output);
}
function upgradeGoogleImageUrl(raw) {
  try {
    const url = new URL(raw);
    if (!url.hostname.endsWith("googleusercontent.com") && !/^lh\d+\.google\.com$/i.test(url.hostname)) return null;
    const last = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
    const equals = last.lastIndexOf("=");
    if (equals > 0) {
      const suffix = last.slice(equals + 1);
      if (!/^[a-z0-9-]+$/i.test(suffix) || !/(?:^|-)[swh]\d+(?:-|$)/i.test(suffix)) return null;
      url.pathname = url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1) + last.slice(0, equals) + "=s0";
    } else url.pathname += "=s0";
    return url.toString();
  } catch (_) { return null; }
}
async function pageTabs() {
  const tabs = await chrome.tabs.query({ url: GEMINI_PATTERN });
  const valid = tabs.filter(tab => !tab.discarded && typeof tab.id === "number");
  return { tabs: valid, activeTabs: valid.length, activeChatUrls: valid.map(tab => tab.url || "").filter(Boolean) };
}
async function statusForPoll() {
  const found = await pageTabs();
  return {
    ...found,
    hasGeminiTab: found.tabs.length > 0,
    blockedReason: lastPageState.blockedReason || "",
    account: lastPageState.account || "",
    availableMcps: Array.isArray(lastPageState.availableMcps) ? lastPageState.availableMcps : [],
    extensionVersion: chrome.runtime.getManifest().version,
  };
}
async function getOrOpenTaskTab(task) {
  const all = await pageTabs();
  const wanted = typeof task.chatUrl === "string" ? task.chatUrl : "";
  if (wanted) {
    const exact = all.tabs.find(tab => tab.url === wanted);
    if (exact) return exact;
  }
  if (activeTabId !== null) {
    const existing = all.tabs.find(tab => tab.id === activeTabId);
    if (existing) return existing;
  }
  const reusable = all.tabs.find(tab => /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/?(?:\?|$)/.test(tab.url || ""));
  if (reusable) return reusable;
  const created = await chrome.tabs.create({ url: wanted || APP_URL, active: true });
  activeTabId = created.id;
  await waitForTab(created.id, 45000);
  return await chrome.tabs.get(created.id);
}
async function waitForTab(tabId, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete" && !tab.discarded) return tab;
    } catch (_) { return null; }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return null;
}
async function reportProgress(taskId, payload) {
  try {
    const response = await bridgeRequest("/api/ext/tasks/" + encodeURIComponent(taskId) + "/progress", { method: "POST", body: JSON.stringify(payload) }, false);
    if (response.cancelRequested) {
      cancelIds.add(taskId);
      if (activeTabId !== null) await chrome.tabs.sendMessage(activeTabId, { type: "CANCEL_TASK", taskId }).catch(() => {});
    }
    return response;
  } catch (_) { return { ok: false, cancelRequested: cancelIds.has(taskId) }; }
}
async function finish(taskId, status, result = {}) {
  try { await bridgeRequest("/api/ext/tasks/" + encodeURIComponent(taskId) + "/finish", { method: "POST", body: JSON.stringify({ status, ...result }) }, false); } catch (_) {}
  if (activeTaskId === taskId) { activeTaskId = null; activeTabId = null; }
  cancelIds.delete(taskId);
}
async function readReference(taskId, reference) {
  const cfg = await config();
  const response = await timeoutFetch(cfg.serverUrl + "/api/ext/tasks/" + encodeURIComponent(taskId) + "/ref/" + encodeURIComponent(String(reference.idx)), { headers: { "X-Bridge-Token": cfg.token }, cache: "no-store" }, 30000);
  if (!response.ok) throw new Error("reference_http_" + response.status);
  return { ...reference, b64: bytesToBase64(new Uint8Array(await response.arrayBuffer())) };
}
async function uploadArtifact(taskId, item, index) {
  const upgraded = upgradeGoogleImageUrl(item.url || "") || item.url;
  const message = await chrome.tabs.sendMessage(activeTabId, { type: "FETCH_ARTIFACT", url: upgraded, kind: item.kind || "image" });
  if (!message || !message.blob) throw new Error("artifact_fetch_failed");
  const cfg = await config();
  const query = new URLSearchParams({ idx: String(index), kind: item.kind || "image", mime: message.blob.type || item.mime || "application/octet-stream", name: item.name || "generated-" + (index + 1) });
  const response = await timeoutFetch(cfg.serverUrl + "/api/ext/tasks/" + encodeURIComponent(taskId) + "/artifact?" + query.toString(), {
    method: "POST", headers: { "X-Bridge-Token": cfg.token, "Content-Type": "application/octet-stream" }, body: message.blob, cache: "no-store",
  }, 120000);
  if (!response.ok) throw new Error("artifact_http_" + response.status);
  const data = await response.json();
  if (!data.ok || !data.artifact) throw new Error(data.error || "artifact_upload_failed");
  return data.artifact;
}
async function dispatch(task) {
  activeTaskId = task.id;
  try {
    const tab = await getOrOpenTaskTab(task);
    if (!tab || typeof tab.id !== "number") throw new Error("gemini_tab_open_failed");
    activeTabId = tab.id;
    if (task.chatUrl && tab.url !== task.chatUrl) {
      await reportProgress(task.id, { stage: "opening_chat", chatUrl: task.chatUrl });
      await chrome.tabs.update(tab.id, { url: task.chatUrl });
      if (!await waitForTab(tab.id, 45000)) throw new Error("chat_unavailable");
    }
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] }).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 300));
    const refs = [];
    for (const item of Array.isArray(task.refs) ? task.refs : []) refs.push(await readReference(task.id, item));
    const result = await chrome.tabs.sendMessage(tab.id, { type: "RUN_TASK", task: { ...task, refs } });
    if (!result || !result.ok) {
      await finish(task.id, result && result.blocked ? "blocked" : "failed", { errorCode: result && result.reason || "task_failed", errorMessage: result && result.message || "Gemini Web task failed", chatUrl: result && result.chatUrl || tab.url || "" });
      return;
    }
    const artifacts = [];
    const items = Array.isArray(result.artifacts) ? result.artifacts : [];
    for (let index = 0; index < items.length; index++) {
      try { artifacts.push(await uploadArtifact(task.id, items[index], index)); }
      catch (error) { artifacts.push({ kind: items[index].kind || "image", failed: true, error: String(error && error.message || error) }); }
    }
    await finish(task.id, "completed", { text: result.responseText || "", thinkingText: result.thinkingText || "", chatUrl: result.chatUrl || tab.url || "", artifacts });
  } catch (error) {
    await finish(task.id, cancelIds.has(task.id) ? "cancelled" : "failed", { errorCode: cancelIds.has(task.id) ? "cancelled" : "extension_error", errorMessage: String(error && error.message || error).slice(0, 1000) });
  }
}
async function poll() {
  if (pollBusy) return;
  pollBusy = true;
  try {
    const state = await statusForPoll();
    const response = await bridgeRequest("/api/ext/poll", { method: "POST", body: JSON.stringify({ activeTabs: state.activeTabs, hasGeminiTab: state.hasGeminiTab, activeChatUrls: state.activeChatUrls, availableMcps: state.availableMcps, blockedReason: state.blockedReason, account: state.account, extensionVersion: state.extensionVersion }), timeoutMs: 35000 });
    for (const taskId of Array.isArray(response.cancelTaskIds) ? response.cancelTaskIds : []) {
      cancelIds.add(taskId);
      if (activeTaskId === taskId && activeTabId !== null) await chrome.tabs.sendMessage(activeTabId, { type: "CANCEL_TASK", taskId }).catch(() => {});
    }
    if (response.task && !activeTaskId) await dispatch(response.task);
  } catch (_) {
    await new Promise(resolve => setTimeout(resolve, 1500));
  } finally {
    pollBusy = false;
    schedulePoll();
  }
}
function schedulePoll() {
  if (pollTimer !== null) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => { pollTimer = null; void poll(); }, 500);
}
chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === ALARM) schedulePoll(); });
chrome.runtime.onStartup.addListener(schedulePoll);
chrome.runtime.onInstalled.addListener(schedulePoll);
chrome.runtime.onSuspend.addListener(() => { if (pollTimer !== null) clearTimeout(pollTimer); pollTimer = null; });
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.type === "PAGE_STATUS") {
    const incomingMcps = Array.isArray(message.availableMcps) && message.availableMcps.length > 0
      ? message.availableMcps.slice(0, 32)
      : (lastPageState.availableMcps || []);
    if (sender.tab && sender.tab.id === activeTabId || !activeTaskId) {
      lastPageState = {
        blockedReason: String(message.blockedReason || ""),
        account: String(message.account || ""),
        availableMcps: incomingMcps,
      };
    } else if (incomingMcps.length > 0) {
      lastPageState = { ...lastPageState, availableMcps: incomingMcps };
    }
    sendResponse({ ok: true });
    return false;
  }
  if (message && message.type === "TASK_PROGRESS") {
    void reportProgress(message.taskId, { stage: message.stage || "generating", chatUrl: message.chatUrl || "", thinkingText: message.thinkingText || "", responseText: message.responseText || "" }).then(value => sendResponse(value));
    return true;
  }
  if (message && message.type === "PASSIVE_TURN") {
    void bridgeRequest("/api/ext/passive-turn", { method: "POST", body: JSON.stringify(message.turn) }).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message && message.type === "CONFIG_UPDATED") { schedulePoll(); sendResponse({ ok: true }); }
  return false;
});
schedulePoll();
`;

const CONTENT_JS = String.raw`
(() => {
  if (window.__ORBIS_GEMINI_WEB__) return;
  window.__ORBIS_GEMINI_WEB__ = true;
  const SELECTORS = {
    composer: ['rich-textarea div[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]', 'textarea[aria-label]'],
    sendButton: ['button[aria-label*="Send"]', 'button[aria-label*="发送"]', 'button.send-button', 'button[data-test-id="send-button"]'],
    stopButton: ['button[aria-label*="Stop"]', 'button[aria-label*="停止"]', 'button[data-test-id="stop-button"]'],
    newChatButton: ['a[aria-label*="New chat"]', 'button[aria-label*="New chat"]', 'a[aria-label*="发起新对话"]', 'button[aria-label*="新对话"]', '[data-test-id="new-chat-button"]'],
    responseContainers: ['section[data-test-id="model-response"]', 'model-response', 'message-content', '[data-message-author-role="model"]', '.model-response-text'],
    thoughtContainers: ['model-thoughts', '[data-test-id*="thought"]', '.thoughts-container'],
    fileInput: ['input[type="file"]'],
  };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let activeTask = null;
  let cancelTaskId = null;
  let passiveTimer = null;
  let priorUserCount = 0;
  let priorResponseCount = 0;
  let passivePending = false;
  let passiveStable = 0;
  let passiveSig = "";
  let discoveredMcps = new Set();
  const MAX_TEXT = 500000;
  function visible(node) {
    if (!node || !node.isConnected) return false;
    const style = getComputedStyle(node), rect = node.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
  }
  function first(selectors, root = document, mustBeVisible = true) {
    for (const selector of selectors) for (const node of root.querySelectorAll(selector)) if (!mustBeVisible || visible(node)) return node;
    return null;
  }
  function all(selectors) {
    const result = [];
    for (const selector of selectors) for (const node of document.querySelectorAll(selector)) if (!result.includes(node)) result.push(node);
    return result;
  }
  function text(node) { return (node && node.innerText || "").replace(/\u00a0/g, " ").trim().slice(0, MAX_TEXT); }
  function labelOf(node) { return (((node && node.getAttribute && node.getAttribute("aria-label")) || "") + " " + text(node)).replace(/\s+/g, " ").trim(); }
  function normalizeMcpName(value) {
    return String(value || "").replace(/^@+/, "").replace(/[·•\-_:]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
  }
  function recordDiscoveredMcp(raw) {
    const cleaned = String(raw || "").replace(/^@+/, "").split("\n")[0].trim();
    if (!cleaned || cleaned.length > 96 || /^(?:google|youtube|gmail|drive|maps|flights|hotels|workspace)\b/i.test(cleaned)) return;
    if (/^orbis\b/i.test(cleaned) || /mcp/i.test(cleaned)) discoveredMcps.add(cleaned.replace(/\s*[·•]\s*/g, " ").replace(/\s+/g, " "));
  }
  function userQueryText(node) {
    if (!node) return "";
    const body = node.querySelector(".query-text") || node.querySelector('[data-test-id*="user-query"]') || node;
    const clone = body.cloneNode(true);
    for (const hidden of clone.querySelectorAll('.cdk-visually-hidden, [class*="visually-hidden"], [aria-hidden="true"], .sr-only, button')) hidden.remove();
    return (clone.innerText || clone.textContent || "")
      .replace(/\u00a0/g, " ")
      .replace(/^(?:你说|You said)\s+/iu, "")
      .replace(/^(?:@Orbis[^\n]*\s+)+/iu, "")
      .replace(/^\[Orbis Workspace:[^\]]*\]\s*/iu, "")
      .replace(/^(?:@Orbis[^\n]*\s+)+/iu, "")
      .trim()
      .slice(0, MAX_TEXT);
  }
  function markdown(node) {
    if (!node) return "";
    const root = node.querySelector('message-content .markdown, .markdown.markdown-main-panel, message-content') || node;
    const bt = String.fromCharCode(96), fence = bt + bt + bt;
    const skipSelector = [
      '.cdk-visually-hidden',
      '[class*="visually-hidden"]',
      '.sr-only',
      'button',
      '[role="button"]',
      '.response-footer',
      '.follow-up-suggestions',
      '[class*="follow-up"]',
      '[class*="upsell"]',
      '[data-test-id*="sign-in"]',
      '[data-test-id*="upsell"]',
      '[data-test-id*="suggestion"]',
    ].join(", ");
    const badLangRe = /^(?:copy|copy\s*code|复制|复制代码|运行|run|plaintext|plain\s*text|code)?$/i;
    function extractLang(el, code) {
      const decText = (el.querySelector('.code-block-decoration span, .code-block-header span, [class*="code-block-decoration"] span')?.textContent || "").trim();
      const candidates = [
        el.getAttribute("language"),
        el.getAttribute("data-language"),
        code.getAttribute("data-language"),
        code.className && code.className.match ? code.className.match(/language-([\w+#.-]+)/)?.[1] : "",
        decText,
      ];
      for (const raw of candidates) {
        const cleaned = String(raw || "").trim().toLowerCase();
        if (!cleaned || badLangRe.test(cleaned)) continue;
        const token = cleaned.replace(/[^a-z0-9_+#.-]/g, "");
        if (token && !badLangRe.test(token)) return token;
      }
      return "";
    }
    function serializeTable(table) {
      const rows = Array.from(table.querySelectorAll("tr")).map(tr =>
        Array.from(tr.querySelectorAll("th, td")).map(cell =>
          walk(cell).replace(/\s*\n+\s*/g, " ").replace(/\|/g, "\\|").trim()
        )
      ).filter(row => row.length > 0);
      if (!rows.length) return "";
      const cols = Math.max(...rows.map(r => r.length));
      const pad = row => Array.from({ length: cols }, (_, idx) => row[idx] ?? "");
      const header = "| " + pad(rows[0]).join(" | ") + " |";
      const sep = "| " + Array.from({ length: cols }, () => "---").join(" | ") + " |";
      const body = rows.slice(1).map(row => "| " + pad(row).join(" | ") + " |");
      return "\n" + [header, sep, ...body].join("\n") + "\n\n";
    }
    function walk(el) {
      if (el.nodeType === Node.TEXT_NODE) return el.nodeValue || "";
      if (el.nodeType !== Node.ELEMENT_NODE) return "";
      if (el.matches && el.matches(skipSelector)) return "";
      const tag = el.tagName.toLowerCase();
      if (tag === "br") return "\n";
      const mathAttr = el.getAttribute("data-math");
      if (mathAttr && (el.classList.contains("math-block") || tag === "math-block")) {
        return "\n$$\n" + mathAttr.trim() + "\n$$\n";
      }
      if (mathAttr && (el.classList.contains("math-inline") || tag === "math-inline")) {
        return "$" + mathAttr.trim() + "$";
      }
      if (el.classList.contains("katex-display") || el.classList.contains("katex")) {
        const tex = el.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
        if (tex) return el.classList.contains("katex-display") ? "\n$$\n" + tex + "\n$$\n" : "$" + tex + "$";
      }
      if (tag === "code-block" || el.classList.contains("code-block")) {
        const code = el.querySelector("pre code, code, pre") || el;
        const lang = extractLang(el, code);
        return "\n" + fence + lang + "\n" + (code.innerText || code.textContent || "").replace(/\n+$/, "") + "\n" + fence + "\n";
      }
      if (tag === "table") return serializeTable(el);
      const children = Array.from(el.childNodes).map(walk).join("");
      if (tag === "pre") return "\n" + fence + "\n" + children.replace(/\n+$/, "") + "\n" + fence + "\n";
      if (tag === "code") return bt + children.split(bt).join("\\" + bt) + bt;
      if (tag === "strong" || tag === "b") return "**" + children + "**";
      if (tag === "em" || tag === "i") return "*" + children + "*";
      if (tag === "a") { const href = el.getAttribute("href"); return href ? "[" + children.trim() + "](" + href + ")" : children; }
      if (tag === "blockquote") return "\n" + children.trim().split("\n").map(line => "> " + line).join("\n") + "\n";
      if (tag === "li") return "\n- " + children.trim();
      if (tag === "ul" || tag === "ol") return children + "\n";
      if (/^h[1-6]$/.test(tag)) return "\n" + "#".repeat(Number(tag[1])) + " " + children.trim() + "\n\n";
      if (tag === "p" || tag === "div") return children.trim() ? "\n" + children.trim() + "\n" : children;
      return children;
    }
    const serialized = walk(root)
      .replace(/\n*(?:登录(?:后使用)?\s*Google\s*账号[^\n]*保存聊天记录[\s\S]*|Sign in to save your chats[\s\S]*)$/iu, "")
      .replace(/\n*下一步可以深入或扩展这些方向[：:]\s*$/u, "")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, MAX_TEXT);
    return serialized;
  }
  function responses() { return all(SELECTORS.responseContainers).filter(node => visible(node) && text(node)); }
  function thoughts() { return all(SELECTORS.thoughtContainers).filter(visible).map(text).filter(Boolean).join("\n").slice(0, MAX_TEXT); }
  function isGenerating() {
    if (first(SELECTORS.stopButton)) return true;
    return Array.from(document.querySelectorAll('[aria-busy="true"], [data-loading="true"]')).some(visible);
  }
  function blocked() {
    if (location.hostname === "accounts.google.com" || /\/signin/i.test(location.pathname)) return { reason: "session_expired", message: "Google session expired" };
    if (Array.from(document.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenge"]')).some(visible)) return { reason: "captcha", message: "Captcha challenge detected" };
    for (const node of document.querySelectorAll('[role="alert"], [role="dialog"]')) if (visible(node) && /quota|limit reached|try again later|额度|已用完|稍后再试/i.test(text(node))) return { reason: "rate_limited", message: text(node).slice(0, 240) };
    return null;
  }
  function getAccount() {
    const node = document.querySelector('[aria-label*="Google Account"], [aria-label*="Google 账号"], [data-email]');
    return node ? node.getAttribute("data-email") || node.getAttribute("aria-label") || "" : "";
  }
  function isGuestPage() {
    if (getAccount()) return false;
    return Array.from(document.querySelectorAll('a, button, [role="button"]')).some(node =>
      visible(node) && /^(?:登录|Sign\s*in)$/iu.test(text(node))
    );
  }
  async function dismissOverlays() {
    const active = document.activeElement || document.body || document;
    active.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
    const backdrops = Array.from(document.querySelectorAll('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-backdrop')).filter(visible);
    for (const backdrop of backdrops) {
      backdrop.click();
      await sleep(80);
    }
  }
  function scanPassiveMcps() {
    for (const chip of document.querySelectorAll('[data-mention], mat-chip, .mat-mdc-chip, [class*="mention"]')) {
      if (visible(chip)) recordDiscoveredMcp(text(chip));
    }
  }
  function postPageStatus() {
    scanPassiveMcps();
    const issue = blocked();
    chrome.runtime.sendMessage({
      type: "PAGE_STATUS",
      blockedReason: issue ? issue.reason : "",
      account: getAccount(),
      availableMcps: Array.from(discoveredMcps),
    }).catch(() => {});
  }
  function queryCount(selector) { return document.querySelectorAll(selector).length; }
  function mediaUrls(root) {
    const output = [];
    for (const image of root.querySelectorAll("img")) {
      const url = image.currentSrc || image.src || "", rect = image.getBoundingClientRect();
      if (!url || rect.width < 64 || rect.height < 64 || /avatar|profile|maps|favicon|icon/i.test(url)) continue;
      if (/googleusercontent\.com|lh\d+\.google\.com/i.test(url)) output.push({ kind: "image", url });
    }
    for (const video of root.querySelectorAll("video")) {
      const url = video.currentSrc || video.src || "";
      if (url) output.push({ kind: "video", url });
    }
    return output.filter((item, index) => output.findIndex(other => other.url === item.url) === index).slice(0, 24);
  }
  function clearComposer(node) {
    node.focus();
    if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), "value")?.set;
      if (setter) setter.call(node, ""); else node.value = "";
      node.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
    } else {
      node.replaceChildren();
      node.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
    }
  }
  function insertTextAtEnd(node, value) {
    if (!value) return;
    node.focus();
    if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) {
      const next = (node.value || "") + value;
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), "value")?.set;
      if (setter) setter.call(node, next); else node.value = next;
      node.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      node.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(node);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    let inserted = false;
    try {
      const transfer = new DataTransfer();
      transfer.setData("text/plain", value);
      inserted = node.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer })) && (node.textContent || "").includes(value);
    } catch (_) {}
    if (!inserted) {
      const ok = document.execCommand("insertText", false, value);
      if (!ok || !(node.textContent || "").includes(value.trim())) {
        node.appendChild(document.createTextNode(value));
      }
    }
    node.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    node.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function focusClearSet(node, value) {
    clearComposer(node);
    insertTextAtEnd(node, value);
  }
  async function selectExecutionMode(mode) {
    if (isGuestPage()) return;
    const target = mode === "chat" ? "chat" : "task";
    const taskRe = /(?:^|[\s·•])(?:任务模式|任务|task\s*mode|tasks|agent\s*mode|agent)(?:$|[\s·•])/iu;
    const chatRe = /(?:^|[\s·•])(?:对话模式|对话|chat\s*mode|chat)(?:$|[\s·•])/iu;
    const isActive = el =>
      el.getAttribute("aria-pressed") === "true" ||
      el.getAttribute("aria-checked") === "true" ||
      el.getAttribute("aria-selected") === "true" ||
      el.getAttribute("data-selected") === "true" ||
      el.classList.contains("selected") ||
      el.classList.contains("active");
    const composerRoot = first(SELECTORS.composer)?.closest("form, rich-textarea, .input-area-container, [data-test-id*='composer']") || document;
    const activeChip = Array.from(composerRoot.querySelectorAll('button, [role="button"], mat-chip, .mat-mdc-chip'))
      .find(el => visible(el) && taskRe.test(labelOf(el)) && (isActive(el) || !!el.querySelector('[aria-label*="Remove"], [aria-label*="移除"], [aria-label*="取消"], [aria-label*="Close"]')));
    const candidates = Array.from(document.querySelectorAll([
      '[data-test-id*="task"]',
      '[data-test-id*="agent"]',
      '[role="tab"]',
      'button',
      '[role="button"]',
      '[role="menuitemcheckbox"]',
      '[role="menuitemradio"]',
    ].join(","))).filter(visible);
    if (target === "task") {
      if (activeChip) return;
      const direct = candidates.find(el => taskRe.test(labelOf(el)));
      if (direct) {
        if (!isActive(direct)) { direct.click(); await sleep(180); }
        return;
      }
      const toolsTrigger = Array.from(composerRoot.querySelectorAll('button, [role="button"]'))
        .find(el => visible(el) && /(?:^|\s)(?:工具|tools)(?:\s|$)/iu.test(labelOf(el)));
      if (toolsTrigger) {
        toolsTrigger.click();
        await sleep(180);
        const item = Array.from(document.querySelectorAll('[role="menuitemcheckbox"], [role="menuitemradio"], [role="menuitem"], [role="option"], mat-menu-item, .mat-mdc-menu-item'))
          .find(el => visible(el) && taskRe.test(labelOf(el)));
        if (item && !isActive(item)) {
          item.click();
          await sleep(150);
        } else {
          await dismissOverlays();
        }
      }
      return;
    }
    if (activeChip) {
      const dismissBtn = activeChip.querySelector('[aria-label*="Remove"], [aria-label*="移除"], [aria-label*="取消"], [aria-label*="Close"], button');
      (dismissBtn || activeChip).click();
      await sleep(150);
      return;
    }
    const chatBtn = candidates.find(el => chatRe.test(labelOf(el)));
    if (chatBtn && !isActive(chatBtn)) { chatBtn.click(); await sleep(150); return; }
    const activeTask = candidates.find(el => taskRe.test(labelOf(el)) && isActive(el));
    if (activeTask) { activeTask.click(); await sleep(150); }
  }
  async function selectModel(model) {
    if (!model || model === "auto") return;
    const tierPatterns = {
      fast: [/快速|\bfast\b|\bflash\b/i],
      thinking: [/思考|\bthinking\b|\breason/i],
      pro: [/\bpro\b/i],
    };
    const variants = tierPatterns[model];
    if (!variants) return;
    const triggerSelectors = [
      'bard-mode-switcher button',
      '[data-test-id="bard-mode-menu-button"]',
      '[data-test-id*="mode-menu"]',
      '.input-area-switch button',
    ];
    let button = first(triggerSelectors);
    if (!button) {
      const modelLabelRe = /fast|快速|flash|thinking|思考|\bpro\b|2\.5|3\.0|gemini|model|模型/i;
      const composerRoot = first(SELECTORS.composer)?.closest("form, .input-area-container, [data-test-id*='composer']") || document;
      button = Array.from(composerRoot.querySelectorAll('[aria-haspopup="menu"], [aria-haspopup="listbox"], button, [role="button"]'))
        .find(node => visible(node) && modelLabelRe.test(labelOf(node)))
        || Array.from(document.querySelectorAll('[aria-haspopup="menu"], [aria-haspopup="listbox"]'))
          .find(node => visible(node) && modelLabelRe.test(labelOf(node)));
    }
    if (!button) return;
    const currentLabel = labelOf(button);
    if (variants.some(pattern => pattern.test(currentLabel))) return;
    button.click();
    await sleep(220);
    const menuItems = Array.from(document.querySelectorAll(
      '[role="menuitem"], [role="menuitemradio"], [role="option"], mat-menu-item, .mat-mdc-menu-item'
    )).filter(visible);
    for (const pattern of variants) {
      const choice = menuItems.find(node => pattern.test(labelOf(node)));
      if (choice) {
        const alreadySelected = choice.getAttribute("aria-checked") === "true" || choice.getAttribute("aria-selected") === "true";
        if (!alreadySelected) {
          choice.click();
          await sleep(140);
        } else {
          await dismissOverlays();
        }
        return;
      }
    }
    await dismissOverlays();
  }
  async function selectThinking(level) {
    if (!level || level === "auto") return;
    const trigger = Array.from(document.querySelectorAll("button,[role=button]")).find(node =>
      visible(node) &&
      !node.closest("bard-mode-switcher") &&
      /thinking\s*level|思考深度|深度思考/i.test(labelOf(node))
    );
    if (!trigger) return;
    trigger.click(); await sleep(150);
    const pattern = level === "high" ? /high|deep|深度/i : /standard|normal|标准/i;
    const choice = Array.from(document.querySelectorAll('[role="menuitem"],[role="option"],button')).find(node => visible(node) && pattern.test(labelOf(node)));
    if (choice) choice.click(); else await dismissOverlays();
  }
  async function attachMcpMentions(composer, mcpHandles) {
    await dismissOverlays();
    clearComposer(composer);
    if (isGuestPage()) return;
    const handles = Array.isArray(mcpHandles) ? mcpHandles.map(item => String(item || "").trim()).filter(Boolean) : [];
    if (!handles.length) return;
    const optionSelector = '[role="listbox"] [role="option"], mat-option, .mat-mdc-option, [data-test-id*="mention"]';
    for (const handle of handles) {
      const cleanHandle = handle.replace(/^@+/, "").trim();
      if (!cleanHandle) continue;
      const targetNorm = normalizeMcpName(cleanHandle);
      insertTextAtEnd(composer, "@" + cleanHandle);
      let matched = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await sleep(60);
        const options = Array.from(document.querySelectorAll(optionSelector)).filter(visible);
        for (const opt of options) recordDiscoveredMcp(labelOf(opt));
        matched = options.find(opt => {
          const optNorm = normalizeMcpName(labelOf(opt));
          return optNorm === targetNorm || optNorm.includes(targetNorm);
        }) || null;
        if (matched) break;
      }
      if (matched) {
        matched.click();
        await sleep(120);
      } else {
        await dismissOverlays();
        insertTextAtEnd(composer, " ");
      }
    }
  }
  async function attachReferences(refs) {
    if (!refs || refs.length === 0) return;
    const input = first(SELECTORS.fileInput, document, false);
    if (!input) throw new Error("file_input_unavailable");
    const transfer = new DataTransfer();
    for (const ref of refs) {
      const raw = atob(ref.b64), bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      transfer.items.add(new File([bytes], ref.name || "reference", { type: ref.mime || "application/octet-stream" }));
    }
    input.files = transfer.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await sleep(500);
  }
  function currentChatUrl() { return /^\/app\/[A-Za-z0-9_-]+/.test(location.pathname) || /^\/u\/\d+\/app\/[A-Za-z0-9_-]+/.test(location.pathname) ? location.href.split("#")[0] : ""; }
  async function cancel(taskId) {
    if (activeTask !== taskId) return;
    cancelTaskId = taskId;
    const stop = first(SELECTORS.stopButton); if (stop) stop.click();
  }
  async function run(task) {
    if (activeTask) return { ok: false, reason: "page_busy", message: "A task is already running" };
    activeTask = task.id; cancelTaskId = null;
    const issue = blocked();
    if (issue) { activeTask = null; return { ok: false, blocked: true, reason: issue.reason, message: issue.message, chatUrl: currentChatUrl() }; }
    const composer = first(SELECTORS.composer);
    if (!composer) { activeTask = null; return { ok: false, blocked: true, reason: "composer_unavailable", message: "Gemini composer not found", chatUrl: currentChatUrl() }; }
    const beforeResponses = responses(), beforeUsers = queryCount("user-query"), beforeMedia = new Set(beforeResponses.flatMap(mediaUrls).map(item => item.url));
    const beforeLast = beforeResponses.at(-1), beforeLastText = beforeLast ? markdown(beforeLast) : "";
    try {
      await selectExecutionMode(task.mode || "task");
      await selectModel(task.model);
      await selectThinking(task.thinking);
      await attachReferences(task.refs || []);
      const workspace = typeof task.workspacePrefix === "string" ? task.workspacePrefix : "";
      const prompt = workspace + String(task.prompt || "");
      await attachMcpMentions(composer, task.mcpHandles || []);
      insertTextAtEnd(composer, prompt);
      await dismissOverlays();
      await sleep(120);
      let send = first(SELECTORS.sendButton);
      if (!send) {
        focusClearSet(composer, prompt);
        await sleep(120);
        send = first(SELECTORS.sendButton);
      }
      if (!send) throw new Error("send_button_unavailable");
      const attemptedAt = Date.now();
      send.click();
      await sleep(900);
      if (!isGenerating() && queryCount("user-query") < beforeUsers + 1) {
        await dismissOverlays();
        composer.focus();
        const retrySend = first(SELECTORS.sendButton);
        if (retrySend) retrySend.click();
        else composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
      }
      let previous = "", stable = 0, responseText = "", thinkingText = "", settled = false;
      let latestMedia = [];
      while (Date.now() - attemptedAt < Math.max(30000, Number(task.timeoutMs) || 300000)) {
        if (cancelTaskId === task.id) { const stop = first(SELECTORS.stopButton); if (stop) stop.click(); throw new Error("cancelled"); }
        const blockedNow = blocked();
        if (blockedNow) throw Object.assign(new Error(blockedNow.message), { blockedReason: blockedNow.reason });
        const nodes = responses();
        const candidate = nodes.at(-1);
        const sameExisting = candidate === beforeLast;
        const raw = candidate ? markdown(candidate) : "";
        responseText = sameExisting && raw.startsWith(beforeLastText) ? raw.slice(beforeLastText.length).trimStart() : raw;
        if (!responseText && candidate && !sameExisting) responseText = raw;
        thinkingText = thoughts();
        latestMedia = nodes.slice(sameExisting ? -1 : beforeResponses.length).flatMap(mediaUrls).filter(item => !beforeMedia.has(item.url));
        const progress = await chrome.runtime.sendMessage({ type: "TASK_PROGRESS", taskId: task.id, stage: isGenerating() ? "generating" : "settling", chatUrl: currentChatUrl(), thinkingText, responseText });
        if (progress && progress.cancelRequested) { cancelTaskId = task.id; const stop = first(SELECTORS.stopButton); if (stop) stop.click(); }
        const signature = responseText + "\u0000" + thinkingText + "\u0000" + latestMedia.map(item => item.url).join("\u0000");
        if (!isGenerating() && queryCount("user-query") >= beforeUsers + 1 && (responseText || latestMedia.length)) {
          if (signature === previous) stable++; else { previous = signature; stable = 1; }
          if (stable >= 3) { settled = true; break; }
        } else { previous = signature; stable = 0; }
        postPageStatus();
        await sleep(250);
      }
      if (!settled) throw new Error("generation_timeout");
      return { ok: true, responseText, thinkingText, chatUrl: currentChatUrl(), artifacts: latestMedia };
    } catch (error) {
      return { ok: false, blocked: !!error.blockedReason, reason: error.blockedReason || (String(error.message) === "cancelled" ? "cancelled" : "generation_failed"), message: String(error.message || error), chatUrl: currentChatUrl() };
    } finally {
      priorUserCount = queryCount("user-query");
      priorResponseCount = responses().length;
      passiveStable = 0;
      passiveSig = "";
      activeTask = null;
    }
  }
  function observePassive() {
    postPageStatus();
    if (activeTask || passivePending) return;
    const chatUrl = currentChatUrl();
    if (!chatUrl) { priorUserCount = queryCount("user-query"); priorResponseCount = responses().length; passiveStable = 0; passiveSig = ""; return; }
    const users = Array.from(document.querySelectorAll("user-query")), count = users.length;
    const nodes = responses(), responseCount = nodes.length;
    if (count < priorUserCount || responseCount < priorResponseCount) {
      priorUserCount = count; priorResponseCount = responseCount; passiveStable = 0; passiveSig = "";
      return;
    }
    if (count > priorUserCount) {
      if (responseCount <= priorResponseCount || isGenerating()) { passiveStable = 0; passiveSig = ""; return; }
      const userText = userQueryText(users.at(-1)), responseNode = nodes.at(-1), responseText = markdown(responseNode), thinkingText = thoughts();
      if (!userText || !responseText) return;
      const sig = chatUrl + "\u0000" + count + "\u0000" + responseText + "\u0000" + thinkingText;
      if (sig === passiveSig) passiveStable++; else { passiveSig = sig; passiveStable = 1; }
      if (passiveStable < 2) return;
      priorUserCount = count; priorResponseCount = responseCount; passiveStable = 0; passiveSig = "";
      passivePending = true;
      const payload = { chatUrl, userText, thinkingText, responseText };
      chrome.runtime.sendMessage({ type: "PASSIVE_TURN", turn: payload }).catch(() => {}).finally(() => { passivePending = false; });
    }
  }
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message && message.type === "RUN_TASK") { void run(message.task).then(sendResponse); return true; }
    if (message && message.type === "CANCEL_TASK") { void cancel(message.taskId).then(() => sendResponse({ ok: true })); return true; }
    if (message && message.type === "FETCH_ARTIFACT") {
      fetch(message.url, { credentials: "include", cache: "no-store" }).then(response => { if (!response.ok) throw new Error("artifact_http_" + response.status); return response.blob(); }).then(blob => sendResponse({ blob })).catch(error => sendResponse({ error: String(error.message || error) }));
      return true;
    }
    return false;
  });
  priorUserCount = queryCount("user-query"); priorResponseCount = responses().length;
  passiveTimer = setInterval(observePassive, 250);
  void passiveTimer;
})();
`;

const OPTIONS_HTML = String.raw`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Orbis Gemini Web</title><style>
:root{color-scheme:light dark;font:14px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}body{max-width:640px;margin:36px auto;padding:0 20px;color:#202938}h1{font-size:22px}p{line-height:1.55;color:#596579}.card{padding:20px;border:1px solid #d6dce5;border-radius:12px;background:#fff}label{display:block;font-weight:600;margin:16px 0 6px}input{box-sizing:border-box;width:100%;padding:10px 12px;border:1px solid #c5ccd7;border-radius:7px;font:13px ui-monospace,monospace}button{margin:16px 8px 0 0;padding:9px 14px;border:0;border-radius:7px;background:#3569de;color:white;font-weight:600;cursor:pointer}button.secondary{background:#586273}pre{white-space:pre-wrap;overflow-wrap:anywhere;padding:12px;background:#f2f5f9;border-radius:7px;min-height:24px}@media(prefers-color-scheme:dark){body{color:#e7ebf2}.card{background:#1c222d;border-color:#414b5b}p{color:#aeb8c8}input{background:#131923;color:#e7ebf2;border-color:#596579}pre{background:#111722}}
</style></head><body><h1>Gemini Web Bridge</h1><p id="paired">正在读取 Host 自动配对状态…</p><main class="card"><label for="serverUrl">Loopback Server URL（留空则使用 Orbis 自动配对）</label><input id="serverUrl" type="url" placeholder="http://127.0.0.1:动态端口"><label for="token">Bridge Token（留空则使用 Orbis 自动配对）</label><input id="token" type="password" autocomplete="off" placeholder="自动读取本机配对令牌"><button id="save">保存并测试连接 · Test Connection</button><button id="toggle" class="secondary" type="button">显示 / 隐藏 Token</button><pre id="result">配置由 Orbis Host 自动维护。</pre></main><script src="options.js"></script></body></html>`;

const OPTIONS_JS = String.raw`
const server = document.getElementById("serverUrl"), token = document.getElementById("token"), output = document.getElementById("result"), paired = document.getElementById("paired");
async function bundled() { try { const response = await fetch(chrome.runtime.getURL("bridge-config.json"), { cache: "no-store" }); if (!response.ok) return null; return await response.json(); } catch (_) { return null; } }
async function load() {
  const saved = await chrome.storage.local.get(["serverUrl", "token"]), config = await bundled();
  server.value = saved.serverUrl || ""; token.value = saved.token || "";
  paired.textContent = config ? "已自动配对 · " + config.serverUrl : "等待 Orbis Host 启动并写入自动配对配置";
}
document.getElementById("toggle").addEventListener("click", () => { token.type = token.type === "password" ? "text" : "password"; });
document.getElementById("save").addEventListener("click", async () => {
  const serverUrl = server.value.trim().replace(/\/+$/, ""), secret = token.value.trim();
  await chrome.storage.local.set({ serverUrl, token: secret });
  await chrome.runtime.sendMessage({ type: "CONFIG_UPDATED" }).catch(() => {});
  if (!serverUrl || !secret) { output.textContent = "已清除覆盖配置，改用 Orbis 自动配对。"; await load(); return; }
  try { const response = await fetch(serverUrl + "/api/status", { headers: { "X-Bridge-Token": secret }, cache: "no-store" }); output.textContent = JSON.stringify(await response.json(), null, 2); }
  catch (error) { output.textContent = "连接失败：" + String(error.message || error); }
});
void load();
`;

async function atomicWrite(path: string, text: string, mode: number): Promise<void> {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, text, { encoding: "utf8", mode });
  await chmod(temporary, mode);
  await rename(temporary, path);
}

/** Creates or refreshes the unpacked extension consumed by Chrome's Load unpacked action. */
export async function materializeGeminiWebExtension(
  stateDir: string,
  config: GeminiWebExtensionConfig,
): Promise<string> {
  const directory = join(stateDir, "gemini-web", "chrome-extension");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(dirname(directory), 0o700).catch(() => undefined);
  await chmod(directory, 0o700);
  const configPath = join(directory, "bridge-config.json");
  const bridgeConfig = {
    serverUrl: config.serverUrl.replace(/\/+$/, ""),
    token: config.token,
    updatedAt: config.updatedAt ?? Date.now(),
  };
  await Promise.all([
    atomicWrite(join(directory, "manifest.json"), `${JSON.stringify(MANIFEST, null, 2)}\n`, 0o600),
    atomicWrite(join(directory, "background.js"), BACKGROUND_JS, 0o600),
    atomicWrite(join(directory, "content.js"), CONTENT_JS, 0o600),
    atomicWrite(join(directory, "options.html"), OPTIONS_HTML.replace(/\\n/gu, "\n"), 0o600),
    atomicWrite(join(directory, "options.js"), OPTIONS_JS, 0o600),
    atomicWrite(configPath, `${JSON.stringify(bridgeConfig, null, 2)}\n`, 0o600),
  ]);
  return directory;
}
