import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type GeminiWebExtensionConfig = {
  readonly serverUrl: string;
  readonly token: string;
  readonly updatedAt?: number | undefined;
};

const MANIFEST = {
  manifest_version: 3,
  name: "Orbis Gemini Web Bridge",
  version: "1.2.0",
  description: "Connects an authenticated Gemini Web tab to the local Orbis Host with bidirectional workspace & MCP control.",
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
const GEMINI_ORIGIN = GEMINI_PATTERN.replace(/\/\*$/, "");
const MCP_PROBE_TTL_MS = 5 * 60 * 1000;
void APP_URL;
let activeTaskId = null;
let activeTabId = null;
let cancelIds = new Set();
let lastPageState = { blockedReason: "", account: "", availableMcps: [], availableModels: [] };
let pollBusy = false;
let pollTimer = null;
let sessionRestored = false;
let mcpProbeBusy = false;
let lastMcpProbeAt = 0;
let lastMcpProbeAccount = "";
let connectorsAuthoritative = false;
let agentRouteUnsupported = false;
const agentFallbackChatBySession = new Map();

function normalizeMcpKey(value) {
  return String(value || "").replace(/^@+/, "").replace(/[·•\-_:]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}
function mergeUniqueMcps(primaryList, secondaryList) {
  const seen = new Set();
  const out = [];
  for (const raw of [...(primaryList || []), ...(secondaryList || [])]) {
    const cleaned = String(raw || "").replace(/^@+/, "").replace(/\s+/g, " ").trim();
    const key = normalizeMcpKey(cleaned);
    if (!cleaned || cleaned.length > 96 || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 32) break;
  }
  return out;
}

async function saveSessionState() {
  try {
    if (chrome.storage && chrome.storage.session) {
      await chrome.storage.session.set({ activeTaskId, activeTabId });
    }
  } catch (_) {}
}
async function restoreSessionState() {
  if (sessionRestored) return;
  sessionRestored = true;
  try {
    const cached = await chrome.storage.local.get(["cachedMcps", "cachedMcpsAt", "cachedMcpsAccount", "cachedMcpsSchema", "cachedModels"]);
    if (cached.cachedMcpsSchema === 5 && Array.isArray(cached.cachedMcps) && cached.cachedMcps.length > 0) {
      lastPageState.availableMcps = mergeUniqueMcps(cached.cachedMcps, lastPageState.availableMcps);
      lastMcpProbeAt = typeof cached.cachedMcpsAt === "number" ? cached.cachedMcpsAt : 0;
      lastMcpProbeAccount = typeof cached.cachedMcpsAccount === "string" ? cached.cachedMcpsAccount : "";
    }
    if (Array.isArray(cached.cachedModels) && cached.cachedModels.length > 0) {
      lastPageState.availableModels = cached.cachedModels;
    }
  } catch (_) {}
  try {
    if (chrome.storage && chrome.storage.session) {
      const saved = await chrome.storage.session.get(["activeTaskId", "activeTabId", "probeTabId"]);
      if (saved && typeof saved.probeTabId === "number" && chrome.tabs && typeof chrome.tabs.remove === "function") {
        try { await Promise.resolve(chrome.tabs.remove(saved.probeTabId)); } catch (_) {}
        try { await chrome.storage.session.set({ probeTabId: null }); } catch (_) {}
      }
      if (saved && typeof saved.activeTaskId === "string" && saved.activeTaskId) {
        const tabId = typeof saved.activeTabId === "number" ? saved.activeTabId : null;
        if (tabId !== null) {
          const ping = await chrome.tabs.sendMessage(tabId, { type: "PING_TASK" }).catch(() => null);
          if (ping && ping.activeTask === saved.activeTaskId) {
            activeTaskId = saved.activeTaskId;
            activeTabId = tabId;
            return;
          }
        }
        await chrome.storage.session.set({ activeTaskId: null, activeTabId: null });
      }
    }
  } catch (_) {}
}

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
function isAgentUrl(raw) {
  try {
    const parsed = new URL(raw || "");
    return parsed.hostname === "gemini.google.com" && /^\/(?:u\/\d+\/)?agent(?:\/|$)/i.test(parsed.pathname);
  } catch (_) { return false; }
}
function isAppHomeUrl(raw) {
  try {
    const parsed = new URL(raw || "");
    return parsed.hostname === "gemini.google.com" && /^\/(?:u\/\d+\/)?app\/?$/i.test(parsed.pathname);
  } catch (_) { return false; }
}
function isAppChatUrl(raw) {
  try {
    const parsed = new URL(raw || "");
    return parsed.hostname === "gemini.google.com" && /^\/(?:u\/\d+\/)?app\/[A-Za-z0-9_-]+(?:\/|$)/i.test(parsed.pathname);
  } catch (_) { return false; }
}
function isCustomizeUrl(raw) {
  try {
    const parsed = new URL(raw || "");
    return parsed.hostname === "gemini.google.com" && /^\/(?:u\/\d+\/)?customize(?:\/|$)/i.test(parsed.pathname);
  } catch (_) { return false; }
}
async function pageTabs() {
  const tabs = await chrome.tabs.query({ url: GEMINI_PATTERN });
  const valid = tabs.filter(tab => !tab.discarded && typeof tab.id === "number" && !isCustomizeUrl(tab.url || ""));
  return { tabs: valid, activeTabs: valid.length, activeChatUrls: valid.map(tab => tab.url || "").filter(Boolean) };
}
function resolveAccountBaseUrl(tabs) {
  for (const tab of tabs || []) {
    try {
      const parsed = new URL(tab.url || "");
      const m = /^\/(u\/\d+\/)/i.exec(parsed.pathname);
      if (m && m[1]) return parsed.origin + "/" + m[1];
    } catch (_) {}
  }
  return GEMINI_ORIGIN + "/";
}
async function ensureContentScript(tabId) {
  const version = chrome.runtime.getManifest().version;
  const ping = await chrome.tabs.sendMessage(tabId, { type: "PING_TASK" }).catch(() => null);
  if (ping && ping.ok && ping.version === version) return ping;
  await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] }).catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 260));
  return await chrome.tabs.sendMessage(tabId, { type: "PING_TASK" }).catch(() => null);
}
async function probeInstalledConnectors(force = false) {
  if (mcpProbeBusy) return lastPageState.availableMcps || [];
  if (lastPageState.blockedReason) return lastPageState.availableMcps || [];
  if (!chrome.tabs || typeof chrome.tabs.create !== "function" || typeof chrome.tabs.remove !== "function") {
    return lastPageState.availableMcps || [];
  }
  const now = Date.now();
  const currentAccount = lastPageState.account || "";
  const accountChanged = Boolean(currentAccount && lastMcpProbeAccount && currentAccount !== lastMcpProbeAccount);
  if (!force && !accountChanged && connectorsAuthoritative && (now - lastMcpProbeAt < MCP_PROBE_TTL_MS)) {
    return lastPageState.availableMcps || [];
  }
  const found = await pageTabs();
  if (!force && found.tabs.length === 0) return lastPageState.availableMcps || [];
  mcpProbeBusy = true;
  let probeTabId = null;
  try {
    const baseUrl = resolveAccountBaseUrl(found.tabs);
    const connectorsUrl = baseUrl + "customize/connectors";
    const created = await chrome.tabs.create({ url: connectorsUrl, active: false });
    if (!created || typeof created.id !== "number") return lastPageState.availableMcps || [];
    probeTabId = created.id;
    try {
      if (chrome.storage && chrome.storage.session) {
        await chrome.storage.session.set({ probeTabId });
      }
    } catch (_) {}
    const readyTab = await waitForTab(probeTabId, 20000);
    if (!readyTab) return lastPageState.availableMcps || [];
    await ensureContentScript(probeTabId);
    const result = await chrome.tabs.sendMessage(probeTabId, { type: "SCRAPE_CONNECTORS" }).catch(() => null);
    if (result && result.ok && result.authoritative && Array.isArray(result.mcps)) {
      const cleaned = mergeUniqueMcps(result.mcps, []);
      lastPageState = {
        ...lastPageState,
        availableMcps: cleaned,
      };
      connectorsAuthoritative = true;
      lastMcpProbeAt = Date.now();
      lastMcpProbeAccount = result.account || currentAccount || lastMcpProbeAccount;
      if (chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === "function") {
        try {
          await Promise.resolve(chrome.storage.local.set({
            cachedMcps: cleaned,
            cachedMcpsAt: lastMcpProbeAt,
            cachedMcpsAccount: lastMcpProbeAccount,
            cachedMcpsSchema: 5,
          }));
        } catch (_) {}
      }
    } else if (result && result.ok && Array.isArray(result.mcps) && result.mcps.length > 0) {
      lastPageState = {
        ...lastPageState,
        availableMcps: mergeUniqueMcps(lastPageState.availableMcps || [], result.mcps),
      };
    }
    return lastPageState.availableMcps || [];
  } catch (_) {
    return lastPageState.availableMcps || [];
  } finally {
    if (probeTabId !== null && chrome.tabs && typeof chrome.tabs.remove === "function") {
      try { await Promise.resolve(chrome.tabs.remove(probeTabId)); } catch (_) {}
    }
    try {
      if (chrome.storage && chrome.storage.session) {
        await chrome.storage.session.set({ probeTabId: null });
      }
    } catch (_) {}
    mcpProbeBusy = false;
  }
}
async function statusForPoll() {
  const found = await pageTabs();
  return {
    ...found,
    hasGeminiTab: found.tabs.length > 0,
    blockedReason: lastPageState.blockedReason || "",
    account: lastPageState.account || "",
    availableMcps: Array.isArray(lastPageState.availableMcps) ? lastPageState.availableMcps : [],
    authoritativeMcps: connectorsAuthoritative,
    availableModels: Array.isArray(lastPageState.availableModels) ? lastPageState.availableModels : [],
    extensionVersion: chrome.runtime.getManifest().version,
  };
}
async function getOrOpenTaskTab(task) {
  const all = await pageTabs();
  const effectiveMode = task.mode === "chat" ? "chat" : "task";
  const baseUrl = resolveAccountBaseUrl(all.tabs);
  const agentHomeUrl = baseUrl + "agent";
  const appHomeUrl = baseUrl + "app";
  const rawWanted = typeof task.chatUrl === "string" ? task.chatUrl.trim() : "";

  if (effectiveMode === "task" && !agentRouteUnsupported) {
    const wanted = isAgentUrl(rawWanted) ? rawWanted : "";
    const targetUrl = wanted || agentHomeUrl;
    if (wanted) {
      const exact = all.tabs.find(tab => (tab.url || "").split("#")[0] === wanted.split("#")[0]);
      if (exact) return { tab: exact, targetUrl: "" };
    }
    const existingAgent = all.tabs.find(tab => isAgentUrl(tab.url || ""));
    if (existingAgent) {
      const same = (existingAgent.url || "").split("#")[0] === targetUrl.split("#")[0];
      return { tab: existingAgent, targetUrl: same ? "" : targetUrl };
    }
    const reusableHome = all.tabs.find(tab => isAppHomeUrl(tab.url || ""));
    if (reusableHome) {
      return { tab: reusableHome, targetUrl };
    }
    const created = await chrome.tabs.create({ url: targetUrl, active: true });
    activeTabId = created.id;
    await saveSessionState();
    await waitForTab(created.id, 45000);
    return { tab: await chrome.tabs.get(created.id), targetUrl: "" };
  }

  const fallbackSessionUrl = (effectiveMode === "task" && agentRouteUnsupported && task.sessionUuid)
    ? (agentFallbackChatBySession.get(task.sessionUuid) || "")
    : "";
  const wantedChat = isAppChatUrl(rawWanted) ? rawWanted : (isAppChatUrl(fallbackSessionUrl) ? fallbackSessionUrl : "");
  if (wantedChat) {
    const exact = all.tabs.find(tab => (tab.url || "").split("#")[0] === wantedChat.split("#")[0]);
    if (exact) return { tab: exact, targetUrl: "" };
    const reusableHome = all.tabs.find(tab => isAppHomeUrl(tab.url || ""));
    if (reusableHome) return { tab: reusableHome, targetUrl: wantedChat };
    const created = await chrome.tabs.create({ url: wantedChat, active: true });
    activeTabId = created.id;
    await saveSessionState();
    await waitForTab(created.id, 45000);
    return { tab: await chrome.tabs.get(created.id), targetUrl: "" };
  }

  const reusableAppHome = all.tabs.find(tab => isAppHomeUrl(tab.url || ""));
  if (reusableAppHome) return { tab: reusableAppHome, targetUrl: "" };
  const created = await chrome.tabs.create({ url: appHomeUrl, active: true });
  activeTabId = created.id;
  await saveSessionState();
  await waitForTab(created.id, 45000);
  return { tab: await chrome.tabs.get(created.id), targetUrl: "" };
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
    if (response && response.cancelRequested) {
      cancelIds.add(taskId);
      if (activeTabId !== null) await chrome.tabs.sendMessage(activeTabId, { type: "CANCEL_TASK", taskId }).catch(() => {});
    }
    return response;
  } catch (_) { return { ok: false, cancelRequested: cancelIds.has(taskId) }; }
}
async function finish(taskId, status, result = {}) {
  try { await bridgeRequest("/api/ext/tasks/" + encodeURIComponent(taskId) + "/finish", { method: "POST", body: JSON.stringify({ status, ...result }) }, false); } catch (_) {}
  if (activeTaskId === taskId) {
    activeTaskId = null;
    activeTabId = null;
    await saveSessionState();
  }
  cancelIds.delete(taskId);
}
async function readReference(taskId, reference) {
  const cfg = await config();
  const response = await timeoutFetch(cfg.serverUrl + "/api/ext/tasks/" + encodeURIComponent(taskId) + "/ref/" + encodeURIComponent(String(reference.idx)), { headers: { "X-Bridge-Token": cfg.token }, cache: "no-store" }, 30000);
  if (!response.ok) throw new Error("reference_http_" + response.status);
  return { ...reference, b64: bytesToBase64(new Uint8Array(await response.arrayBuffer())) };
}
async function uploadArtifact(taskId, tabId, item, index) {
  const upgraded = upgradeGoogleImageUrl(item.url || "") || item.url;
  const message = await chrome.tabs.sendMessage(tabId, { type: "FETCH_ARTIFACT", url: upgraded, kind: item.kind || "image" });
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
  await saveSessionState();
  try {
    const resolved = await getOrOpenTaskTab(task);
    const tab = resolved && resolved.tab;
    if (!tab || typeof tab.id !== "number") throw new Error("gemini_tab_open_failed");
    activeTabId = tab.id;
    await saveSessionState();
    if (resolved.targetUrl) {
      const progressUrl = isAgentUrl(resolved.targetUrl) || isAppChatUrl(resolved.targetUrl) ? resolved.targetUrl : "";
      await reportProgress(task.id, { stage: "opening_chat", chatUrl: progressUrl, thinkingText: "", responseText: "" });
      await chrome.tabs.update(tab.id, { url: resolved.targetUrl });
      if (!await waitForTab(tab.id, 45000)) throw new Error("chat_unavailable");
    }
    await ensureContentScript(tab.id);
    if (cancelIds.has(task.id)) throw new Error("cancelled");
    const refs = [];
    for (const item of Array.isArray(task.refs) ? task.refs : []) refs.push(await readReference(task.id, item));
    let currentTab = await chrome.tabs.get(tab.id).catch(() => tab);
    let result = await chrome.tabs.sendMessage(tab.id, {
      type: "RUN_TASK",
      task: { ...task, refs, ...(agentRouteUnsupported && task.mode !== "chat" ? { forceAppTaskMode: true } : {}) },
    });
    if (result && !result.ok && result.fallbackToApp && task.mode !== "chat") {
      agentRouteUnsupported = true;
      const allNow = await pageTabs();
      const baseNow = resolveAccountBaseUrl(allNow.tabs);
      const fallbackUrl = (task.sessionUuid && agentFallbackChatBySession.get(task.sessionUuid)) || (baseNow + "app");
      await reportProgress(task.id, { stage: "opening_chat", chatUrl: isAppChatUrl(fallbackUrl) ? fallbackUrl : "", thinkingText: "", responseText: "" });
      await chrome.tabs.update(tab.id, { url: fallbackUrl });
      if (!await waitForTab(tab.id, 45000)) throw new Error("chat_unavailable");
      await ensureContentScript(tab.id);
      if (cancelIds.has(task.id)) throw new Error("cancelled");
      currentTab = await chrome.tabs.get(tab.id).catch(() => tab);
      result = await chrome.tabs.sendMessage(tab.id, {
        type: "RUN_TASK",
        task: { ...task, refs, forceAppTaskMode: true },
      });
    }
    if (!result || !result.ok) {
      const reason = result && result.reason || "task_failed";
      const status = reason === "cancelled" || cancelIds.has(task.id) ? "cancelled" : (result && result.blocked ? "blocked" : "failed");
      const fallbackUrl = result && result.chatUrl || (isAgentUrl(currentTab.url) || isAppChatUrl(currentTab.url) ? currentTab.url.split("#")[0] : "");
      await finish(task.id, status, {
        text: result && result.responseText || "",
        thinkingText: result && result.thinkingText || "",
        errorCode: reason,
        errorMessage: result && result.message || "Gemini Web task failed",
        chatUrl: fallbackUrl,
      });
      return;
    }
    const artifacts = [];
    const items = Array.isArray(result.artifacts) ? result.artifacts : [];
    for (let index = 0; index < items.length; index++) {
      try { artifacts.push(await uploadArtifact(task.id, tab.id, items[index], index)); }
      catch (_) {}
    }
    const latestTab = await chrome.tabs.get(tab.id).catch(() => currentTab);
    const settledUrl = result.chatUrl || (isAgentUrl(latestTab.url) || isAppChatUrl(latestTab.url) ? latestTab.url.split("#")[0] : "");
    if (agentRouteUnsupported && task.mode !== "chat" && task.sessionUuid && isAppChatUrl(settledUrl)) {
      agentFallbackChatBySession.set(task.sessionUuid, settledUrl);
    }
    await finish(task.id, "completed", { text: result.responseText || "", thinkingText: result.thinkingText || "", chatUrl: settledUrl, artifacts });
  } catch (error) {
    const isCancelled = cancelIds.has(task.id) || String(error && error.message || "") === "cancelled";
    await finish(task.id, isCancelled ? "cancelled" : "failed", {
      text: "",
      thinkingText: "",
      errorCode: isCancelled ? "cancelled" : "extension_error",
      errorMessage: String(error && error.message || error).slice(0, 1000),
      chatUrl: "",
    });
  }
}
async function poll() {
  if (pollBusy) return;
  pollBusy = true;
  try {
    await restoreSessionState();
    const state = await statusForPoll();
    const response = await bridgeRequest("/api/ext/poll", {
      method: "POST",
      body: JSON.stringify({
        activeTabs: state.activeTabs,
        hasGeminiTab: state.hasGeminiTab,
        activeChatUrls: state.activeChatUrls,
        availableMcps: state.availableMcps,
        authoritativeMcps: state.authoritativeMcps,
        availableModels: state.availableModels,
        blockedReason: state.blockedReason,
        account: state.account,
        extensionVersion: state.extensionVersion,
      }),
      timeoutMs: 35000,
    });
    for (const taskId of Array.isArray(response.cancelTaskIds) ? response.cancelTaskIds : []) {
      cancelIds.add(taskId);
      if (activeTaskId === taskId && activeTabId !== null) {
        await chrome.tabs.sendMessage(activeTabId, { type: "CANCEL_TASK", taskId }).catch(() => {});
      }
    }
    if (response.task && !activeTaskId) {
      activeTaskId = response.task.id;
      await saveSessionState();
      void dispatch(response.task);
    } else if (!response.task && !activeTaskId && state.hasGeminiTab && !mcpProbeBusy) {
      const stale = !connectorsAuthoritative || (Date.now() - lastMcpProbeAt > MCP_PROBE_TTL_MS);
      if (stale) void probeInstalledConnectors(false);
    }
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
      ? (message.authoritativeConnectors
          ? mergeUniqueMcps(message.availableMcps, [])
          : mergeUniqueMcps(lastPageState.availableMcps || [], message.availableMcps))
      : (lastPageState.availableMcps || []);
    if (message.authoritativeConnectors) {
      connectorsAuthoritative = true;
      lastMcpProbeAt = Date.now();
      if (chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === "function") {
        try { Promise.resolve(chrome.storage.local.set({ cachedMcps: incomingMcps, cachedMcpsAt: lastMcpProbeAt })).catch(() => {}); } catch (_) {}
      }
    }
    const incomingModels = Array.isArray(message.availableModels) && message.availableModels.length > 0
      ? message.availableModels.slice(0, 16)
      : (lastPageState.availableModels || []);
    if (Array.isArray(message.availableModels) && message.availableModels.length > 0 && chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === "function") {
      try { Promise.resolve(chrome.storage.local.set({ cachedModels: incomingModels })).catch(() => {}); } catch (_) {}
    }
    if (sender.tab && sender.tab.id === activeTabId || !activeTaskId) {
      lastPageState = {
        blockedReason: String(message.blockedReason || ""),
        account: String(message.account || lastPageState.account || ""),
        availableMcps: incomingMcps,
        availableModels: incomingModels,
      };
    } else {
      lastPageState = { ...lastPageState, availableMcps: incomingMcps, availableModels: incomingModels };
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
  if (message && message.type === "GET_ORBIS_CONTEXT") {
    const q = "?chatUrl=" + encodeURIComponent(String(message.chatUrl || ""));
    void bridgeRequest("/api/ext/context" + q, { method: "GET", timeoutMs: 8000 })
      .then(data => sendResponse({ ok: true, context: data.context }))
      .catch(error => sendResponse({ ok: false, error: String(error && error.message || error) }));
    return true;
  }
  if (message && message.type === "SET_ORBIS_CONTEXT") {
    void bridgeRequest("/api/ext/context", { method: "POST", body: JSON.stringify(message.update || {}), timeoutMs: 10000 })
      .then(data => { schedulePoll(); sendResponse({ ok: true, context: data.context }); })
      .catch(error => sendResponse({ ok: false, error: String(error && error.message || error) }));
    return true;
  }
  if (message && message.type === "BROWSE_ORBIS_DIR") {
    const q = message.path ? "?path=" + encodeURIComponent(String(message.path)) : "";
    void bridgeRequest("/api/ext/browse" + q, { method: "GET", timeoutMs: 10000 })
      .then(data => sendResponse({ ok: true, browse: data.browse }))
      .catch(error => sendResponse({ ok: false, error: String(error && error.message || error) }));
    return true;
  }
  if (message && message.type === "REFRESH_ORBIS_MCPS") {
    void probeInstalledConnectors(true)
      .then(mcps => { schedulePoll(); sendResponse({ ok: true, availableMcps: mcps }); })
      .catch(error => sendResponse({ ok: false, error: String(error && error.message || error) }));
    return true;
  }
  if (message && message.type === "NAVIGATE_GEMINI_MODE") {
    const tabId = sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
    if (tabId === null) { sendResponse({ ok: false, error: "no_sender_tab" }); return false; }
    void pageTabs().then(found => {
      const base = resolveAccountBaseUrl(found.tabs);
      const targetUrl = (message.mode === "task" && !agentRouteUnsupported) ? base + "agent" : base + "app";
      return chrome.tabs.update(tabId, { url: targetUrl });
    }).then(() => sendResponse({ ok: true })).catch(err => sendResponse({ ok: false, error: String(err && err.message || err) }));
    return true;
  }
  if (message && message.type === "NAVIGATE_GEMINI_URL") {
    const tabId = sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
    if (tabId === null) { sendResponse({ ok: false, error: "no_sender_tab" }); return false; }
    try {
      const parsed = new URL(String(message.url || ""));
      if (parsed.origin !== GEMINI_ORIGIN) {
        sendResponse({ ok: false, error: "invalid_origin" });
        return false;
      }
      void chrome.tabs.update(tabId, { url: parsed.toString() })
        .then(() => sendResponse({ ok: true }))
        .catch(err => sendResponse({ ok: false, error: String(err && err.message || err) }));
      return true;
    } catch (_) {
      sendResponse({ ok: false, error: "invalid_url" });
      return false;
    }
  }
  if (message && message.type === "CONFIG_UPDATED") { schedulePoll(); sendResponse({ ok: true }); }
  return false;
});
schedulePoll();
`;

const CONTENT_JS = String.raw`
(() => {
  const EXTENSION_VERSION = (() => {
    try { return chrome.runtime.getManifest().version || "1.2.0"; } catch (_) { return "1.2.0"; }
  })();
  if (window.__orbisGeminiWebBridge && typeof window.__orbisGeminiWebBridge.dispose === "function") {
    try { window.__orbisGeminiWebBridge.dispose(); } catch (_) {}
  }

  const SELECTORS = {
    composer: [
      'rich-textarea div[contenteditable="true"]',
      'rich-textarea [contenteditable="plaintext-only"]',
      'rich-textarea [contenteditable]:not([contenteditable="false"])',
      '.route-island-host textarea:not([disabled]):not([readonly])',
      '.route-island-host div[contenteditable="true"]',
      '.route-island-host [contenteditable="plaintext-only"]',
      '.route-island-host [contenteditable]:not([contenteditable="false"])',
      '.route-island-host [role="textbox"]:not([aria-disabled="true"])',
      'div[contenteditable="true"][role="textbox"]',
      '[contenteditable="plaintext-only"][role="textbox"]',
      '[role="textbox"][contenteditable]:not([contenteditable="false"])',
      'div[contenteditable="true"][aria-label*="Gemini" i]',
      'textarea[aria-label]',
      'textarea[placeholder]',
      'main textarea:not([disabled]):not([readonly])',
      'mat-sidenav-content textarea:not([disabled]):not([readonly])',
      'main [contenteditable="true"], main [contenteditable="plaintext-only"]',
      'mat-sidenav-content [contenteditable="true"], mat-sidenav-content [contenteditable="plaintext-only"]',
    ],
    sendButton: [
      'button[aria-label*="Send" i]',
      'button[aria-label*="发送"]',
      'button[aria-label*="Submit" i]',
      'button[aria-label*="提交"]',
      'button.send-button',
      'button[data-test-id="send-button"]',
    ],
    stopButton: [
      'button[aria-label*="Stop" i]',
      'button[aria-label*="停止"]',
      'button[data-test-id="stop-button"]',
    ],
    newChatButton: [
      'a[aria-label*="New chat" i]',
      'button[aria-label*="New chat" i]',
      'a[aria-label*="发起新对话"]',
      'button[aria-label*="新对话"]',
      '[data-test-id="new-chat-button"]',
    ],
    responseContainers: [
      'section[data-test-id="model-response"]',
      'model-response',
      '[data-message-author-role="model"]',
      'message-content',
      '.model-response-text',
    ],
    thoughtContainers: [
      'model-thoughts',
      '[data-test-id*="thought"]',
      '.thoughts-container',
    ],
    fileInput: ['input[type="file"]'],
    agentReplyButtons: [
      'button[aria-label="Reply to message"]',
      'button[aria-label*="Reply to message" i]',
      'button[aria-label="回复消息"]',
      'button[aria-label*="回复此消息"]',
    ],
  };
  const MENTION_OPTION_SELECTOR = [
    '.cdk-overlay-container [role="option"]',
    '.cdk-overlay-container [role="menuitem"]',
    '.cdk-overlay-container [role="menuitemcheckbox"]',
    '.cdk-overlay-container mat-option',
    '.cdk-overlay-container mat-list-option',
    '.cdk-overlay-container .mat-mdc-option',
    '.cdk-overlay-container .mat-mdc-menu-item',
    '[role="menu"] [role="menuitem"]',
    '[role="listbox"] [role="option"]',
    'mat-option',
    '.mat-mdc-option',
    '[data-test-id*="mention"]',
  ].join(", ");
  const BUILTIN_NON_MCP_RE = /^(?:google\s*(?:workspace|flights|hotels|maps|drive|docs|sheets|slides|keep|tasks|calendar|photos|contacts|password\s*manager)?|contacts|gemini\s*notebook|personal\s*intelligence(?:\s*suite)?|verify\s*ai|search\s*services|spotify|github|youtube(?:\s*music)?|gmail|upload(?:\s*(?:files?|images?|&\s*tools))?|上传(?:文件|图片|和工具)?|task\s*mode|任务模式|agent(?:\s*new)?|deep\s*research|深度研究|guided\s*learning|canvas|gems?|saved\s*info|more\s*tools|更多工具|thinking\s*level|思考(?:深度|强度|级别|水平)|more_horiz|more_vert|expand_more|expand_less|chevron_right|chevron_left|arrow_drop_down|open_in_new|close|add|check|delete|edit|settings|tune|search|menu)$/iu;
  const ALLOW_PATTERNS = [
    /^(?:在此对话中允许|在此聊天中允许|本次对话允许|Allow\s+in\s+this\s+chat|Allow\s+for\s+this\s+chat)$/iu,
    /^(?:允许一次|仅允许一次|Allow\s+once|Allow\s+this\s+time)$/iu,
    /^(?:允许|确认运行|继续执行|Allow|Confirm|Run\s+tool)$/iu,
    /^(?:始终允许|总是允许|Always\s+allow)$/iu,
  ];
  const REJECT_PATTERN = /^(?:拒绝|不允许|取消|Deny|Don['’]t\s+allow|Do\s+not\s+allow|Reject|Cancel)$/iu;
  const FEEDBACK_BUTTON_RE = /(?:good\s*response|bad\s*response|copy|share|more|modify|listen|show\s*thoughts|hide\s*thoughts|reply\s*to\s*message|赞|踩|复制|分享|更多|修改|朗读|显示思路|隐藏思路|回复消息)/iu;

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let disposed = false;
  let activeTask = null;
  let activeTaskStartedAt = 0;
  let cancelTaskId = null;
  let passiveTimer = null;
  let uiTimer = null;
  let priorUserCount = 0;
  let priorResponseCount = 0;
  let passivePending = false;
  let passiveStable = 0;
  let passiveSig = "";
  let discoveredMcps = new Set();
  let discoveredModels = [];
  const clickedApprovalAt = new WeakMap();
  const MAX_TEXT = 500000;

  function isAgentRoute() {
    return /^\/(?:u\/\d+\/)?agent(?:\/|$)/i.test(location.pathname);
  }
  function isConnectorsRoute() {
    return /^\/(?:u\/\d+\/)?customize\/connectors(?:\/|$)/i.test(location.pathname);
  }
  function isCustomizeRoute() {
    return /^\/(?:u\/\d+\/)?customize(?:\/|$)/i.test(location.pathname);
  }
  function currentChatUrl() {
    if (/^\/(?:u\/\d+\/)?app\/[A-Za-z0-9_-]+/.test(location.pathname)) return location.href.split("#")[0];
    if (/^\/(?:u\/\d+\/)?agent(?:\/[A-Za-z0-9_-]+)?\/?$/.test(location.pathname)) return location.href.split("#")[0];
    return "";
  }

  function visible(node) {
    if (!node || !node.isConnected) return false;
    const style = getComputedStyle(node), rect = node.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
  }
  function first(selectors, root = document, mustBeVisible = true) {
    for (const selector of selectors) {
      for (const node of root.querySelectorAll(selector)) {
        if (node.closest && node.closest("#orbis-gemini-web-bar-host, #orbis-gemini-web-sidebar-host")) continue;
        if (!mustBeVisible || visible(node)) return node;
      }
    }
    return null;
  }
  function all(selectors, root = document) {
    const result = [];
    for (const selector of selectors) {
      for (const node of root.querySelectorAll(selector)) {
        if (node.closest && node.closest("#orbis-gemini-web-bar-host, #orbis-gemini-web-sidebar-host")) continue;
        if (!result.includes(node)) result.push(node);
      }
    }
    return result;
  }
  function text(node) { return (node && node.innerText || "").replace(/\u00a0/g, " ").trim().slice(0, MAX_TEXT); }
  function labelOf(node) { return (((node && node.getAttribute && node.getAttribute("aria-label")) || "") + " " + text(node)).replace(/\s+/g, " ").trim(); }
  function primaryLineOf(node) {
    const raw = text(node) || (node && node.getAttribute && node.getAttribute("aria-label")) || "";
    const lines = raw.split(/\r?\n/).map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean);
    return lines[0] || "";
  }
  function normalizeMcpName(value) {
    return String(value || "").replace(/^@+/, "").replace(/[·•\-_:]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
  }
  function escapeRegex(value) {
    return String(value || "").replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
  }
  function isNonConnectorMentionGroup(node) {
    if (!node || !node.closest) return false;
    const group = node.closest('[role="group"]');
    if (!group) return false;
    const groupLabel = ((group.getAttribute("aria-label") || "") + " " + (group.querySelector("h1,h2,h3,h4,[class*='header'],[class*='label']")?.textContent || "")).trim();
    return /\b(?:skills?|styles?)\b|技能|风格/i.test(groupLabel);
  }
  function recordDiscoveredMcp(raw, trustedCustomConnector = false, optionNode = null) {
    if (optionNode && isNonConnectorMentionGroup(optionNode)) return;
    const cleaned = String(raw || "").replace(/^@+/, "").split(/\r?\n/)[0].replace(/\s*[·•]\s*/g, " ").replace(/\s+/g, " ").trim();
    if (!cleaned || cleaned.length < 2 || cleaned.length > 96 || BUILTIN_NON_MCP_RE.test(cleaned)) return;
    if (trustedCustomConnector || /^orbis\b/i.test(cleaned) || /\bmcp\b/i.test(cleaned)) {
      discoveredMcps.add(cleaned);
    }
  }

  function isSidebarOrChatHistoryNode(node) {
    if (!node || !node.closest) return false;
    if (node.closest('conversations-list, mat-sidenav, nav, aside, [role="navigation"], a[href], #orbis-gemini-web-bar-host, #orbis-gemini-web-sidebar-host')) {
      return true;
    }
    let row = node.parentElement;
    for (let depth = 0; row && row !== document.body && depth < 5; depth++) {
      if (row.tagName === "MAIN" || row.tagName === "MAT-SIDENAV-CONTENT") break;
      const moreBtns = row.querySelectorAll
        ? row.querySelectorAll('button[aria-label*="More options" i], button[aria-label*="更多选项"], [role="button"][aria-label*="More options" i], [role="button"][aria-label*="更多选项"]').length
        : 0;
      if (moreBtns > 1) break;
      if (row.querySelector && row.querySelector('a[href*="/app/"], a[href*="/gem/"], a[href*="/agent/"]')) {
        return true;
      }
      row = row.parentElement;
    }
    return false;
  }

  function cleanCardPrimaryLine(card) {
    if (!card || !card.cloneNode) return "";
    const clone = card.cloneNode(true);
    if (clone.querySelectorAll) {
      for (const junk of clone.querySelectorAll('button, [role="button"], mat-icon, .mat-icon, .google-symbols, .material-icons, [aria-hidden="true"], svg')) {
        junk.remove();
      }
    }
    const raw = (clone.innerText || clone.textContent || "").replace(/\u00a0/g, " ");
    const lines = raw.split(/\r?\n/).map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean);
    return lines[0] || "";
  }

  function scrapeConnectorsFromDom() {
    if (!isConnectorsRoute()) return [];
    const found = [];
    const seen = new Set();
    const customHeadingRe = /^(?:Custom\s*apps|自定义应用|Custom\s*connectors|自定义连接器|自定义工具)$/iu;
    const pushName = raw => {
      const cleaned = String(raw || "").replace(/^@+/, "").replace(/^[“”"']+|[“”"']+$/gu, "").replace(/\s+/g, " ").trim();
      const key = normalizeMcpName(cleaned);
      if (!cleaned || cleaned.length < 2 || cleaned.length > 96 || !key || seen.has(key) || BUILTIN_NON_MCP_RE.test(cleaned)) return;
      if (customHeadingRe.test(cleaned) || /^(?:Add|添加|Manage|管理|More\s*options|更多选项)$/iu.test(cleaned)) return;
      seen.add(key);
      found.push(cleaned);
    };

    for (const btn of document.querySelectorAll('button[aria-label], [role="button"][aria-label]')) {
      if (!visible(btn) || isSidebarOrChatHistoryNode(btn)) continue;
      const aria = (btn.getAttribute("aria-label") || "").trim();
      const enMatch = /^More\s+options\s+for\s+(.+)$/i.exec(aria);
      if (enMatch && enMatch[1]) {
        pushName(enMatch[1]);
        continue;
      }
      const zhMatch = /^(?:针对\s*[“"']?(.+?)[”"']?\s*的更多选项|(.+?)的更多选项|更多选项[：:\s]+(.+))$/u.exec(aria);
      if (zhMatch && (zhMatch[1] || zhMatch[2] || zhMatch[3])) {
        pushName(zhMatch[1] || zhMatch[2] || zhMatch[3]);
      }
    }

    const headings = Array.from(document.querySelectorAll("h1, h2, h3, h4, div, span")).filter(el => {
      if (!visible(el) || isSidebarOrChatHistoryNode(el)) return false;
      const t = (el.textContent || "").trim();
      return customHeadingRe.test(t) && el.children.length === 0;
    });
    for (const heading of headings) {
      let section = heading.parentElement;
      for (let depth = 0; section && section !== document.body && depth < 5; depth++) {
        const buttons = Array.from(section.querySelectorAll('button[aria-label], [role="button"][aria-label]')).filter(btn =>
          visible(btn) &&
          !isSidebarOrChatHistoryNode(btn) &&
          Boolean(heading.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING) &&
          /(?:More\s+options|更多选项)/iu.test(btn.getAttribute("aria-label") || "")
        );
        if (buttons.length > 0) {
          for (const btn of buttons) {
            let card = btn.parentElement;
            for (let up = 0; card && card !== section && up < 5; up++) {
              if (card.contains(heading)) break;
              const multi = card.querySelectorAll && card.querySelectorAll('button[aria-label*="More options" i], button[aria-label*="更多选项"]').length > 1;
              if (multi) break;
              const title = cleanCardPrimaryLine(card);
              if (title && !customHeadingRe.test(title)) {
                pushName(title);
                break;
              }
              card = card.parentElement;
            }
          }
          break;
        }
        section = section.parentElement;
      }
    }
    for (const name of found) discoveredMcps.add(name);
    return found;
  }

  async function scrapeInstalledConnectorsWithWait() {
    const start = Date.now();
    const deadline = start + 7000;
    let best = [];
    let authoritative = false;
    while (Date.now() < deadline) {
      best = scrapeConnectorsFromDom();
      const hasConnectorsSection = Array.from(document.querySelectorAll("h1, h2, h3, h4, div, span")).some(el =>
        visible(el) && /^(?:Custom\s*apps|自定义应用|Installed\s*\(\d+\)|已安装)/i.test((el.textContent || "").trim())
      );
      if (best.length > 0) {
        await sleep(250);
        best = scrapeConnectorsFromDom();
        authoritative = true;
        break;
      }
      if (hasConnectorsSection && Date.now() - start >= 1500) {
        await sleep(250);
        best = scrapeConnectorsFromDom();
        authoritative = true;
        break;
      }
      await sleep(250);
    }
    return { mcps: best, authoritative };
  }

  function cleanUserTextString(rawText) {
    return String(rawText || "")
      .replace(/\u00a0/g, " ")
      .replace(/^(?:你说|You said)\s+/iu, "")
      .replace(/^(?:@Orbis[^\n]*\s+)+/iu, "")
      .replace(/\s*\[Orbis Workspace:[^\]]*\]\s*/giu, " ")
      .replace(/^(?:@Orbis[^\n]*\s+)+/iu, "")
      .trim()
      .slice(0, MAX_TEXT);
  }
  function userQueryText(node) {
    if (!node) return "";
    const body = (node.querySelector && (node.querySelector(".query-text") || node.querySelector('[data-test-id*="user-query"]'))) || node;
    const clone = body.cloneNode(true);
    for (const hidden of clone.querySelectorAll('.cdk-visually-hidden, [class*="visually-hidden"], [aria-hidden="true"], .sr-only, button, [role="button"]')) hidden.remove();
    return cleanUserTextString(clone.innerText || clone.textContent || "");
  }
  function markdown(node) {
    if (!node) return "";
    const candidates = Array.from(node.querySelectorAll('message-content .markdown, .markdown.markdown-main-panel')).filter(visible);
    const topRoots = candidates.length > 0
      ? candidates.filter(el => !candidates.some(other => other !== el && other.contains(el)))
      : [node.querySelector && node.querySelector("message-content") || node];
    const bt = String.fromCharCode(96), fence = bt + bt + bt;
    const skipSelector = [
      '.cdk-visually-hidden',
      '[class*="visually-hidden"]',
      '.sr-only',
      '[aria-live]',
      '[role="status"]',
      'model-thoughts',
      '[data-test-id*="thought"]',
      '.thoughts-container',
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
      const langCandidates = [
        el.getAttribute("language"),
        el.getAttribute("data-language"),
        code.getAttribute("data-language"),
        code.className && code.className.match ? code.className.match(/language-([\w+#.-]+)/)?.[1] : "",
        decText,
      ];
      for (const raw of langCandidates) {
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
    const serialized = topRoots.map(walk).filter(part => part && part.trim()).join("\n\n")
      .replace(/^(?:Gemini\s+replied|Gemini\s*已回复)\s*/iu, "")
      .replace(/\n*(?:Gemini\s+replied|Gemini\s*已回复)\s*$/iu, "")
      .replace(/\n*(?:登录(?:后使用)?\s*Google\s*账号[^\n]*保存聊天记录[\s\S]*|Sign in to save your chats[\s\S]*)$/iu, "")
      .replace(/\n*下一步可以深入或扩展这些方向[：:]\s*$/u, "")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, MAX_TEXT);
    return serialized;
  }

  function extractAgentTurns() {
    const root = document.querySelector(".route-island-host") || document.querySelector("main") || document.body;
    const composer = findComposer();
    const replySelector = SELECTORS.agentReplyButtons.join(", ");
    const replyButtons = all(SELECTORS.agentReplyButtons, root).filter(visible);
    const turns = [];
    const seenRows = new Set();
    const paneRect = root.getBoundingClientRect();

    function findPrimaryTextBounds(row) {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      let minLeft = Infinity, maxRight = -Infinity, foundText = false;
      let current;
      while ((current = walker.nextNode())) {
        const val = (current.nodeValue || "").trim();
        if (!val) continue;
        const parent = current.parentElement;
        if (!parent || !visible(parent)) continue;
        if (parent.closest('button, [role="button"], [aria-hidden="true"], .sr-only, [role="status"], [aria-live]')) continue;
        if (/^(?:Gemini\s+replied|Gemini\s*已回复)$/iu.test(val)) continue;
        const range = document.createRange();
        range.selectNodeContents(current);
        const rect = range.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          minLeft = Math.min(minLeft, rect.left);
          maxRight = Math.max(maxRight, rect.right);
          foundText = true;
        }
      }
      return foundText ? { left: minLeft, right: maxRight } : null;
    }

    let messageListParent = null;
    for (const replyBtn of replyButtons) {
      let row = replyBtn.parentElement;
      let candidateRow = null;
      while (row && row !== root) {
        if (composer && row.contains(composer)) break;
        const replyCount = row.querySelectorAll(replySelector).length;
        if (replyCount > 1) {
          messageListParent = row;
          break;
        }
        const style = getComputedStyle(row);
        if (style.overflowY === "auto" || style.overflowY === "scroll") {
          messageListParent = row;
          break;
        }
        candidateRow = row;
        row = row.parentElement;
      }
      const turnNode = candidateRow || replyBtn.parentElement;
      if (!turnNode || seenRows.has(turnNode)) continue;
      seenRows.add(turnNode);
      if (!messageListParent && turnNode.parentElement && turnNode.parentElement !== root && (!composer || !turnNode.parentElement.contains(composer))) {
        messageListParent = turnNode.parentElement;
      }
      const textBounds = findPrimaryTextBounds(turnNode);
      const replyRect = replyBtn.getBoundingClientRect();
      let role = "assistant";
      if (textBounds) {
        const replyIsLeftOfText = replyRect.left < textBounds.left - 6;
        const rightAlignedInPane = paneRect.width > 300 &&
          textBounds.left > paneRect.left + paneRect.width * 0.34 &&
          (paneRect.right - textBounds.right) < Math.max(120, paneRect.width * 0.16);
        if (replyIsLeftOfText || rightAlignedInPane) role = "user";
      }
      turns.push({ role, node: turnNode, streaming: false });
    }

    if (!messageListParent) {
      const composerBox = composer ? composerContainer(composer) : null;
      const scrollCandidates = Array.from(root.querySelectorAll("div, section, main")).filter(el => {
        if (!visible(el)) return false;
        if (composerBox && (el === composerBox || el.contains(composerBox) || composerBox.contains(el))) return false;
        if (el.id === "orbis-gemini-web-bar-host" || el.closest("#orbis-gemini-web-bar-host")) return false;
        const st = getComputedStyle(el);
        return (st.overflowY === "auto" || st.overflowY === "scroll") && el.children.length > 0;
      });
      if (scrollCandidates.length > 0) {
        scrollCandidates.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return (rb.width * rb.height) - (ra.width * ra.height);
        });
        const bubbleContentTagRe = /^(?:P|PRE|UL|OL|TABLE|BLOCKQUOTE|H[1-6]|CODE|SPAN|STRONG|EM|A|BUTTON)$/iu;
        const hasDirectText = el => Array.from(el.childNodes || []).some(
          n => n.nodeType === Node.TEXT_NODE && Boolean((n.nodeValue || "").trim())
        );
        let container = scrollCandidates[0];
        let unwrapDepth = 0;
        while (
          unwrapDepth < 2 &&
          container.children.length === 1 &&
          container.firstElementChild &&
          container.firstElementChild.tagName === "DIV"
        ) {
          if (hasDirectText(container)) break;
          const onlyChild = container.firstElementChild;
          const parentRect = container.getBoundingClientRect();
          const childRect = onlyChild.getBoundingClientRect();
          if (parentRect.width > 0 && childRect.width > 0 && childRect.width < parentRect.width * 0.75) break;
          if (hasDirectText(onlyChild)) break;
          if (Array.from(onlyChild.children || []).some(ch => bubbleContentTagRe.test(ch.tagName || ""))) break;
          container = onlyChild;
          unwrapDepth += 1;
        }
        messageListParent = container;
      } else if (composerBox && composerBox.parentElement) {
        const prev = Array.from(composerBox.parentElement.children).find(sib =>
          sib !== composerBox && sib.id !== "orbis-gemini-web-bar-host" && visible(sib) && sib.children.length > 0
        );
        if (prev) messageListParent = prev;
      }
    }

    if (messageListParent && messageListParent.children) {
      for (const child of Array.from(messageListParent.children)) {
        if (seenRows.has(child) || !visible(child)) continue;
        if (composer && child.contains(composer)) continue;
        if (child.id === "orbis-gemini-web-bar-host") continue;
        if (child.querySelector && child.querySelector(replySelector)) continue;
        const bounds = findPrimaryTextBounds(child);
        if (!bounds && mediaUrls(child).length === 0) continue;
        const rawText = markdown(child);
        if (!rawText && mediaUrls(child).length === 0) continue;
        const isRightUser = bounds && paneRect.width > 300 &&
          bounds.left > paneRect.left + paneRect.width * 0.38 &&
          (paneRect.right - bounds.right) < Math.max(120, paneRect.width * 0.16);
        turns.push({ role: isRightUser ? "user" : "assistant", node: child, streaming: !isRightUser });
      }
    }

    turns.sort((a, b) => (a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
    return turns;
  }

  function responses() {
    if (isAgentRoute()) {
      const turns = extractAgentTurns();
      if (turns.length > 0) return turns.filter(t => t.role === "assistant").map(t => t.node);
    }
    const raw = all(SELECTORS.responseContainers).filter(node => visible(node) && (text(node) || mediaUrls(node).length > 0));
    const topLevel = raw.filter(node => !raw.some(other => other !== node && other.contains(node)));
    topLevel.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
    return topLevel;
  }
  function snapshotConversation() {
    if (isAgentRoute()) {
      const turns = extractAgentTurns();
      const userTurns = turns.filter(t => t.role === "user");
      const assistantTurns = turns.filter(t => t.role === "assistant");
      const lastAssistant = assistantTurns.at(-1)?.node || null;
      return {
        isAgent: true,
        turns,
        userNodes: userTurns.map(t => t.node),
        userCount: userTurns.length,
        assistantNodes: assistantTurns.map(t => t.node),
        lastAssistant,
        lastAssistantText: lastAssistant ? markdown(lastAssistant) : "",
      };
    }
    const userNodes = Array.from(document.querySelectorAll("user-query"));
    const assistantNodes = responses();
    const lastAssistant = assistantNodes.at(-1) || null;
    return {
      isAgent: false,
      turns: [],
      userNodes,
      userCount: userNodes.length,
      assistantNodes,
      lastAssistant,
      lastAssistantText: lastAssistant ? markdown(lastAssistant) : "",
    };
  }
  function thoughts(scopeNode) {
    const root = scopeNode && scopeNode.querySelectorAll ? scopeNode : document;
    const raw = all(SELECTORS.thoughtContainers, root).filter(visible);
    const topLevel = raw.filter(node => !raw.some(other => other !== node && other.contains(node)));
    return topLevel.map(text).filter(Boolean).join("\n").slice(0, MAX_TEXT);
  }
  function isGenerating() {
    if (first(SELECTORS.stopButton)) return true;
    if (Array.from(document.querySelectorAll('[aria-busy="true"], [data-loading="true"]')).some(visible)) return true;
    if (isAgentRoute()) {
      const root = document.querySelector(".route-island-host");
      if (root && Array.from(root.querySelectorAll('[role="progressbar"], [aria-label*="Stop" i], [aria-label*="Cancel" i], [aria-label*="停止"]')).some(visible)) {
        return true;
      }
    }
    return false;
  }
  function isStoppedResponse(turnNode) {
    if (!turnNode) return false;
    const raw = text(turnNode);
    return /(?:You stopped this response|你已停止此回答|已停止生成)/iu.test(raw);
  }
  function inspectTurnConfirmationCard(turnNode) {
    if (!turnNode || !turnNode.querySelectorAll) return null;
    const buttons = Array.from(turnNode.querySelectorAll('button, [role="button"]')).filter(btn => {
      if (!visible(btn) || btn.disabled || btn.getAttribute("aria-disabled") === "true") return false;
      if (btn.closest("model-thoughts, .response-footer")) return false;
      const aria = btn.getAttribute("aria-label") || "";
      if (aria && FEEDBACK_BUTTON_RE.test(aria)) return false;
      return true;
    });
    if (buttons.length < 2) return null;
    let bestAllow = null;
    let bestPriority = 999;
    for (const btn of buttons) {
      const btnText = text(btn) || (btn.getAttribute("aria-label") || "").trim();
      if (!btnText || btnText.length > 48) continue;
      for (let prio = 0; prio < ALLOW_PATTERNS.length; prio++) {
        if (ALLOW_PATTERNS[prio].test(btnText) && prio < bestPriority) {
          let card = btn.parentElement;
          let depth = 0;
          let pairedReject = false;
          while (card && card !== turnNode && depth < 6) {
            const siblings = Array.from(card.querySelectorAll('button, [role="button"]')).filter(visible);
            if (siblings.some(other => other !== btn && REJECT_PATTERN.test(text(other) || (other.getAttribute("aria-label") || "").trim()))) {
              const hasQuestionInputs = card.querySelector('[role="radio"], [role="checkbox"], input[type="radio"], input[type="checkbox"], textarea, input[type="text"]');
              if (!hasQuestionInputs) pairedReject = true;
              break;
            }
            card = card.parentElement;
            depth++;
          }
          if (pairedReject) {
            bestAllow = btn;
            bestPriority = prio;
          }
        }
      }
    }
    if (!bestAllow) return null;
    return { allowButton: bestAllow, label: text(bestAllow) || bestAllow.getAttribute("aria-label") || "Allow" };
  }
  function blocked() {
    if (location.hostname === "accounts.google.com" || /\/signin/i.test(location.pathname)) return { reason: "session_expired", message: "Google session expired" };
    if (Array.from(document.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenge"]')).some(visible)) return { reason: "captcha", message: "Captcha challenge detected" };
    for (const node of document.querySelectorAll('[role="alert"], [role="dialog"]')) if (visible(node) && /quota|limit reached|try again later|额度|已用完|稍后再试/i.test(text(node))) return { reason: "rate_limited", message: text(node).slice(0, 240) };
    return null;
  }
  function getAccount() {
    const node = document.querySelector('[aria-label*="Google Account" i], [aria-label*="Google 账号"], [data-email]');
    return node ? node.getAttribute("data-email") || node.getAttribute("aria-label") || "" : "";
  }
  function isGuestPage() {
    if (getAccount()) return false;
    return Array.from(document.querySelectorAll('a, button, [role="button"]')).some(node =>
      visible(node) && /^(?:登录|Sign\s*in)$/iu.test(text(node))
    );
  }
  function realisticClick(el) {
    if (!el) return;
    try { el.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (_) {}
    const rect = el.getBoundingClientRect();
    const clientX = rect.left + Math.max(1, rect.width / 2);
    const clientY = rect.top + Math.max(1, rect.height / 2);
    const init = { bubbles: true, cancelable: true, composed: true, clientX, clientY, button: 0 };
    try { el.dispatchEvent(new PointerEvent("pointerdown", init)); } catch (_) {}
    el.dispatchEvent(new MouseEvent("mousedown", init));
    try { el.dispatchEvent(new PointerEvent("pointerup", init)); } catch (_) {}
    el.dispatchEvent(new MouseEvent("mouseup", init));
    el.click();
  }
  function hoverElement(el) {
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, composed: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    try { el.dispatchEvent(new PointerEvent("pointerenter", init)); } catch (_) {}
    try { el.dispatchEvent(new PointerEvent("pointerover", init)); } catch (_) {}
    el.dispatchEvent(new MouseEvent("mouseenter", init));
    el.dispatchEvent(new MouseEvent("mouseover", init));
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

  function recordOverlayModels(menuItems) {
    const found = [];
    const seen = new Set();
    for (const item of menuItems) {
      if (item.getAttribute("role") !== "menuitemradio") continue;
      const full = labelOf(item).replace(/^(?:Selected|已选择|当前已选)\s*/iu, "").replace(/\bNew\b/gi, "").trim();
      if (/^(?:Low|Medium|High|低|中|高)\b/iu.test(full) || /thinking\s*level|思考(?:深度|强度|级别|水平)/iu.test(full)) continue;
      let label = "";
      const knownMatch = /\b(Auto|Helium|Neon|Carbon|Fast|Flash|Thinking|Pro)\b/i.exec(full);
      if (knownMatch) {
        label = knownMatch[1][0].toUpperCase() + knownMatch[1].slice(1).toLowerCase();
      } else if (/^自动/u.test(full)) {
        label = "Auto";
      }
      if (!label) continue;
      const value = label.toLowerCase();
      if (seen.has(value)) continue;
      seen.add(value);
      const desc = full
        .replace(label === "Auto" ? /^(?:Auto|自动)\s*/iu : new RegExp("\\b" + escapeRegex(label) + "\\b", "i"), "")
        .replace(/\s+/g, " ")
        .trim();
      found.push({ value, label, ...(desc ? { description: desc } : {}) });
    }
    if (found.length >= 2) discoveredModels = found;
  }

  function scanPassiveMcps() {
    if (isConnectorsRoute()) {
      scrapeConnectorsFromDom();
      return;
    }
    for (const chip of document.querySelectorAll('[data-mention], mat-chip, .mat-mdc-chip')) {
      if (visible(chip) && !chip.closest("#orbis-gemini-web-bar-host")) recordDiscoveredMcp(primaryLineOf(chip), false);
    }
    for (const opt of document.querySelectorAll(MENTION_OPTION_SELECTOR)) {
      if (visible(opt)) recordDiscoveredMcp(primaryLineOf(opt), true, opt);
    }
  }
  function postPageStatus(authoritativeConnectors = false) {
    scanPassiveMcps();
    const issue = blocked();
    chrome.runtime.sendMessage({
      type: "PAGE_STATUS",
      blockedReason: issue ? issue.reason : "",
      account: getAccount(),
      availableMcps: Array.from(discoveredMcps),
      availableModels: discoveredModels,
      authoritativeConnectors: Boolean(authoritativeConnectors),
    }).catch(() => {});
  }
  function mediaUrls(root) {
    const output = [];
    if (!root || !root.querySelectorAll) return output;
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
  function isTextInputControl(node) {
    if (!node) return false;
    const tag = String(node.tagName || "").toUpperCase();
    return tag === "TEXTAREA" || tag === "INPUT";
  }
  function composerText(node) {
    if (!node) return "";
    return isTextInputControl(node) ? String(node.value || "") : String(node.textContent || "");
  }
  function setNativeInputValue(node, next) {
    const str = String(next ?? "");
    const protoSetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), "value")?.set
      || (typeof HTMLTextAreaElement !== "undefined" ? Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set : undefined);
    if (protoSetter) protoSetter.call(node, str);
    else node.value = str;
    node.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: str }));
    node.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function isEditableComposerCandidate(node) {
    if (!node || !node.isConnected) return false;
    if (node.closest && node.closest("#orbis-gemini-web-bar-host, #orbis-gemini-web-sidebar-host")) return false;
    if (isSidebarOrChatHistoryNode(node)) return false;
    const hint = (((node.getAttribute && node.getAttribute("aria-label")) || "") + " " + ((node.getAttribute && node.getAttribute("placeholder")) || "")).trim();
    if (/^(?:搜索|查找|筛选|search|filter|find)\b/iu.test(hint)) return false;
    if (!visible(node)) return false;
    const rect = node.getBoundingClientRect();
    return rect.width >= 100 && rect.height >= 14;
  }
  function findComposer() {
    for (const selector of SELECTORS.composer) {
      for (const node of document.querySelectorAll(selector)) {
        if (isEditableComposerCandidate(node)) return node;
      }
    }
    const shadowSelectors = [
      'textarea:not([disabled]):not([readonly])',
      '[contenteditable="true"]',
      '[contenteditable="plaintext-only"]',
      '[contenteditable]:not([contenteditable="false"])',
      '[role="textbox"]:not([aria-disabled="true"])',
    ];
    const visited = new Set();
    const queue = [
      document.querySelector(".route-island-host"),
      document.querySelector("main"),
      document.querySelector("mat-sidenav-content"),
      document.body,
    ].filter(Boolean);
    while (queue.length > 0 && visited.size < 600) {
      const root = queue.shift();
      if (!root || visited.has(root)) continue;
      visited.add(root);
      if (root.id === "orbis-gemini-web-bar-host" || root.id === "orbis-gemini-web-sidebar-host") continue;
      if (root.shadowRoot) {
        for (const sel of shadowSelectors) {
          for (const candidate of root.shadowRoot.querySelectorAll(sel)) {
            if (isEditableComposerCandidate(candidate)) return candidate;
          }
        }
        for (const el of root.shadowRoot.querySelectorAll("*")) {
          if (el.shadowRoot || el.tagName === "IFRAME") queue.push(el);
        }
      }
      if (root.tagName === "IFRAME") {
        try {
          const doc = root.contentDocument;
          if (doc && doc.body) {
            for (const sel of shadowSelectors) {
              for (const candidate of doc.querySelectorAll(sel)) {
                if (visible(candidate)) return candidate;
              }
            }
          }
        } catch (_) {}
      }
      if (root.querySelectorAll) {
        for (const el of root.querySelectorAll("*")) {
          if (el.id === "orbis-gemini-web-bar-host" || el.id === "orbis-gemini-web-sidebar-host") continue;
          if (el.shadowRoot || el.tagName === "IFRAME") queue.push(el);
        }
      }
    }
    return null;
  }
  function findSendButton(composer) {
    const base = composer || findComposer();
    const box = base ? composerContainer(base) : null;
    if (box && box !== document.body && box.querySelectorAll) {
      const scoped = first(SELECTORS.sendButton, box);
      if (scoped && !scoped.disabled && scoped.getAttribute("aria-disabled") !== "true") return scoped;
      const buttons = Array.from(box.querySelectorAll('button, [role="button"]')).filter(btn =>
        visible(btn) &&
        !btn.disabled &&
        btn.getAttribute("aria-disabled") !== "true" &&
        !btn.closest("#orbis-gemini-web-bar-host, #orbis-gemini-web-sidebar-host")
      );
      for (const btn of buttons) {
        if (btn.getAttribute("type") === "submit") return btn;
        const lbl = labelOf(btn);
        if (/(?:^|\b)(?:send|submit|run|start\s*task)(?:\b|$)|发送|提交|运行|开始任务/iu.test(lbl) && !/stop|停止|cancel|取消|voice|语音|mic|麦克风/iu.test(lbl)) {
          return btn;
        }
        const iconText = (btn.querySelector("mat-icon, .mat-icon, .google-symbols, .material-icons")?.textContent || "").trim();
        if (/^(?:send|arrow_upward|north)$/iu.test(iconText)) return btn;
      }
    }
    const globalBtn = first(SELECTORS.sendButton);
    if (globalBtn && !globalBtn.disabled && globalBtn.getAttribute("aria-disabled") !== "true") return globalBtn;
    return null;
  }
  async function tryActivateNewAgentTaskTrigger() {
    const root = document.querySelector(".route-island-host") || document.querySelector("main") || document.querySelector("mat-sidenav-content");
    if (!root || !root.querySelectorAll) return false;
    const triggers = Array.from(root.querySelectorAll('button, [role="button"], a')).filter(el =>
      visible(el) && !isSidebarOrChatHistoryNode(el)
    );
    const match = triggers.find(el => /(?:new\s+task|start\s+a?\s*task|create\s+task|新建任务|发起新任务|开始任务|描述.*任务)/iu.test(labelOf(el)));
    if (match) {
      realisticClick(match);
      await sleep(350);
      return true;
    }
    return false;
  }
  async function tryEnableAppTaskMode(composer) {
    if (isGuestPage() || isAgentRoute()) return;
    const taskRe = /(?:^|[\s·•])(?:任务模式|任务|task\s*mode|agent)(?:$|[\s·•])/iu;
    const isActive = el =>
      el.getAttribute("aria-pressed") === "true" ||
      el.getAttribute("aria-checked") === "true" ||
      el.getAttribute("aria-selected") === "true" ||
      el.classList.contains("selected") ||
      el.classList.contains("active");
    const root = composerContainer(composer);
    const activeChip = Array.from(root.querySelectorAll('button, [role="button"], mat-chip, .mat-mdc-chip'))
      .find(el => visible(el) && !isInsideNavigation(el) && taskRe.test(labelOf(el)) && (isActive(el) || !!el.querySelector('[aria-label*="Remove"], [aria-label*="移除"], [aria-label*="取消"], [aria-label*="Close"]')));
    if (activeChip) return;
    const toolsRe = /(?:upload\s*&\s*tools|上传和工具|(?:\b|^)(?:tools|工具)(?:\b|$)|add|添加)/iu;
    const toolsBtn = Array.from(root.querySelectorAll('button, [role="button"]'))
      .find(el => visible(el) && !isInsideNavigation(el) && toolsRe.test(labelOf(el)));
    if (!toolsBtn) return;
    realisticClick(toolsBtn);
    await sleep(220);
    const overlayItems = Array.from(document.querySelectorAll('.cdk-overlay-container [role="menuitemcheckbox"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="option"], .cdk-overlay-container mat-menu-item, .cdk-overlay-container .mat-mdc-menu-item')).filter(visible);
    const item = overlayItems.find(el => taskRe.test(labelOf(el)));
    if (item && !isActive(item)) {
      realisticClick(item);
      await sleep(180);
    }
    await dismissOverlays();
  }

  function placeCaretAtEnd(node) {
    if (!node) return;
    node.focus();
    if (isTextInputControl(node)) {
      const len = (node.value || "").length;
      try { node.setSelectionRange(len, len); } catch (_) {}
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
  }
  function clearComposer(node) {
    if (!node) return;
    node.focus();
    if (isTextInputControl(node)) {
      setNativeInputValue(node, "");
      return;
    }
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(node);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    try { document.execCommand("delete", false); } catch (_) {}
    if ((node.textContent || "").trim() || (node.querySelector && node.querySelector('mat-chip, .mat-mdc-chip, [data-mention], [contenteditable="false"]'))) {
      node.replaceChildren();
      node.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
    }
  }

  function composerSignature(node) {
    if (!node) return "";
    if (isTextInputControl(node)) return node.value || "";
    const chipCount = node.querySelectorAll ? node.querySelectorAll('mat-chip, .mat-mdc-chip, [data-mention], [contenteditable="false"]').length : 0;
    return (node.textContent || "") + "\u0000" + String(chipCount);
  }

  async function insertTextSingleShot(node, value) {
    if (!node || !value) return;
    placeCaretAtEnd(node);
    if (isTextInputControl(node)) {
      const next = (node.value || "") + value;
      setNativeInputValue(node, next);
      return;
    }
    const beforeSig = composerSignature(node);
    try {
      document.execCommand("insertText", false, value);
    } catch (_) {}
    if (composerSignature(node) !== beforeSig) return;
    await sleep(24);
    if (composerSignature(node) !== beforeSig) return;

    try {
      const transfer = new DataTransfer();
      transfer.setData("text/plain", value);
      node.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }));
    } catch (_) {}
    if (composerSignature(node) !== beforeSig) return;
    await sleep(24);
    if (composerSignature(node) !== beforeSig) return;

    node.appendChild(document.createTextNode(value));
    node.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: value }));
  }

  function composerContainer(composer) {
    const base = composer || findComposer();
    if (!base) return document.body;
    return base.closest('form, .input-area-container, .input-area, [data-test-id*="composer"], .text-input-field') || base.closest("rich-textarea")?.parentElement || base.parentElement || document.body;
  }
  function isInsideNavigation(el) {
    return !!(el && el.closest && el.closest('nav, aside, mat-sidenav, [role="navigation"], a[href], #orbis-gemini-web-bar-host, #orbis-gemini-web-sidebar-host'));
  }
  function findModePickerButton() {
    const triggerSelectors = [
      'bard-mode-switcher button',
      '[data-test-id="bard-mode-menu-button"]',
      '[data-test-id*="mode-menu"]',
      'button[aria-label*="mode picker" i]',
      '[role="button"][aria-label*="mode picker" i]',
      'button[aria-label*="模式选择器"]',
      '.input-area-switch button',
    ];
    let button = first(triggerSelectors);
    if (!button) {
      const modelLabelRe = /mode\s*picker|模式选择器|\b(?:auto|helium|neon|carbon|fast|flash|thinking|pro)\b/i;
      const root = composerContainer(first(SELECTORS.composer));
      button = Array.from(root.querySelectorAll('[aria-haspopup="menu"], [aria-haspopup="listbox"], button, [role="button"]'))
        .find(node => visible(node) && !isInsideNavigation(node) && modelLabelRe.test(labelOf(node))) || null;
    }
    return button;
  }
  async function selectModel(model) {
    if (isAgentRoute() || !model) return;
    const normalized = String(model).trim().toLowerCase();
    const tierPatterns = {
      auto: [/\bauto\b|自动/i],
      helium: [/\bhelium\b|\bfast\b|\bflash\b|快速/i],
      fast: [/\bhelium\b|\bfast\b|\bflash\b|快速/i],
      neon: [/\bneon\b|\bthinking\b|思考/i],
      thinking: [/\bneon\b|\bthinking\b|思考/i],
      carbon: [/\bcarbon\b|\bpro\b/i],
      pro: [/\bcarbon\b|\bpro\b/i],
    };
    const variants = tierPatterns[normalized] || [new RegExp("\\b" + escapeRegex(normalized) + "\\b", "i")];
    const button = findModePickerButton();
    if (!button) return;
    const currentLabel = labelOf(button);
    if (variants.some(pattern => pattern.test(currentLabel))) return;
    realisticClick(button);
    await sleep(240);
    const menuItems = Array.from(document.querySelectorAll(
      '.cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="option"], [role="menuitemradio"], [role="menuitem"]'
    )).filter(visible);
    recordOverlayModels(menuItems);
    for (const pattern of variants) {
      const choice = menuItems.find(node => !/thinking\s*level|思考(?:深度|强度|级别|水平)/i.test(labelOf(node)) && pattern.test(labelOf(node)));
      if (choice) {
        const alreadySelected = choice.getAttribute("aria-checked") === "true" || choice.getAttribute("aria-selected") === "true";
        if (!alreadySelected) {
          realisticClick(choice);
          await sleep(160);
        } else {
          await dismissOverlays();
        }
        return;
      }
    }
    await dismissOverlays();
  }
  async function selectThinking(level) {
    if (isAgentRoute() || !level || level === "auto") return;
    const normalized = String(level).trim().toLowerCase();
    const pattern = normalized === "low"
      ? /\blow\b|低/i
      : normalized === "high"
        ? /\bhigh\b|\bdeep\b|高|深度/i
        : /\bmedium\b|\bstandard\b|\bnormal\b|中|标准/i;

    const root = composerContainer(first(SELECTORS.composer));
    const directTrigger = Array.from(root.querySelectorAll("button,[role=button]")).find(node =>
      visible(node) &&
      !isInsideNavigation(node) &&
      !node.closest("bard-mode-switcher") &&
      /thinking\s*level|思考(?:深度|强度|级别)/i.test(labelOf(node))
    );
    if (directTrigger) {
      realisticClick(directTrigger);
      await sleep(180);
      const choice = Array.from(document.querySelectorAll('.cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="option"], [role="menuitem"], [role="option"]'))
        .find(node => visible(node) && pattern.test(labelOf(node)));
      if (choice) { realisticClick(choice); await sleep(140); } else { await dismissOverlays(); }
      return;
    }

    const modeButton = findModePickerButton();
    if (!modeButton) return;
    realisticClick(modeButton);
    await sleep(240);
    const primaryItems = Array.from(document.querySelectorAll(
      '.cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="menuitemradio"], [role="menuitem"]'
    )).filter(visible);
    recordOverlayModels(primaryItems);
    const submenuTrigger = primaryItems.find(node => /thinking\s*level|思考(?:深度|强度|级别|水平)/i.test(labelOf(node)));
    if (!submenuTrigger) {
      await dismissOverlays();
      return;
    }
    hoverElement(submenuTrigger);
    realisticClick(submenuTrigger);
    await sleep(220);
    const subItems = Array.from(document.querySelectorAll(
      '.cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="option"], [role="menuitemradio"]'
    )).filter(node => visible(node) && node !== submenuTrigger);
    const levelChoice = subItems.find(node => pattern.test(labelOf(node)));
    if (levelChoice) {
      const alreadyChecked = levelChoice.getAttribute("aria-checked") === "true" || levelChoice.getAttribute("aria-selected") === "true";
      if (!alreadyChecked) {
        realisticClick(levelChoice);
        await sleep(160);
      }
    }
    await dismissOverlays();
  }

  function hasMountedMcpChip(composer, targetNorm) {
    if (!composer) return false;
    const roots = [composer];
    const box = composerContainer(composer);
    if (box && box !== document.body && box !== composer) roots.push(box);
    for (const root of roots) {
      if (!root.querySelectorAll) continue;
      const chips = root.querySelectorAll('mat-chip, .mat-mdc-chip, [data-mention], [contenteditable="false"]');
      for (const chip of chips) {
        if (chip.closest && chip.closest("#orbis-gemini-web-bar-host, #orbis-gemini-web-sidebar-host, bard-mode-switcher")) continue;
        const chipNorm = normalizeMcpName(primaryLineOf(chip) || labelOf(chip));
        if (chipNorm && (chipNorm === targetNorm || chipNorm.includes(targetNorm) || targetNorm.includes(chipNorm))) {
          return true;
        }
      }
    }
    return false;
  }
  function findMatchingMcpOption(options, targetNorm) {
    const validOptions = options.filter(opt => !isNonConnectorMentionGroup(opt));
    for (const opt of validOptions) {
      const titleNorm = normalizeMcpName(primaryLineOf(opt));
      const fullNorm = normalizeMcpName(labelOf(opt));
      if (titleNorm === targetNorm || fullNorm === targetNorm) return opt;
    }
    for (const opt of validOptions) {
      const titleNorm = normalizeMcpName(primaryLineOf(opt));
      const fullNorm = normalizeMcpName(labelOf(opt));
      if ((titleNorm && (titleNorm.includes(targetNorm) || targetNorm.includes(titleNorm))) ||
          (fullNorm && fullNorm.includes(targetNorm))) return opt;
    }
    return null;
  }
  function deleteTrailingChars(composer, count) {
    if (!composer || count <= 0) return;
    if (isTextInputControl(composer)) {
      const chars = Array.from(composer.value || "");
      const next = chars.slice(0, Math.max(0, chars.length - count)).join("");
      setNativeInputValue(composer, next);
      placeCaretAtEnd(composer);
      return;
    }
    placeCaretAtEnd(composer);
    for (let i = 0; i < count; i++) {
      try { document.execCommand("delete", false); } catch (_) {}
    }
  }
  function cleanStrayAtAdjacentToNewChips(composer, knownChipsBefore) {
    if (!composer || !composer.querySelectorAll) return;
    const chips = Array.from(composer.querySelectorAll('mat-chip, .mat-mdc-chip, [data-mention], [contenteditable="false"]'));
    for (const chip of chips) {
      if (knownChipsBefore && knownChipsBefore.has(chip)) continue;
      const prev = chip.previousSibling;
      if (prev && prev.nodeType === Node.TEXT_NODE && typeof prev.nodeValue === "string" && /@$/.test(prev.nodeValue)) {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          const len = prev.nodeValue.length;
          range.setStart(prev, Math.max(0, len - 1));
          range.setEnd(prev, len);
          sel.removeAllRanges();
          sel.addRange(range);
          try { document.execCommand("delete", false); } catch (_) {}
        }
      }
    }
  }
  async function mountSingleMcpMention(composer, rawHandle) {
    const cleanHandle = String(rawHandle || "").replace(/^@+/, "").trim();
    if (!cleanHandle) return false;
    const targetNorm = normalizeMcpName(cleanHandle);
    if (!targetNorm) return false;
    if (hasMountedMcpChip(composer, targetNorm)) return true;

    const existingText = composerText(composer);
    if (existingText.length > 0 && !/\s$/.test(existingText)) {
      await insertTextSingleShot(composer, " ");
    }

    const beforeMountText = composerText(composer);
    const chipsBefore = new Set(composer.querySelectorAll ? composer.querySelectorAll('mat-chip, .mat-mdc-chip, [data-mention], [contenteditable="false"]') : []);
    let typedChars = 1;
    await insertTextSingleShot(composer, "@");
    let matched = null;
    let typedFirstToken = false;
    let typedFullHandle = false;
    const tokens = cleanHandle.split(/\s+/).filter(Boolean);
    const firstToken = tokens[0] || cleanHandle;
    const remainingSuffix = tokens.length > 1 ? " " + tokens.slice(1).join(" ") : "";

    for (let attempt = 0; attempt < 15; attempt++) {
      await sleep(85);
      const options = Array.from(document.querySelectorAll(MENTION_OPTION_SELECTOR)).filter(visible);
      for (const opt of options) recordDiscoveredMcp(primaryLineOf(opt), false, opt);
      matched = findMatchingMcpOption(options, targetNorm);
      if (matched) break;
      if (attempt === 1 && options.length === 0) {
        composer.dispatchEvent(new KeyboardEvent("keyup", { key: "@", code: "Digit2", shiftKey: true, bubbles: true }));
      }
      if (!typedFirstToken && attempt === 2 && firstToken) {
        typedFirstToken = true;
        await insertTextSingleShot(composer, firstToken);
        typedChars += Array.from(firstToken).length;
      } else if (typedFirstToken && !typedFullHandle && attempt === 6 && remainingSuffix) {
        typedFullHandle = true;
        await insertTextSingleShot(composer, remainingSuffix);
        typedChars += Array.from(remainingSuffix).length;
      }
    }

    if (matched) {
      realisticClick(matched);
      await sleep(180);
      cleanStrayAtAdjacentToNewChips(composer, chipsBefore);
      if (isTextInputControl(composer) && hasMountedMcpChip(composer, targetNorm)) {
        const curVal = composerText(composer);
        const typedSuffix = "@" + (typedFirstToken ? firstToken : "") + (typedFullHandle ? remainingSuffix : "");
        if (typedSuffix && curVal.endsWith(typedSuffix)) {
          setNativeInputValue(composer, curVal.slice(0, curVal.length - typedSuffix.length));
        }
      }
      placeCaretAtEnd(composer);
      const afterText = composerText(composer);
      if (afterText.length > 0 && !/\s$/.test(afterText)) {
        await insertTextSingleShot(composer, " ");
      }
      return true;
    }

    await dismissOverlays();
    deleteTrailingChars(composer, typedChars);
    const afterDeleteText = composerText(composer);
    const typedSuffix = "@" + (typedFirstToken ? firstToken : "") + (typedFullHandle ? remainingSuffix : "");
    if (typedSuffix && afterDeleteText === beforeMountText + typedSuffix) {
      const remainder = cleanHandle.slice((typedFirstToken ? firstToken.length : 0) + (typedFullHandle ? remainingSuffix.length : 0));
      await insertTextSingleShot(composer, remainder + " ");
      return false;
    }
    await insertTextSingleShot(composer, "@" + cleanHandle + " ");
    return false;
  }
  async function attachMcpMentions(composer, mcpHandles, preserveExisting = false) {
    await dismissOverlays();
    if (!preserveExisting) clearComposer(composer);
    if (isGuestPage()) return;
    const seen = new Set();
    const handles = Array.isArray(mcpHandles)
      ? mcpHandles.map(item => String(item || "").replace(/^@+/, "").trim()).filter(item => {
          const k = normalizeMcpName(item);
          if (!k || seen.has(k)) return false;
          seen.add(k);
          return true;
        })
      : [];
    for (const handle of handles) {
      const target = findComposer() || composer;
      await mountSingleMcpMention(target, handle);
    }
  }
  async function insertPromptWithMentions(composer, fullPrompt, inlineMcpHandles) {
    const handles = Array.isArray(inlineMcpHandles)
      ? inlineMcpHandles.map(item => String(item || "").replace(/^@+/, "").trim()).filter(Boolean)
      : [];
    if (!handles.length || isGuestPage()) {
      await insertTextSingleShot(composer, fullPrompt);
      return;
    }
    const sorted = [...handles].sort((a, b) => b.length - a.length);
    const patternParts = sorted.map(h => "@" + escapeRegex(h).replace(/\s+/g, "[\\s·•\\-_]+"));
    const tokenRe = new RegExp("((?:^|[\\s([{\"'“‘]))(" + patternParts.join("|") + ")(?=$|[\\s)\\]}\"'”’，。！？、,:;]|[\\u0080-\\u{10FFFF}])", "giu");
    let lastIndex = 0;
    let match;
    while ((match = tokenRe.exec(fullPrompt)) !== null) {
      const prefixBound = match[1] || "";
      const beforeEnd = match.index + prefixBound.length;
      if (beforeEnd > lastIndex) {
        const target = findComposer() || composer;
        await insertTextSingleShot(target, fullPrompt.slice(lastIndex, beforeEnd));
      }
      const matchedText = (match[2] || "").replace(/^@+/, "").trim();
      const matchedNorm = normalizeMcpName(matchedText);
      const canonical = sorted.find(h => normalizeMcpName(h) === matchedNorm) || matchedText;
      const target = findComposer() || composer;
      await mountSingleMcpMention(target, canonical);
      lastIndex = match.index + match[0].length;
      if (fullPrompt[lastIndex] === " ") lastIndex++;
    }
    if (lastIndex < fullPrompt.length) {
      const target = findComposer() || composer;
      await insertTextSingleShot(target, fullPrompt.slice(lastIndex));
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
  async function cancel(taskId) {
    if (activeTask !== taskId) return;
    cancelTaskId = taskId;
    const stop = first(SELECTORS.stopButton);
    if (stop) realisticClick(stop);
  }
  async function run(task) {
    if (activeTask && activeTask !== task.id) {
      if (Date.now() - activeTaskStartedAt > 310000 || cancelTaskId === activeTask) {
        activeTask = null;
      } else {
        return { ok: false, reason: "page_busy", message: "A task is already running" };
      }
    }
    activeTask = task.id;
    activeTaskStartedAt = Date.now();
    cancelTaskId = null;
    const issue = blocked();
    if (issue) { activeTask = null; return { ok: false, blocked: true, reason: issue.reason, message: issue.message, chatUrl: currentChatUrl() }; }
    let composer = null;
    const maxWaitSteps = isAgentRoute() ? 44 : 24;
    for (let waitIdx = 0; waitIdx < maxWaitSteps && !composer; waitIdx++) {
      composer = findComposer();
      if (!composer && isAgentRoute() && waitIdx === 10) {
        await tryActivateNewAgentTaskTrigger();
        composer = findComposer();
      }
      if (!composer) await sleep(250);
    }
    if (!composer) {
      activeTask = null;
      if (isAgentRoute() && !task.forceAppTaskMode) {
        return {
          ok: false,
          fallbackToApp: true,
          reason: "composer_unavailable",
          message: "Gemini /agent route composer not available; falling back to /app",
          chatUrl: currentChatUrl(),
        };
      }
      return { ok: false, blocked: true, reason: "composer_unavailable", message: "Gemini composer not found", chatUrl: currentChatUrl() };
    }

    const snapBefore = snapshotConversation();
    const beforeResponses = snapBefore.assistantNodes;
    const beforeUsers = snapBefore.userCount;
    const beforeMedia = new Set(beforeResponses.flatMap(mediaUrls).map(item => item.url));
    const beforeLast = snapBefore.lastAssistant;
    const beforeLastText = snapBefore.lastAssistantText;

    try {
      const effectiveMode = task.mode === "chat" ? "chat" : "task";
      if (effectiveMode === "chat" && !isAgentRoute()) {
        await selectModel(task.model);
        await selectThinking(task.thinking);
      } else if (task.forceAppTaskMode && !isAgentRoute()) {
        await tryEnableAppTaskMode(composer);
      }
      composer = findComposer() || composer;
      await attachReferences(task.refs || []);
      const workspace = typeof task.workspacePrefix === "string" ? task.workspacePrefix : "";
      if (workspace) {
        const m = /^\[Orbis Workspace:\s*([^\]]+)\]/i.exec(workspace.trim());
        if (m && m[1]) barState.lastInjectedCwd = m[1].trim();
      }
      const prompt = workspace + String(task.prompt || "");
      await attachMcpMentions(composer, task.mcpHandles || [], false);
      composer = findComposer() || composer;
      await insertPromptWithMentions(composer, prompt, task.inlineMcpHandles || []);
      await dismissOverlays();
      await sleep(150);
      composer = findComposer() || composer;
      let send = findSendButton(composer);
      if (!send) {
        placeCaretAtEnd(composer);
        composer.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "" }));
        await sleep(120);
        send = findSendButton(composer);
      }
      const attemptedAt = Date.now();
      if (send) {
        realisticClick(send);
      } else {
        placeCaretAtEnd(composer);
        composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      }
      await sleep(950);
      if (!isGenerating() && snapshotConversation().userCount < beforeUsers + 1) {
        await dismissOverlays();
        composer = findComposer() || composer;
        placeCaretAtEnd(composer);
        const retrySend = findSendButton(composer);
        if (retrySend) realisticClick(retrySend);
        else composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      }
      let previous = "", stable = 0, stoppedStable = 0, responseText = "", thinkingText = "", settled = false;
      let latestMedia = [];
      while (Date.now() - attemptedAt < Math.max(30000, Number(task.timeoutMs) || 300000)) {
        if (cancelTaskId === task.id) {
          const stop = first(SELECTORS.stopButton);
          if (stop) realisticClick(stop);
          throw new Error("cancelled");
        }
        const blockedNow = blocked();
        if (blockedNow) throw Object.assign(new Error(blockedNow.message), { blockedReason: blockedNow.reason });

        const snap = snapshotConversation();
        const nodes = snap.assistantNodes;
        const userConfirmed = snap.userCount >= beforeUsers + 1;
        let hasNewResponseNode = false;
        let candidate = null;

        if (snap.isAgent) {
          const lastTurn = snap.turns.at(-1);
          if (userConfirmed && lastTurn && lastTurn.role === "assistant" && (nodes.length > beforeResponses.length || lastTurn.node !== beforeLast)) {
            hasNewResponseNode = true;
            candidate = lastTurn.node;
          }
        } else {
          hasNewResponseNode = nodes.length > beforeResponses.length || (nodes.length > 0 && nodes.at(-1) !== beforeLast);
          candidate = hasNewResponseNode ? nodes.at(-1) : beforeLast;
        }

        const sameExisting = candidate && candidate === beforeLast;
        const raw = candidate ? markdown(candidate) : "";
        responseText = candidate
          ? (sameExisting
              ? (raw && raw !== beforeLastText && raw.startsWith(beforeLastText) ? raw.slice(beforeLastText.length).trimStart() : "")
              : raw)
          : "";
        thinkingText = hasNewResponseNode && candidate ? thoughts(candidate) : "";
        latestMedia = hasNewResponseNode
          ? nodes.slice(beforeResponses.length).flatMap(mediaUrls).filter(item => !beforeMedia.has(item.url))
          : [];

        let currentStage = isGenerating() ? "generating" : "settling";
        if (hasNewResponseNode && candidate) {
          const confirmation = inspectTurnConfirmationCard(candidate);
          if (confirmation) {
            if (effectiveMode === "task") {
              const lastClicked = clickedApprovalAt.get(confirmation.allowButton) || 0;
              if (Date.now() - lastClicked > 1500) {
                clickedApprovalAt.set(confirmation.allowButton, Date.now());
                realisticClick(confirmation.allowButton);
                await sleep(180);
              }
              currentStage = "approving_mcp";
              stable = 0;
            } else {
              throw Object.assign(
                new Error("Gemini 网页端正在等待确认 MCP 工具调用（" + confirmation.label + "），请在浏览器点击允许，或切换到任务模式自动批准。"),
                { blockedReason: "mcp_confirmation_required" }
              );
            }
          }
        }

        const progress = await chrome.runtime.sendMessage({
          type: "TASK_PROGRESS",
          taskId: task.id,
          stage: currentStage,
          chatUrl: currentChatUrl(),
          thinkingText,
          responseText,
        });
        if (progress && progress.cancelRequested) {
          cancelTaskId = task.id;
          const stop = first(SELECTORS.stopButton);
          if (stop) realisticClick(stop);
          throw new Error("cancelled");
        }
        if (hasNewResponseNode && candidate && !isGenerating() && isStoppedResponse(candidate)) {
          stoppedStable++;
          if (stoppedStable >= 2) {
            if (responseText) { settled = true; break; }
            throw new Error("cancelled");
          }
        } else {
          stoppedStable = 0;
        }
        const signature = responseText + "\u0000" + thinkingText + "\u0000" + latestMedia.map(item => item.url).join("\u0000");
        if (currentStage !== "approving_mcp" && !isGenerating() && userConfirmed && hasNewResponseNode && (responseText || latestMedia.length)) {
          if (signature === previous) stable++; else { previous = signature; stable = 1; }
          if (stable >= 3) { settled = true; break; }
        } else {
          previous = signature;
          stable = 0;
        }
        postPageStatus(false);
        await sleep(250);
      }
      if (!settled) throw new Error("generation_timeout");
      void refreshOrbisBarContext(false);
      return { ok: true, responseText, thinkingText, chatUrl: currentChatUrl(), artifacts: latestMedia };
    } catch (error) {
      return {
        ok: false,
        blocked: !!error.blockedReason,
        reason: error.blockedReason || (String(error.message) === "cancelled" ? "cancelled" : "generation_failed"),
        message: String(error.message || error),
        responseText: typeof responseText === "string" ? responseText : "",
        thinkingText: typeof thinkingText === "string" ? thinkingText : "",
        chatUrl: currentChatUrl(),
      };
    } finally {
      const snapEnd = snapshotConversation();
      priorUserCount = snapEnd.userCount;
      priorResponseCount = snapEnd.assistantNodes.length;
      passiveStable = 0;
      passiveSig = "";
      activeTask = null;
      activeTaskStartedAt = 0;
    }
  }

  function observePassive() {
    if (disposed) return;
    postPageStatus(false);
    if (activeTask || passivePending || isCustomizeRoute()) return;
    const chatUrl = currentChatUrl();
    const snap = snapshotConversation();
    if (!chatUrl) {
      priorUserCount = snap.userCount;
      priorResponseCount = snap.assistantNodes.length;
      passiveStable = 0;
      passiveSig = "";
      return;
    }
    const count = snap.userCount;
    const responseCount = snap.assistantNodes.length;
    if (count < priorUserCount || responseCount < priorResponseCount) {
      priorUserCount = count;
      priorResponseCount = responseCount;
      passiveStable = 0;
      passiveSig = "";
      return;
    }
    if (count > priorUserCount) {
      const agentLastIsAssistant = !snap.isAgent || (snap.turns.at(-1)?.role === "assistant");
      if (responseCount <= priorResponseCount || !agentLastIsAssistant || isGenerating()) {
        passiveStable = 0;
        passiveSig = "";
        return;
      }
      const lastUserNode = snap.userNodes.at(-1);
      const userText = userQueryText(lastUserNode);
      const responseNode = snap.lastAssistant;
      const responseText = markdown(responseNode);
      const thinkingText = thoughts(responseNode);
      if (!userText || !responseText) return;
      const sig = chatUrl + "\u0000" + count + "\u0000" + responseText + "\u0000" + thinkingText;
      if (sig === passiveSig) passiveStable++; else { passiveSig = sig; passiveStable = 1; }
      if (passiveStable < 2) return;
      priorUserCount = count;
      priorResponseCount = responseCount;
      passiveStable = 0;
      passiveSig = "";
      passivePending = true;
      const payload = { chatUrl, userText, thinkingText, responseText };
      chrome.runtime.sendMessage({ type: "PASSIVE_TURN", turn: payload }).catch(() => {}).finally(() => { passivePending = false; });
    }
  }

  const barState = {
    online: false,
    context: null,
    pickerOpen: false,
    browse: null,
    browseLoading: false,
    browseError: "",
    pathInput: "",
    statusHint: "",
    refreshingMcps: false,
    autoAttachWebSend: true,
    injectingDirectSend: false,
    lastInjectedCwd: "",
    lastFetchedUrl: "",
    lastFetchedAt: 0,
  };
  let barHost = null;
  let barShadow = null;

  function shortPathLabel(fullPath) {
    if (!fullPath) return "选择工作目录";
    const parts = String(fullPath).split(/[\\/]/).filter(Boolean);
    if (parts.length <= 2) return fullPath;
    return parts[0] + (fullPath.includes("\\") ? "\\…\\" : "/…/") + parts.slice(-2).join(fullPath.includes("\\") ? "\\" : "/");
  }

  function findComposerMountAnchor() {
    if (isCustomizeRoute()) return null;
    const composer = findComposer();
    if (!composer || composer.ownerDocument !== document || composer.getRootNode() !== document) return null;
    let box = composerContainer(composer);
    if (!box || box === document.body) return null;
    while (box.parentElement && box.parentElement !== document.body) {
      const parentStyle = getComputedStyle(box.parentElement);
      const boxRect = box.getBoundingClientRect();
      if (parentStyle.display.includes("flex") && parentStyle.flexDirection.startsWith("row") && boxRect.width < 520) {
        box = box.parentElement;
        continue;
      }
      break;
    }
    return box;
  }

  function ensureOrbisBarMounted() {
    if (disposed || isCustomizeRoute()) return;
    const anchor = findComposerMountAnchor();
    if (!anchor || !anchor.parentElement) return;
    if (!barHost) {
      barHost = document.createElement("div");
      barHost.id = "orbis-gemini-web-bar-host";
      barHost.style.cssText = "display:block;width:100%;max-width:860px;margin:0 auto 6px auto;z-index:20;position:relative;";
      barShadow = barHost.attachShadow({ mode: "open" });
    }
    if (barHost.nextElementSibling !== anchor || barHost.parentElement !== anchor.parentElement) {
      const anchorRect = anchor.getBoundingClientRect();
      if (anchorRect.width > 240) {
        barHost.style.maxWidth = Math.round(anchorRect.width) + "px";
      }
      anchor.parentElement.insertBefore(barHost, anchor);
      renderOrbisBar();
    }
  }

  async function refreshOrbisBarContext(force = false) {
    if (disposed || isCustomizeRoute()) return;
    const url = currentChatUrl() || location.href.split("#")[0];
    if (!force && url === barState.lastFetchedUrl && Date.now() - barState.lastFetchedAt < 4000) return;
    barState.lastFetchedUrl = url;
    barState.lastFetchedAt = Date.now();
    const res = await chrome.runtime.sendMessage({ type: "GET_ORBIS_CONTEXT", chatUrl: url }).catch(() => null);
    if (res && res.ok && res.context) {
      barState.online = true;
      barState.context = res.context;
      if (!barState.pathInput) barState.pathInput = res.context.cwd || res.context.defaultCwd || "";
      if (Array.isArray(res.context.availableMcps)) {
        for (const m of res.context.availableMcps) discoveredMcps.add(m);
      }
    } else {
      barState.online = false;
    }
    renderOrbisBar();
    renderOrbisSidebar();
    decorateNativeSidebarChats();
  }

  async function loadBrowseDirectory(targetPath) {
    barState.browseLoading = true;
    barState.browseError = "";
    renderOrbisBar();
    const res = await chrome.runtime.sendMessage({ type: "BROWSE_ORBIS_DIR", path: targetPath || "" }).catch(() => null);
    barState.browseLoading = false;
    if (res && res.ok && res.browse) {
      barState.browse = res.browse;
      barState.pathInput = res.browse.path || targetPath || "";
      barState.browseError = "";
    } else {
      barState.browseError = (res && res.error === "directory_not_found")
        ? "目录不存在，请核对路径"
        : ((res && res.error) || "无法读取本地目录（请确认 Orbis Host 在线）");
    }
    renderOrbisBar();
  }

  async function applyContextUpdate(partialUpdate) {
    const url = currentChatUrl() || location.href.split("#")[0];
    const mode = partialUpdate.mode || (isAgentRoute() ? "task" : "chat");
    const res = await chrome.runtime.sendMessage({
      type: "SET_ORBIS_CONTEXT",
      update: { chatUrl: url, mode, ...partialUpdate },
    }).catch(() => null);
    if (res && res.ok && res.context) {
      barState.online = true;
      barState.context = res.context;
      barState.browseError = "";
      if (partialUpdate.cwd) {
        barState.pickerOpen = false;
        barState.statusHint = "已绑定工作目录";
        setTimeout(() => { barState.statusHint = ""; renderOrbisBar(); }, 2200);
      }
      renderOrbisBar();
      renderOrbisSidebar();
      decorateNativeSidebarChats();
      return true;
    }
    barState.browseError = (res && res.error === "directory_not_found") ? "目录不存在，请重新选择" : ((res && res.error) || "同步失败");
    renderOrbisBar();
    renderOrbisSidebar();
    return false;
  }

  async function toggleMcpFromBar(handle) {
    const ctx = barState.context;
    const currentResolved = new Set((ctx && Array.isArray(ctx.resolvedMcps) ? ctx.resolvedMcps : []).map(normalizeMcpName));
    const allMcps = Array.from(new Set([...(ctx && ctx.availableMcps || []), ...Array.from(discoveredMcps)]));
    const key = normalizeMcpName(handle);
    if (currentResolved.has(key)) currentResolved.delete(key);
    else currentResolved.add(key);

    const nextHandles = allMcps.filter(item => currentResolved.has(normalizeMcpName(item)));
    let nextSetting = "none";
    if (nextHandles.length > 0) {
      nextSetting = (allMcps.length >= 2 && nextHandles.length === allMcps.length)
        ? "all"
        : nextHandles.join(", ");
    }
    await applyContextUpdate({ mcpAttachment: nextSetting });
  }

  function isDarkPage() {
    const bg = getComputedStyle(document.body).backgroundColor || "";
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(bg);
    if (m) {
      const lum = (Number(m[1]) * 299 + Number(m[2]) * 587 + Number(m[3]) * 114) / 1000;
      return lum < 128;
    }
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  }

  function renderOrbisBar() {
    if (!barShadow || disposed) return;
    const dark = isDarkPage();
    const ctx = barState.context;
    const boundCwd = ctx && ctx.cwd ? ctx.cwd : "";
    const pageMode = isAgentRoute() ? "task" : "chat";
    const resolvedSet = new Set((ctx && Array.isArray(ctx.resolvedMcps) ? ctx.resolvedMcps : []).map(normalizeMcpName));
    const allMcps = [];
    const seenMcp = new Set();
    for (const item of [...(ctx && ctx.availableMcps || []), ...Array.from(discoveredMcps)]) {
      const k = normalizeMcpName(item);
      if (!item || !k || seenMcp.has(k)) continue;
      seenMcp.add(k);
      allMcps.push(item);
    }

    barShadow.innerHTML = "";
    const style = document.createElement("style");
    style.textContent = [
      ":host { all: initial; display: block; font-family: 'Google Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }",
      ".bar { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 6px 10px; border-radius: 14px; font-size: 12px; line-height: 1.3; transition: background 0.15s; border: 1px solid " + (dark ? "rgba(255,255,255,0.11)" : "rgba(0,0,0,0.09)") + "; background: " + (dark ? "#1e1f22" : "#f3f6fb") + "; color: " + (dark ? "#e3e5e8" : "#1f2329") + "; box-shadow: 0 1px 4px " + (dark ? "rgba(0,0,0,0.32)" : "rgba(0,0,0,0.05)") + "; }",
      ".brand { display: inline-flex; align-items: center; gap: 5px; font-weight: 600; padding: 2px 6px; color: " + (dark ? "#c4c7cc" : "#444746") + "; user-select: none; }",
      ".dot { width: 7px; height: 7px; border-radius: 50%; background: " + (barState.online ? "#34a853" : "#9aa0a6") + "; }",
      ".pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 9px; border-radius: 999px; border: 1px solid " + (dark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.12)") + "; background: " + (dark ? "#282a2e" : "#ffffff") + "; color: inherit; cursor: pointer; font: inherit; font-weight: 500; max-width: 280px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }",
      ".pill:hover { background: " + (dark ? "#33363b" : "#e9eef6") + "; }",
      ".pill.active { border-color: " + (dark ? "#8ab4f8" : "#1a73e8") + "; background: " + (dark ? "rgba(138,180,248,0.16)" : "rgba(26,115,232,0.10)") + "; color: " + (dark ? "#aecbfa" : "#174ea6") + "; }",
      ".pill.cwd { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px; }",
      ".sep { width: 1px; height: 14px; background: " + (dark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.12)") + "; margin: 0 2px; }",
      ".hint { font-size: 11px; color: " + (dark ? "#81c995" : "#137333") + "; margin-left: auto; }",
      ".popover { position: absolute; bottom: calc(100% + 8px); left: 0; width: min(560px, 96vw); max-height: 380px; display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: 16px; border: 1px solid " + (dark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.14)") + "; background: " + (dark ? "#1e1f22" : "#ffffff") + "; color: " + (dark ? "#e3e5e8" : "#1f2329") + "; box-shadow: 0 10px 28px " + (dark ? "rgba(0,0,0,0.55)" : "rgba(0,0,0,0.16)") + "; z-index: 9999; }",
      ".row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }",
      ".input { flex: 1; min-width: 180px; padding: 6px 10px; border-radius: 8px; border: 1px solid " + (dark ? "#44474e" : "#c4c7c5") + "; background: " + (dark ? "#131314" : "#f8fafd") + "; color: inherit; font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }",
      ".btn { padding: 6px 11px; border-radius: 8px; border: 0; cursor: pointer; font: 600 12px inherit; background: " + (dark ? "#3c4043" : "#e8eaed") + "; color: inherit; }",
      ".btn.primary { background: " + (dark ? "#8ab4f8" : "#1a73e8") + "; color: " + (dark ? "#0b192c" : "#ffffff") + "; }",
      ".dir-list { overflow-y: auto; max-height: 210px; display: flex; flex-direction: column; gap: 2px; border-top: 1px solid " + (dark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)") + "; padding-top: 6px; }",
      ".dir-item { display: flex; align-items: center; justify-content: space-between; padding: 5px 8px; border-radius: 8px; cursor: pointer; font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }",
      ".dir-item:hover { background: " + (dark ? "#2b2d31" : "#f1f3f4") + "; }",
      ".err { color: " + (dark ? "#f28b82" : "#c5221f") + "; font-size: 11.5px; }",
      ".sub { font-size: 11px; color: " + (dark ? "#9aa0a6" : "#5f6368") + "; }",
    ].join("\n");
    barShadow.appendChild(style);

    if (barState.pickerOpen) {
      const pop = document.createElement("div");
      pop.className = "popover";

      const headerRow = document.createElement("div");
      headerRow.className = "row";
      const title = document.createElement("strong");
      title.textContent = "绑定 Orbis 本地工作目录";
      title.style.fontSize = "13px";
      const closeBtn = document.createElement("button");
      closeBtn.className = "btn";
      closeBtn.style.marginLeft = "auto";
      closeBtn.textContent = "关闭";
      closeBtn.addEventListener("click", () => { barState.pickerOpen = false; renderOrbisBar(); });
      headerRow.append(title, closeBtn);
      pop.appendChild(headerRow);

      const inputRow = document.createElement("div");
      inputRow.className = "row";
      const pathInput = document.createElement("input");
      pathInput.className = "input";
      pathInput.type = "text";
      pathInput.placeholder = "输入或选择本地绝对路径…";
      pathInput.value = barState.pathInput || boundCwd || "";
      pathInput.addEventListener("input", e => { barState.pathInput = e.target.value; });
      pathInput.addEventListener("keydown", e => {
        e.stopPropagation();
        if (e.key === "Enter") void loadBrowseDirectory(barState.pathInput);
      });
      const goBtn = document.createElement("button");
      goBtn.className = "btn";
      goBtn.textContent = "浏览";
      goBtn.addEventListener("click", () => void loadBrowseDirectory(barState.pathInput));
      const bindBtn = document.createElement("button");
      bindBtn.className = "btn primary";
      bindBtn.textContent = "绑定此目录";
      bindBtn.addEventListener("click", () => {
        const target = (barState.pathInput || (barState.browse && barState.browse.path) || "").trim();
        if (target) void applyContextUpdate({ cwd: target });
      });
      inputRow.append(pathInput, goBtn, bindBtn);
      pop.appendChild(inputRow);

      const recents = (barState.browse && barState.browse.recentWorkspaces) || (ctx && ctx.recentWorkspaces) || [];
      if (recents.length > 0) {
        const recentRow = document.createElement("div");
        recentRow.className = "row";
        const lbl = document.createElement("span");
        lbl.className = "sub";
        lbl.textContent = "最近目录:";
        recentRow.appendChild(lbl);
        for (const r of recents.slice(0, 5)) {
          const chip = document.createElement("button");
          chip.className = "pill cwd" + (boundCwd === r ? " active" : "");
          chip.title = r;
          chip.textContent = shortPathLabel(r);
          chip.addEventListener("click", () => { barState.pathInput = r; void applyContextUpdate({ cwd: r }); });
          recentRow.appendChild(chip);
        }
        pop.appendChild(recentRow);
      }

      if (barState.browse && Array.isArray(barState.browse.roots)) {
        const navRow = document.createElement("div");
        navRow.className = "row";
        for (const rootPath of barState.browse.roots) {
          const rootBtn = document.createElement("button");
          rootBtn.className = "pill cwd";
          rootBtn.textContent = rootPath;
          rootBtn.addEventListener("click", () => void loadBrowseDirectory(rootPath));
          navRow.appendChild(rootBtn);
        }
        if (barState.browse.parent) {
          const upBtn = document.createElement("button");
          upBtn.className = "pill";
          upBtn.textContent = "⬆ 上级目录";
          upBtn.addEventListener("click", () => void loadBrowseDirectory(barState.browse.parent));
          navRow.appendChild(upBtn);
        }
        pop.appendChild(navRow);
      }

      if (barState.browseError) {
        const errEl = document.createElement("div");
        errEl.className = "err";
        errEl.textContent = barState.browseError;
        pop.appendChild(errEl);
      }

      const listEl = document.createElement("div");
      listEl.className = "dir-list";
      if (barState.browseLoading) {
        const loading = document.createElement("div");
        loading.className = "sub";
        loading.textContent = "正在读取本地目录…";
        listEl.appendChild(loading);
      } else if (barState.browse && Array.isArray(barState.browse.directories)) {
        if (barState.browse.directories.length === 0) {
          const empty = document.createElement("div");
          empty.className = "sub";
          empty.textContent = "当前目录下没有子文件夹";
          listEl.appendChild(empty);
        }
        for (const dir of barState.browse.directories) {
          const row = document.createElement("div");
          row.className = "dir-item";
          const nameSpan = document.createElement("span");
          nameSpan.textContent = "📁 " + dir.name;
          nameSpan.style.overflow = "hidden";
          nameSpan.style.textOverflow = "ellipsis";
          const pickSmall = document.createElement("button");
          pickSmall.className = "btn";
          pickSmall.style.padding = "2px 8px";
          pickSmall.style.fontSize = "11px";
          pickSmall.textContent = "选择";
          pickSmall.addEventListener("click", e => {
            e.stopPropagation();
            barState.pathInput = dir.path;
            void applyContextUpdate({ cwd: dir.path });
          });
          row.addEventListener("click", () => void loadBrowseDirectory(dir.path));
          row.append(nameSpan, pickSmall);
          listEl.appendChild(row);
        }
      }
      pop.appendChild(listEl);
      barShadow.appendChild(pop);
    }

    const bar = document.createElement("div");
    bar.className = "bar";

    const brand = document.createElement("span");
    brand.className = "brand";
    const dot = document.createElement("span");
    dot.className = "dot";
    const brandText = document.createElement("span");
    brandText.textContent = "Orbis";
    brand.append(dot, brandText);
    bar.appendChild(brand);

    const cwdBtn = document.createElement("button");
    cwdBtn.className = "pill cwd" + (boundCwd ? " active" : "");
    cwdBtn.title = boundCwd ? ("当前工作目录: " + boundCwd + "（点击切换）") : "点击绑定本地工作目录";
    cwdBtn.textContent = "📁 " + shortPathLabel(boundCwd) + " ▾";
    cwdBtn.addEventListener("click", () => {
      barState.pickerOpen = !barState.pickerOpen;
      if (barState.pickerOpen) {
        const startPath = boundCwd || (ctx && ctx.defaultCwd) || "";
        barState.pathInput = startPath;
        void loadBrowseDirectory(startPath);
      } else {
        renderOrbisBar();
      }
    });
    bar.appendChild(cwdBtn);

    const modeBtn = document.createElement("button");
    modeBtn.className = "pill" + (pageMode === "task" ? " active" : "");
    modeBtn.title = pageMode === "task"
      ? "当前为 Gemini Agent 任务模式（无思考强度设置）；点击切换到对话模式 (/app)"
      : "当前为 Gemini 对话模式（可调模型与思考深度）；点击切换到任务模式 (/agent)";
    modeBtn.textContent = pageMode === "task" ? "⚡ 任务模式" : "💬 对话模式";
    modeBtn.addEventListener("click", async () => {
      const nextMode = pageMode === "task" ? "chat" : "task";
      await applyContextUpdate({ mode: nextMode });
      await chrome.runtime.sendMessage({ type: "NAVIGATE_GEMINI_MODE", mode: nextMode }).catch(() => {});
    });
    bar.appendChild(modeBtn);

    const sep = document.createElement("span");
    sep.className = "sep";
    bar.appendChild(sep);

    if (allMcps.length === 0) {
      const emptyMcp = document.createElement("span");
      emptyMcp.className = "sub";
      emptyMcp.textContent = barState.refreshingMcps ? "正在扫描已接入 MCP…" : "未发现自定义 MCP";
      bar.appendChild(emptyMcp);
    } else {
      for (const handle of allMcps) {
        const active = resolvedSet.has(normalizeMcpName(handle));
        const mcpBtn = document.createElement("button");
        mcpBtn.className = "pill" + (active ? " active" : "");
        mcpBtn.title = (active ? "已启用 @" : "点击启用 @") + handle;
        mcpBtn.textContent = (active ? "✓ @" : "@") + handle;
        mcpBtn.addEventListener("click", () => void toggleMcpFromBar(handle));
        bar.appendChild(mcpBtn);
      }
    }

    const refreshBtn = document.createElement("button");
    refreshBtn.className = "pill";
    refreshBtn.title = "重新扫描 Gemini 已接入的全部自定义 MCP";
    refreshBtn.textContent = barState.refreshingMcps ? "…" : "↻";
    refreshBtn.addEventListener("click", async () => {
      if (barState.refreshingMcps) return;
      barState.refreshingMcps = true;
      renderOrbisBar();
      const res = await chrome.runtime.sendMessage({ type: "REFRESH_ORBIS_MCPS" }).catch(() => null);
      barState.refreshingMcps = false;
      if (res && res.ok && Array.isArray(res.availableMcps)) {
        for (const m of res.availableMcps) discoveredMcps.add(m);
      }
      await refreshOrbisBarContext(true);
    });
    bar.appendChild(refreshBtn);

    if (boundCwd || resolvedSet.size > 0) {
      const autoBtn = document.createElement("button");
      autoBtn.className = "pill" + (barState.autoAttachWebSend ? " active" : "");
      autoBtn.title = "网页直接发送消息时，自动挂载所选工作目录与 @MCP";
      autoBtn.textContent = barState.autoAttachWebSend ? "自动挂载 ✓" : "自动挂载";
      autoBtn.addEventListener("click", () => {
        barState.autoAttachWebSend = !barState.autoAttachWebSend;
        renderOrbisBar();
      });
      bar.appendChild(autoBtn);
    }

    if (barState.statusHint) {
      const hint = document.createElement("span");
      hint.className = "hint";
      hint.textContent = barState.statusHint;
      bar.appendChild(hint);
    }

    barShadow.appendChild(bar);
  }

  const sidebarState = {
    collapsedDirs: (() => {
      try {
        const raw = localStorage.getItem("orbis_gemini_collapsed_dirs_v1");
        const arr = raw ? JSON.parse(raw) : [];
        return new Set(Array.isArray(arr) ? arr : []);
      } catch (_) { return new Set(); }
    })(),
    collapsedUnassigned: null,
    movingKey: "",
    addingFolder: false,
    folderInput: "",
    folderBrowse: null,
    folderBrowseLoading: false,
    folderError: "",
  };
  let sidebarHost = null;
  let sidebarShadow = null;
  let nativeTagStyleEl = null;

  function saveCollapsedDirs() {
    try {
      localStorage.setItem("orbis_gemini_collapsed_dirs_v1", JSON.stringify(Array.from(sidebarState.collapsedDirs)));
    } catch (_) {}
  }

  function normalizePathKey(p) {
    return String(p || "").replace(/[\\/]+$/, "").toLowerCase();
  }
  function folderBaseName(p) {
    const clean = String(p || "").replace(/[\\/]+$/, "");
    if (!clean) return "未命名目录";
    const parts = clean.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || clean;
  }
  function extractChatIdFromHref(href) {
    try {
      const parsed = new URL(href, location.origin);
      const appM = /^\/(?:u\/\d+\/)?app\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(parsed.pathname);
      if (appM && appM[1]) return appM[1];
      const agM = /^\/(?:u\/\d+\/)?agent\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(parsed.pathname);
      if (agM && agM[1]) return "agent:" + agM[1];
      if (/^\/(?:u\/\d+\/)?agent\/?$/.test(parsed.pathname)) return "agent";
    } catch (_) {}
    return "";
  }

  function scanNativeSidebarChats() {
    const listRoots = Array.from(document.querySelectorAll("conversations-list, mat-sidenav, bard-sidenav, nav, aside"));
    const anchors = [];
    const seenEl = new Set();
    for (const root of listRoots) {
      if (!root.querySelectorAll) continue;
      for (const a of root.querySelectorAll('a[href*="/app/"], a[href*="/agent/"]')) {
        if (seenEl.has(a) || a.closest("#orbis-gemini-web-sidebar-host, #orbis-gemini-web-bar-host")) continue;
        seenEl.add(a);
        anchors.push(a);
      }
    }
    const items = [];
    const seenId = new Set();
    for (const a of anchors) {
      const rawHref = a.href || a.getAttribute("href") || "";
      const fullUrl = (() => {
        try { return new URL(rawHref, location.origin).toString().split("#")[0]; } catch (_) { return ""; }
      })();
      const chatId = extractChatIdFromHref(fullUrl);
      if (!chatId || chatId === "agent" || seenId.has(chatId)) continue;
      const clone = a.cloneNode(true);
      if (clone.querySelectorAll) {
        for (const junk of clone.querySelectorAll('[data-orbis-tag], mat-icon, .mat-icon, .google-symbols, .material-icons, button, [role="button"], [aria-hidden="true"], svg')) {
          junk.remove();
        }
      }
      const rawTitle = (clone.innerText || clone.textContent || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
      const title = rawTitle || (a.getAttribute("aria-label") || "").trim() || "未命名对话";
      seenId.add(chatId);
      items.push({ chatId, url: fullUrl, title: title.slice(0, 96), anchor: a });
    }
    return items;
  }

  function findSidebarMountTarget() {
    const convList = document.querySelector("conversations-list");
    if (convList && convList.parentElement) {
      const drawer = convList.closest("mat-sidenav, bard-sidenav, aside, nav") || convList.parentElement;
      const rect = drawer.getBoundingClientRect();
      return { parent: convList.parentElement, before: convList, expanded: visible(drawer) && rect.width >= 175 };
    }
    const fallbackNav = document.querySelector("mat-sidenav, bard-sidenav");
    if (fallbackNav) {
      const rect = fallbackNav.getBoundingClientRect();
      const inner = fallbackNav.querySelector(".sidenav-with-history-container, .overflow-container") || fallbackNav;
      return { parent: inner, before: inner.firstElementChild, expanded: visible(fallbackNav) && rect.width >= 175 };
    }
    return null;
  }

  function ensureOrbisSidebarMounted() {
    if (disposed || isCustomizeRoute()) return;
    const target = findSidebarMountTarget();
    if (!target || !target.parent) {
      if (sidebarHost) sidebarHost.style.display = "none";
      return;
    }
    if (!sidebarHost) {
      sidebarHost = document.createElement("div");
      sidebarHost.id = "orbis-gemini-web-sidebar-host";
      sidebarHost.style.cssText = "display:block;width:100%;box-sizing:border-box;padding:6px 10px 4px 10px;z-index:10;";
      sidebarShadow = sidebarHost.attachShadow({ mode: "open" });
    }
    sidebarHost.style.display = target.expanded ? "block" : "none";
    if (sidebarHost.parentElement !== target.parent || (target.before && target.before !== sidebarHost && sidebarHost.nextElementSibling !== target.before)) {
      if (target.before && target.before.parentElement === target.parent) {
        target.parent.insertBefore(sidebarHost, target.before);
      } else {
        target.parent.prepend(sidebarHost);
      }
      renderOrbisSidebar();
    }
    if (target.expanded) {
      decorateNativeSidebarChats();
    }
  }

  async function loadSidebarFolderBrowse(targetPath) {
    sidebarState.folderBrowseLoading = true;
    sidebarState.folderError = "";
    renderOrbisSidebar();
    const res = await chrome.runtime.sendMessage({ type: "BROWSE_ORBIS_DIR", path: targetPath || "" }).catch(() => null);
    sidebarState.folderBrowseLoading = false;
    if (res && res.ok && res.browse) {
      sidebarState.folderBrowse = res.browse;
      sidebarState.folderInput = res.browse.path || targetPath || "";
    } else {
      sidebarState.folderError = (res && res.error === "directory_not_found") ? "路径不存在" : "无法读取本地目录";
    }
    renderOrbisSidebar();
  }

  async function createNewChatInDirectory(cwdPath) {
    const mode = isAgentRoute() ? "task" : "chat";
    const res = await chrome.runtime.sendMessage({
      type: "SET_ORBIS_CONTEXT",
      update: { cwd: cwdPath, mode, createNewInCwd: true, chatUrl: currentChatUrl() },
    }).catch(() => null);
    if (res && res.ok && res.context) {
      barState.online = true;
      barState.context = res.context;
      barState.lastInjectedCwd = "";
      renderOrbisBar();
      renderOrbisSidebar();
    }
    if (mode === "chat") {
      const newBtn = first(SELECTORS.newChatButton);
      if (newBtn) {
        realisticClick(newBtn);
        return;
      }
    }
    await chrome.runtime.sendMessage({ type: "NAVIGATE_GEMINI_MODE", mode }).catch(() => {});
  }

  async function openSidebarSession(item) {
    const res = await chrome.runtime.sendMessage({
      type: "SET_ORBIS_CONTEXT",
      update: { sessionId: item.sessionId, chatUrl: item.chatUrl || currentChatUrl() },
    }).catch(() => null);
    if (res && res.ok && res.context) {
      barState.online = true;
      barState.context = res.context;
      renderOrbisBar();
      renderOrbisSidebar();
    }
    if (item.nativeAnchor && item.nativeAnchor.isConnected) {
      realisticClick(item.nativeAnchor);
      return;
    }
    if (item.chatUrl) {
      const cur = location.href.split("#")[0];
      if (cur !== item.chatUrl.split("#")[0]) {
        await chrome.runtime.sendMessage({ type: "NAVIGATE_GEMINI_URL", url: item.chatUrl }).catch(() => {});
      }
      return;
    }
    await chrome.runtime.sendMessage({ type: "NAVIGATE_GEMINI_MODE", mode: item.mode || "chat" }).catch(() => {});
  }

  async function assignSessionOrChatToDirectory(target, cwdPath) {
    const update = target.sessionId
      ? { sessionId: target.sessionId, cwd: cwdPath, ...(target.title ? { title: target.title } : {}), chatUrl: target.chatUrl || "" }
      : { chatUrl: target.url, cwd: cwdPath, title: target.title, mode: "chat" };
    const res = await chrome.runtime.sendMessage({ type: "SET_ORBIS_CONTEXT", update }).catch(() => null);
    sidebarState.movingKey = "";
    if (res && res.ok && res.context) {
      barState.online = true;
      barState.context = res.context;
      renderOrbisBar();
      renderOrbisSidebar();
      decorateNativeSidebarChats();
    }
  }

  function decorateNativeSidebarChats() {
    if (disposed || isCustomizeRoute()) return;
    const ctx = barState.context;
    if (!ctx) return;
    if (!nativeTagStyleEl) {
      nativeTagStyleEl = document.createElement("style");
      nativeTagStyleEl.id = "orbis-gemini-sidebar-tag-style";
      nativeTagStyleEl.textContent = [
        ".orbis-native-cwd-badge { display: inline-flex; align-items: center; gap: 3px; margin-left: 6px; padding: 1px 6px; border-radius: 999px; font-size: 10.5px; line-height: 1.35; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: rgba(138,180,248,0.16); color: #8ab4f8; border: 1px solid rgba(138,180,248,0.28); vertical-align: middle; max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; flex-shrink: 0; }",
        "body:not([class*='dark']) .orbis-native-cwd-badge { background: rgba(26,115,232,0.10); color: #174ea6; border-color: rgba(26,115,232,0.24); }",
        ".orbis-native-cwd-assign { display: none; align-items: center; margin-left: 6px; padding: 1px 5px; border-radius: 999px; font-size: 10px; background: rgba(154,160,166,0.18); color: inherit; opacity: 0.8; cursor: pointer; flex-shrink: 0; }",
        "a:hover .orbis-native-cwd-assign { display: inline-flex; }",
      ].join("\n");
      (document.head || document.documentElement).appendChild(nativeTagStyleEl);
    }
    const byChatId = new Map();
    for (const s of (ctx.sidebarSessions || [])) {
      if (s.geminiChatId && s.geminiChatId !== "agent" && s.cwd) {
        byChatId.set(s.geminiChatId, s);
      }
    }
    const nativeChats = scanNativeSidebarChats();
    const fallbackAssignCwd = ctx.cwd || ctx.defaultCwd || (ctx.recentWorkspaces && ctx.recentWorkspaces[0]) || "";
    for (const chat of nativeChats) {
      const bound = byChatId.get(chat.chatId);
      let badge = chat.anchor.querySelector('[data-orbis-tag="1"]');
      if (bound && bound.cwd) {
        const label = "📁 " + folderBaseName(bound.cwd);
        if (!badge || !badge.classList.contains("orbis-native-cwd-badge")) {
          if (badge) badge.remove();
          badge = document.createElement("span");
          badge.setAttribute("data-orbis-tag", "1");
          badge.className = "orbis-native-cwd-badge";
          badge.addEventListener("click", e => {
            e.preventDefault();
            e.stopPropagation();
            sidebarState.movingKey = bound.sessionId;
            renderOrbisSidebar();
            if (sidebarHost) sidebarHost.scrollIntoView({ behavior: "smooth", block: "nearest" });
          });
          chat.anchor.appendChild(badge);
        }
        if (badge.textContent !== label) badge.textContent = label;
        badge.title = "归属目录: " + bound.cwd + "（点击在上方目录树改绑）";
      } else if (fallbackAssignCwd) {
        if (!badge || !badge.classList.contains("orbis-native-cwd-assign")) {
          if (badge) badge.remove();
          badge = document.createElement("span");
          badge.setAttribute("data-orbis-tag", "1");
          badge.className = "orbis-native-cwd-assign";
          badge.textContent = "📁+";
          badge.addEventListener("click", e => {
            e.preventDefault();
            e.stopPropagation();
            void assignSessionOrChatToDirectory(chat, fallbackAssignCwd);
          });
          chat.anchor.appendChild(badge);
        }
        badge.title = "点击归属到目录: " + fallbackAssignCwd;
      } else if (badge) {
        badge.remove();
      }
    }
  }

  function renderOrbisSidebar() {
    if (!sidebarShadow || disposed || isCustomizeRoute()) return;
    const dark = isDarkPage();
    const ctx = barState.context;
    const currentPageChatId = extractChatIdFromHref(location.href);
    const nativeChats = scanNativeSidebarChats();
    const nativeByChatId = new Map(nativeChats.map(c => [c.chatId, c]));

    const groups = new Map();
    const ensureGroup = rawCwd => {
      if (!rawCwd) return null;
      const key = normalizePathKey(rawCwd);
      if (!key) return null;
      if (!groups.has(key)) {
        groups.set(key, { key, cwd: rawCwd, name: folderBaseName(rawCwd), sessions: [] });
      }
      return groups.get(key);
    };

    if (ctx) {
      if (ctx.cwd) ensureGroup(ctx.cwd);
      for (const rw of (ctx.recentWorkspaces || [])) ensureGroup(rw);
      for (const s of (ctx.sidebarSessions || [])) {
        const g = ensureGroup(s.cwd);
        if (!g) continue;
        const matchedNative = s.geminiChatId && s.geminiChatId !== "agent" ? nativeByChatId.get(s.geminiChatId) : null;
        const preferNativeTitle = matchedNative && matchedNative.title && (!s.title || s.title === "新会话" || s.title === "你好");
        g.sessions.push({
          ...s,
          displayTitle: preferNativeTitle ? matchedNative.title : (s.title || (matchedNative && matchedNative.title) || "新会话"),
          nativeAnchor: matchedNative ? matchedNative.anchor : null,
        });
      }
    }

    const boundChatIds = new Set(
      ((ctx && ctx.sidebarSessions) || []).map(s => s.geminiChatId).filter(id => id && id !== "agent")
    );
    const unboundNative = nativeChats.filter(c => !boundChatIds.has(c.chatId));
    if (sidebarState.collapsedUnassigned === null) {
      sidebarState.collapsedUnassigned = unboundNative.length > 4;
    }
    const allFolderCwds = Array.from(groups.values()).map(g => g.cwd);

    sidebarShadow.innerHTML = "";
    const style = document.createElement("style");
    style.textContent = [
      ":host { all: initial; display: block; font-family: 'Google Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }",
      ".panel { display: flex; flex-direction: column; gap: 4px; padding: 8px; border-radius: 12px; margin-bottom: 6px; border: 1px solid " + (dark ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.08)") + "; background: " + (dark ? "rgba(30,31,34,0.86)" : "rgba(243,246,251,0.92)") + "; color: " + (dark ? "#e3e5e8" : "#1f2329") + "; font-size: 12px; }",
      ".hdr { display: flex; align-items: center; justify-content: space-between; padding: 2px 4px 4px 4px; border-bottom: 1px solid " + (dark ? "rgba(255,255,255,0.07)" : "rgba(0,0,0,0.06)") + "; }",
      ".hdr-title { display: inline-flex; align-items: center; gap: 5px; font-weight: 600; font-size: 11.5px; color: " + (dark ? "#c4c7cc" : "#444746") + "; }",
      ".dot { width: 6px; height: 6px; border-radius: 50%; background: " + (barState.online ? "#34a853" : "#9aa0a6") + "; }",
      ".mini-btn { padding: 2px 7px; border-radius: 6px; border: 1px solid " + (dark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.12)") + "; background: " + (dark ? "#282a2e" : "#ffffff") + "; color: inherit; cursor: pointer; font: 500 11px inherit; }",
      ".mini-btn:hover { background: " + (dark ? "#35383e" : "#e8eef7") + "; }",
      ".folder { display: flex; flex-direction: column; border-radius: 8px; overflow: hidden; }",
      ".folder-hdr { display: flex; align-items: center; gap: 5px; padding: 5px 6px; border-radius: 8px; cursor: pointer; user-select: none; font-weight: 600; }",
      ".folder-hdr:hover { background: " + (dark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.05)") + "; }",
      ".folder-hdr.current { color: " + (dark ? "#aecbfa" : "#174ea6") + "; }",
      ".folder-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
      ".folder-sub { font-weight: 400; font-size: 10px; opacity: 0.65; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; padding: 0 6px 3px 22px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
      ".count { font-size: 10px; font-weight: 600; padding: 1px 5px; border-radius: 999px; background: " + (dark ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.07)") + "; opacity: 0.85; }",
      ".icon-act { border: 0; background: transparent; color: inherit; opacity: 0.7; cursor: pointer; padding: 1px 5px; border-radius: 5px; font: 600 12px inherit; }",
      ".icon-act:hover { opacity: 1; background: " + (dark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.09)") + "; }",
      ".sess-list { display: flex; flex-direction: column; gap: 1px; padding-left: 12px; }",
      ".sess { display: flex; align-items: center; gap: 5px; padding: 4px 6px; border-radius: 7px; cursor: pointer; font-size: 11.5px; border-left: 2px solid transparent; }",
      ".sess:hover { background: " + (dark ? "rgba(255,255,255,0.07)" : "rgba(0,0,0,0.05)") + "; }",
      ".sess.active { border-left-color: " + (dark ? "#8ab4f8" : "#1a73e8") + "; background: " + (dark ? "rgba(138,180,248,0.14)" : "rgba(26,115,232,0.10)") + "; font-weight: 600; }",
      ".sess-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
      ".sess .move-btn { opacity: 0; transition: opacity 0.12s; font-size: 10.5px; padding: 1px 4px; }",
      ".sess:hover .move-btn { opacity: 0.85; }",
      ".mover { display: flex; flex-wrap: wrap; gap: 4px; padding: 4px 6px 6px 14px; }",
      ".chip { padding: 2px 7px; border-radius: 999px; border: 1px solid " + (dark ? "rgba(255,255,255,0.15)" : "rgba(0,0,0,0.13)") + "; background: " + (dark ? "#282a2e" : "#ffffff") + "; color: inherit; cursor: pointer; font: 10.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; max-width: 170px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
      ".chip:hover { border-color: " + (dark ? "#8ab4f8" : "#1a73e8") + "; }",
      ".adder { display: flex; flex-direction: column; gap: 5px; padding: 6px; border-radius: 8px; background: " + (dark ? "#16171a" : "#ffffff") + "; border: 1px solid " + (dark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.10)") + "; }",
      ".adder-row { display: flex; gap: 4px; align-items: center; }",
      ".inp { flex: 1; min-width: 0; padding: 4px 7px; border-radius: 6px; border: 1px solid " + (dark ? "#44474e" : "#c4c7c5") + "; background: " + (dark ? "#0f1012" : "#f8fafd") + "; color: inherit; font: 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }",
      ".dir-scroll { max-height: 120px; overflow-y: auto; display: flex; flex-direction: column; gap: 1px; }",
      ".dir-opt { display: flex; align-items: center; justify-content: space-between; padding: 3px 6px; border-radius: 5px; cursor: pointer; font: 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }",
      ".dir-opt:hover { background: " + (dark ? "#282a2e" : "#eef2f8") + "; }",
      ".empty { font-size: 11px; opacity: 0.65; padding: 4px 6px; }",
      ".err { font-size: 10.5px; color: " + (dark ? "#f28b82" : "#c5221f") + "; }",
    ].join("\n");
    sidebarShadow.appendChild(style);

    const panel = document.createElement("div");
    panel.className = "panel";

    const hdr = document.createElement("div");
    hdr.className = "hdr";
    const hdrTitle = document.createElement("span");
    hdrTitle.className = "hdr-title";
    const dot = document.createElement("span");
    dot.className = "dot";
    const txt = document.createElement("span");
    txt.textContent = "Orbis 目录会话";
    hdrTitle.append(dot, txt);
    const addFolderBtn = document.createElement("button");
    addFolderBtn.className = "mini-btn";
    addFolderBtn.textContent = sidebarState.addingFolder ? "收起" : "+ 目录";
    addFolderBtn.title = "选择本地目录并新建或绑定会话";
    addFolderBtn.addEventListener("click", () => {
      sidebarState.addingFolder = !sidebarState.addingFolder;
      if (sidebarState.addingFolder) {
        const start = (ctx && (ctx.cwd || ctx.defaultCwd)) || "";
        sidebarState.folderInput = start;
        void loadSidebarFolderBrowse(start);
      } else {
        renderOrbisSidebar();
      }
    });
    hdr.append(hdrTitle, addFolderBtn);
    panel.appendChild(hdr);

    if (sidebarState.addingFolder) {
      const adder = document.createElement("div");
      adder.className = "adder";
      const r1 = document.createElement("div");
      r1.className = "adder-row";
      const inp = document.createElement("input");
      inp.className = "inp";
      inp.placeholder = "本地目录路径…";
      inp.value = sidebarState.folderInput;
      inp.addEventListener("input", e => { sidebarState.folderInput = e.target.value; });
      inp.addEventListener("keydown", e => {
        e.stopPropagation();
        if (e.key === "Enter") void loadSidebarFolderBrowse(sidebarState.folderInput);
      });
      const brBtn = document.createElement("button");
      brBtn.className = "mini-btn";
      brBtn.textContent = "浏览";
      brBtn.addEventListener("click", () => void loadSidebarFolderBrowse(sidebarState.folderInput));
      const newInDirBtn = document.createElement("button");
      newInDirBtn.className = "mini-btn";
      newInDirBtn.textContent = "新建会话";
      newInDirBtn.addEventListener("click", () => {
        const p = (sidebarState.folderInput || (sidebarState.folderBrowse && sidebarState.folderBrowse.path) || "").trim();
        if (p) {
          sidebarState.addingFolder = false;
          void createNewChatInDirectory(p);
        }
      });
      r1.append(inp, brBtn, newInDirBtn);
      adder.appendChild(r1);

      if (sidebarState.folderBrowse && Array.isArray(sidebarState.folderBrowse.roots)) {
        const r2 = document.createElement("div");
        r2.className = "adder-row";
        r2.style.flexWrap = "wrap";
        for (const rootP of sidebarState.folderBrowse.roots) {
          const rb = document.createElement("button");
          rb.className = "chip";
          rb.textContent = rootP;
          rb.addEventListener("click", () => void loadSidebarFolderBrowse(rootP));
          r2.appendChild(rb);
        }
        if (sidebarState.folderBrowse.parent) {
          const up = document.createElement("button");
          up.className = "chip";
          up.textContent = "⬆ 上级";
          up.addEventListener("click", () => void loadSidebarFolderBrowse(sidebarState.folderBrowse.parent));
          r2.appendChild(up);
        }
        adder.appendChild(r2);
      }
      if (sidebarState.folderError) {
        const err = document.createElement("div");
        err.className = "err";
        err.textContent = sidebarState.folderError;
        adder.appendChild(err);
      }
      const dScroll = document.createElement("div");
      dScroll.className = "dir-scroll";
      if (sidebarState.folderBrowseLoading) {
        const ld = document.createElement("div");
        ld.className = "empty";
        ld.textContent = "读取目录中…";
        dScroll.appendChild(ld);
      } else if (sidebarState.folderBrowse && Array.isArray(sidebarState.folderBrowse.directories)) {
        for (const d of sidebarState.folderBrowse.directories) {
          const opt = document.createElement("div");
          opt.className = "dir-opt";
          const nm = document.createElement("span");
          nm.textContent = "📁 " + d.name;
          nm.style.overflow = "hidden";
          nm.style.textOverflow = "ellipsis";
          nm.style.whiteSpace = "nowrap";
          const useBtn = document.createElement("button");
          useBtn.className = "mini-btn";
          useBtn.textContent = "新建";
          useBtn.addEventListener("click", e => {
            e.stopPropagation();
            sidebarState.addingFolder = false;
            void createNewChatInDirectory(d.path);
          });
          opt.addEventListener("click", () => void loadSidebarFolderBrowse(d.path));
          opt.append(nm, useBtn);
          dScroll.appendChild(opt);
        }
      }
      adder.appendChild(dScroll);
      panel.appendChild(adder);
    }

    if (!barState.online || !ctx) {
      const off = document.createElement("div");
      off.className = "empty";
      off.textContent = "等待连接本地 Orbis Host…";
      panel.appendChild(off);
      sidebarShadow.appendChild(panel);
      return;
    }

    const activeCwdKey = normalizePathKey(ctx.cwd || "");
    if (groups.size === 0) {
      const emp = document.createElement("div");
      emp.className = "empty";
      emp.textContent = "暂无已归属目录，点击右上角「+ 目录」创建";
      panel.appendChild(emp);
    }

    for (const group of groups.values()) {
      const folderBox = document.createElement("div");
      folderBox.className = "folder";
      const collapsed = sidebarState.collapsedDirs.has(group.key);
      const isCurrentDir = activeCwdKey && activeCwdKey === group.key;

      const fHdr = document.createElement("div");
      fHdr.className = "folder-hdr" + (isCurrentDir ? " current" : "");
      fHdr.title = group.cwd;
      const chev = document.createElement("span");
      chev.textContent = collapsed ? "▸" : "▾";
      chev.style.width = "10px";
      const fIcon = document.createElement("span");
      fIcon.textContent = "📁";
      const fName = document.createElement("span");
      fName.className = "folder-name";
      fName.textContent = group.name;
      const cnt = document.createElement("span");
      cnt.className = "count";
      cnt.textContent = String(group.sessions.length);
      const plus = document.createElement("button");
      plus.className = "icon-act";
      plus.textContent = "＋";
      plus.title = "在 " + group.cwd + " 下新建会话";
      plus.addEventListener("click", e => {
        e.stopPropagation();
        void createNewChatInDirectory(group.cwd);
      });
      fHdr.addEventListener("click", () => {
        if (collapsed) sidebarState.collapsedDirs.delete(group.key);
        else sidebarState.collapsedDirs.add(group.key);
        saveCollapsedDirs();
        renderOrbisSidebar();
      });
      fHdr.append(chev, fIcon, fName, cnt, plus);
      folderBox.appendChild(fHdr);

      if (!collapsed) {
        const sub = document.createElement("div");
        sub.className = "folder-sub";
        sub.textContent = shortPathLabel(group.cwd);
        sub.title = group.cwd;
        folderBox.appendChild(sub);

        const sList = document.createElement("div");
        sList.className = "sess-list";
        if (group.sessions.length === 0) {
          const none = document.createElement("div");
          none.className = "empty";
          none.textContent = "暂无会话（点 ＋ 新建，或将下方对话归属到此目录）";
          sList.appendChild(none);
        }
        for (const item of group.sessions) {
          const isCurrent = (ctx.boundSessionId && ctx.boundSessionId === item.sessionId) ||
            (item.geminiChatId && item.geminiChatId !== "agent" && item.geminiChatId === currentPageChatId);
          const row = document.createElement("div");
          row.className = "sess" + (isCurrent ? " active" : "");
          row.title = item.displayTitle + "\n目录: " + group.cwd;
          const mIcon = document.createElement("span");
          mIcon.textContent = item.mode === "task" ? "⚡" : "💬";
          mIcon.title = item.mode === "task" ? "任务模式" : "对话模式";
          const sTitle = document.createElement("span");
          sTitle.className = "sess-title";
          sTitle.textContent = item.displayTitle;
          const mvBtn = document.createElement("button");
          mvBtn.className = "icon-act move-btn";
          mvBtn.textContent = "⇄";
          mvBtn.title = "更改此会话的归属目录";
          mvBtn.addEventListener("click", e => {
            e.stopPropagation();
            sidebarState.movingKey = sidebarState.movingKey === item.sessionId ? "" : item.sessionId;
            renderOrbisSidebar();
          });
          row.addEventListener("click", () => void openSidebarSession(item));
          row.append(mIcon, sTitle, mvBtn);
          sList.appendChild(row);

          if (sidebarState.movingKey === item.sessionId) {
            const mover = document.createElement("div");
            mover.className = "mover";
            for (const targetCwd of allFolderCwds) {
              if (normalizePathKey(targetCwd) === group.key) continue;
              const c = document.createElement("button");
              c.className = "chip";
              c.title = "迁移到 " + targetCwd;
              c.textContent = "→ 📁 " + folderBaseName(targetCwd);
              c.addEventListener("click", e => {
                e.stopPropagation();
                void assignSessionOrChatToDirectory(item, targetCwd);
              });
              mover.appendChild(c);
            }
            const pickOther = document.createElement("button");
            pickOther.className = "chip";
            pickOther.textContent = "浏览其他目录…";
            pickOther.addEventListener("click", e => {
              e.stopPropagation();
              barState.pickerOpen = true;
              barState.pathInput = group.cwd;
              void loadBrowseDirectory(group.cwd);
            });
            mover.appendChild(pickOther);
            sList.appendChild(mover);
          }
        }
        folderBox.appendChild(sList);
      }
      panel.appendChild(folderBox);
    }

    if (unboundNative.length > 0) {
      const uBox = document.createElement("div");
      uBox.className = "folder";
      const uCollapsed = Boolean(sidebarState.collapsedUnassigned);
      const uHdr = document.createElement("div");
      uHdr.className = "folder-hdr";
      const uChev = document.createElement("span");
      uChev.textContent = uCollapsed ? "▸" : "▾";
      uChev.style.width = "10px";
      const uIcon = document.createElement("span");
      uIcon.textContent = "📂";
      const uName = document.createElement("span");
      uName.className = "folder-name";
      uName.textContent = "未归属目录";
      const uCnt = document.createElement("span");
      uCnt.className = "count";
      uCnt.textContent = String(unboundNative.length);
      uHdr.addEventListener("click", () => {
        sidebarState.collapsedUnassigned = !uCollapsed;
        renderOrbisSidebar();
      });
      uHdr.append(uChev, uIcon, uName, uCnt);
      uBox.appendChild(uHdr);

      if (!uCollapsed) {
        const uList = document.createElement("div");
        uList.className = "sess-list";
        for (const chat of unboundNative.slice(0, 15)) {
          const isCur = chat.chatId === currentPageChatId;
          const row = document.createElement("div");
          row.className = "sess" + (isCur ? " active" : "");
          row.title = chat.title;
          const icon = document.createElement("span");
          icon.textContent = "•";
          const st = document.createElement("span");
          st.className = "sess-title";
          st.textContent = chat.title;
          const bindBtn = document.createElement("button");
          bindBtn.className = "icon-act move-btn";
          bindBtn.style.opacity = "0.85";
          bindBtn.textContent = "归属▾";
          bindBtn.title = "将此对话归属到本地目录";
          bindBtn.addEventListener("click", e => {
            e.stopPropagation();
            if (allFolderCwds.length === 1) {
              void assignSessionOrChatToDirectory(chat, allFolderCwds[0]);
            } else {
              sidebarState.movingKey = sidebarState.movingKey === chat.chatId ? "" : chat.chatId;
              renderOrbisSidebar();
            }
          });
          row.addEventListener("click", () => {
            if (chat.anchor && chat.anchor.isConnected) realisticClick(chat.anchor);
          });
          row.append(icon, st, bindBtn);
          uList.appendChild(row);

          if (sidebarState.movingKey === chat.chatId) {
            const mover = document.createElement("div");
            mover.className = "mover";
            for (const targetCwd of allFolderCwds) {
              const c = document.createElement("button");
              c.className = "chip";
              c.title = "归属到 " + targetCwd;
              c.textContent = "📁 " + folderBaseName(targetCwd);
              c.addEventListener("click", e => {
                e.stopPropagation();
                void assignSessionOrChatToDirectory(chat, targetCwd);
              });
              mover.appendChild(c);
            }
            if (allFolderCwds.length === 0 && ctx.defaultCwd) {
              const c = document.createElement("button");
              c.className = "chip";
              c.textContent = "📁 " + folderBaseName(ctx.defaultCwd);
              c.addEventListener("click", e => {
                e.stopPropagation();
                void assignSessionOrChatToDirectory(chat, ctx.defaultCwd);
              });
              mover.appendChild(c);
            }
            uList.appendChild(mover);
          }
        }
        uBox.appendChild(uList);
      }
      panel.appendChild(uBox);
    }

    sidebarShadow.appendChild(panel);
  }

  function computeMissingDirectSendAttachments(composer, ctx) {
    if (!composer || !ctx) return null;
    const rawUserText = composerText(composer).trim();
    if (!rawUserText) return null;
    const wantedMcps = Array.isArray(ctx.resolvedMcps) ? ctx.resolvedMcps : [];
    const missingMcps = wantedMcps.filter(handle => {
      const norm = normalizeMcpName(handle);
      if (!norm || hasMountedMcpChip(composer, norm)) return false;
      const flexRe = new RegExp("@" + escapeRegex(handle).replace(/\s+/g, "[\\s·•\\-_]+"), "i");
      return !flexRe.test(rawUserText);
    });
    const boundCwd = ctx.cwd || "";
    const needsCwdTag = Boolean(boundCwd && barState.lastInjectedCwd !== boundCwd && !/\[Orbis Workspace:/i.test(rawUserText));
    if (missingMcps.length === 0 && !needsCwdTag) return null;
    return { rawUserText, missingMcps, boundCwd, needsCwdTag };
  }

  async function augmentDirectWebSendIfNeeded(triggerKind) {
    if (activeTask || barState.injectingDirectSend || !barState.autoAttachWebSend || isCustomizeRoute() || isGuestPage()) return false;
    const composer = findComposer();
    const plan = computeMissingDirectSendAttachments(composer, barState.context);
    if (!plan) return false;
    const { rawUserText, missingMcps, boundCwd, needsCwdTag } = plan;

    barState.injectingDirectSend = true;
    barState.statusHint = "正在挂载目录与 @MCP…";
    renderOrbisBar();
    try {
      const hasExistingChips = Boolean(composer.querySelector && composer.querySelector('mat-chip, .mat-mdc-chip, [data-mention], [contenteditable="false"]'));
      if (!hasExistingChips) {
        clearComposer(composer);
        for (const handle of missingMcps) {
          const target = findComposer() || composer;
          await mountSingleMcpMention(target, handle);
        }
        const prefix = needsCwdTag ? ("[Orbis Workspace: " + boundCwd + "]\n\n") : "";
        if (needsCwdTag) barState.lastInjectedCwd = boundCwd;
        const target = findComposer() || composer;
        await insertTextSingleShot(target, prefix + rawUserText);
      } else {
        if (needsCwdTag) {
          await insertTextSingleShot(composer, " [Orbis Workspace: " + boundCwd + "] ");
          barState.lastInjectedCwd = boundCwd;
        }
        for (const handle of missingMcps) {
          const target = findComposer() || composer;
          await mountSingleMcpMention(target, handle);
        }
      }
      await dismissOverlays();
      await sleep(120);
      const send = findSendButton(composer);
      if (send) {
        realisticClick(send);
      } else if (triggerKind === "enter") {
        const target = findComposer() || composer;
        placeCaretAtEnd(target);
        target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      }
      return true;
    } finally {
      barState.statusHint = "";
      renderOrbisBar();
      setTimeout(() => { barState.injectingDirectSend = false; }, 350);
    }
  }

  function onDocumentKeyDownCapture(event) {
    if (disposed || activeTask || barState.injectingDirectSend || !barState.autoAttachWebSend || isCustomizeRoute() || isGuestPage()) return;
    if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return;
    const composer = findComposer();
    if (!composer || (event.target !== composer && !(composer.contains && composer.contains(event.target)))) return;
    if (document.querySelector('.cdk-overlay-container [role="option"], .cdk-overlay-container [role="menuitem"], [role="menu"] [role="menuitem"]')) return;
    if (!computeMissingDirectSendAttachments(composer, barState.context)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void augmentDirectWebSendIfNeeded("enter");
  }

  function onDocumentClickCapture(event) {
    if (disposed || activeTask || barState.injectingDirectSend || !barState.autoAttachWebSend || isCustomizeRoute() || isGuestPage()) return;
    const composer = findComposer();
    const send = findSendButton(composer);
    if (!send || (event.target !== send && !(send.contains && send.contains(event.target)))) return;
    if (!computeMissingDirectSendAttachments(composer, barState.context)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void augmentDirectWebSendIfNeeded("click");
  }

  function onRuntimeMessage(message, _sender, sendResponse) {
    if (disposed) return false;
    if (message && message.type === "PING_TASK") {
      sendResponse({ ok: true, activeTask, version: EXTENSION_VERSION });
      return false;
    }
    if (message && message.type === "SCRAPE_CONNECTORS") {
      void scrapeInstalledConnectorsWithWait().then(scraped => {
        if (scraped.authoritative) postPageStatus(true);
        sendResponse({ ok: true, mcps: scraped.mcps, authoritative: scraped.authoritative, account: getAccount() });
      }).catch(error => sendResponse({ ok: false, error: String(error && error.message || error) }));
      return true;
    }
    if (message && message.type === "RUN_TASK") {
      void run(message.task).then(sendResponse);
      return true;
    }
    if (message && message.type === "CANCEL_TASK") {
      void cancel(message.taskId).then(() => sendResponse({ ok: true }));
      return true;
    }
    if (message && message.type === "FETCH_ARTIFACT") {
      fetch(message.url, { credentials: "include", cache: "no-store" })
        .then(response => { if (!response.ok) throw new Error("artifact_http_" + response.status); return response.blob(); })
        .then(blob => sendResponse({ blob }))
        .catch(error => sendResponse({ error: String(error.message || error) }));
      return true;
    }
    return false;
  }

  document.addEventListener("keydown", onDocumentKeyDownCapture, true);
  document.addEventListener("click", onDocumentClickCapture, true);
  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  const initialSnap = snapshotConversation();
  priorUserCount = initialSnap.userCount;
  priorResponseCount = initialSnap.assistantNodes.length;
  passiveTimer = setInterval(observePassive, 300);
  uiTimer = setInterval(() => {
    if (disposed || isCustomizeRoute()) return;
    ensureOrbisBarMounted();
    ensureOrbisSidebarMounted();
    void refreshOrbisBarContext(false);
  }, 1200);
  ensureOrbisBarMounted();
  ensureOrbisSidebarMounted();
  void refreshOrbisBarContext(true);

  window.__orbisGeminiWebBridge = {
    version: EXTENSION_VERSION,
    dispose() {
      disposed = true;
      if (passiveTimer !== null) { clearInterval(passiveTimer); passiveTimer = null; }
      if (uiTimer !== null) { clearInterval(uiTimer); uiTimer = null; }
      try { chrome.runtime.onMessage.removeListener(onRuntimeMessage); } catch (_) {}
      document.removeEventListener("keydown", onDocumentKeyDownCapture, true);
      document.removeEventListener("click", onDocumentClickCapture, true);
      if (barHost && barHost.parentElement) barHost.parentElement.removeChild(barHost);
      barHost = null;
      barShadow = null;
      if (sidebarHost && sidebarHost.parentElement) sidebarHost.parentElement.removeChild(sidebarHost);
      sidebarHost = null;
      sidebarShadow = null;
      if (nativeTagStyleEl && nativeTagStyleEl.parentElement) nativeTagStyleEl.parentElement.removeChild(nativeTagStyleEl);
      nativeTagStyleEl = null;
      for (const tag of document.querySelectorAll('[data-orbis-tag="1"]')) tag.remove();
    },
  };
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
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, text, { encoding: "utf8", mode });
  await chmod(temporary, mode).catch(() => undefined);
  const retryCodes = new Set(["EPERM", "EACCES", "EBUSY"]);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temporary, path);
        return;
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
