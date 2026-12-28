import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type GeminiWebExtensionConfig = {
  readonly serverUrl: string;
  readonly token: string;
  readonly updatedAt?: number | undefined;
};

export const GEMINI_WEB_EXTENSION_VERSION = "1.7.0";

const MANIFEST = {
  manifest_version: 3,
  name: "Orbis Gemini Web Bridge",
  version: GEMINI_WEB_EXTENSION_VERSION,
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
let lastPageState = { blockedReason: "", account: "", availableMcps: [], availableModels: [], activeModel: null };
let pollBusy = false;
let pollTimer = null;
let currentPollAbort = null;
let pollWakePending = false;
let lastSentStateSignature = "";
let sessionRestored = false;
let mcpProbeBusy = false;
let lastMcpProbeAt = 0;
let lastMcpProbeAccount = "";
let connectorsAuthoritative = false;
let agentRouteUnsupported = false;
let detectedBrowserKind = "";
let warmupBusy = false;
let warmupTabId = null;
let warmupCreatePromise = null;
let lastInMemoryReloadTarget = "";
let lastInMemoryReloadAt = 0;
let lastContextRevision = 0;
const AUTO_RELOAD_COOLDOWN_MS = 60 * 1000;
const agentFallbackChatBySession = new Map();

async function resolveBrowserKind() {
  if (detectedBrowserKind) return detectedBrowserKind;
  try {
    const ua = (typeof navigator !== "undefined" && navigator.userAgent) ? navigator.userAgent : "";
    if (/\bEdg\//i.test(ua)) { detectedBrowserKind = "edge"; return detectedBrowserKind; }
    if (typeof navigator !== "undefined" && navigator.brave && typeof navigator.brave.isBrave === "function") {
      const brave = await Promise.resolve(navigator.brave.isBrave()).catch(() => false);
      if (brave) { detectedBrowserKind = "brave"; return detectedBrowserKind; }
    }
    if (/\bArc\//i.test(ua)) { detectedBrowserKind = "arc"; return detectedBrowserKind; }
    if (/\bChromium\//i.test(ua)) { detectedBrowserKind = "chromium"; return detectedBrowserKind; }
  } catch (_) {}
  detectedBrowserKind = "chrome";
  return detectedBrowserKind;
}

async function readDiskManifestVersion() {
  try {
    const response = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" });
    if (!response.ok) return null;
    const data = await response.json();
    return data && typeof data.version === "string" ? data.version.trim() : null;
  } catch (_) {
    return null;
  }
}

async function maybeHotReloadExtension(expectedVersion, forceReload = false) {
  const wanted = typeof expectedVersion === "string" ? expectedVersion.trim() : "";
  if (activeTaskId || warmupBusy) return false;
  const currentVersion = chrome.runtime.getManifest().version;
  if (!forceReload && (!wanted || !currentVersion || wanted === currentVersion)) return false;
  if (!chrome.runtime || typeof chrome.runtime.reload !== "function") return false;
  if (!forceReload) {
    const cfg = await config();
    if (cfg.override) return false;
    const now = Date.now();
    if (lastInMemoryReloadTarget === wanted && now - lastInMemoryReloadAt < AUTO_RELOAD_COOLDOWN_MS) return false;
    try {
      if (chrome.storage && chrome.storage.local && typeof chrome.storage.local.get === "function") {
        const stored = await chrome.storage.local.get(["lastAutoReloadTarget", "lastAutoReloadAt"]);
        if (
          stored &&
          stored.lastAutoReloadTarget === wanted &&
          typeof stored.lastAutoReloadAt === "number" &&
          now - stored.lastAutoReloadAt < AUTO_RELOAD_COOLDOWN_MS
        ) {
          return false;
        }
      }
    } catch (_) {}
    const diskVersion = await readDiskManifestVersion();
    if (!diskVersion || diskVersion !== wanted) return false;
  }
  const now = Date.now();
  if (wanted) {
    lastInMemoryReloadTarget = wanted;
    lastInMemoryReloadAt = now;
    try {
      if (chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === "function") {
        await Promise.resolve(chrome.storage.local.set({ lastAutoReloadTarget: wanted, lastAutoReloadAt: now }));
      }
    } catch (_) {}
  }
  if (activeTaskId || warmupBusy) return false;
  try {
    chrome.runtime.reload();
    return true;
  } catch (_) {
    return false;
  }
}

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
    const cached = await chrome.storage.local.get(["cachedMcps", "cachedMcpsAt", "cachedMcpsAccount", "cachedMcpsSchema", "cachedModels", "cachedModelsSchema", "cachedActiveModel"]);
    if (cached.cachedMcpsSchema === 6 && Array.isArray(cached.cachedMcps) && cached.cachedMcps.length > 0) {
      lastPageState.availableMcps = mergeUniqueMcps(cached.cachedMcps, lastPageState.availableMcps);
      lastMcpProbeAt = typeof cached.cachedMcpsAt === "number" ? cached.cachedMcpsAt : 0;
      lastMcpProbeAccount = typeof cached.cachedMcpsAccount === "string" ? cached.cachedMcpsAccount : "";
    }
    if (cached.cachedModelsSchema === 4 && Array.isArray(cached.cachedModels) && cached.cachedModels.length > 0) {
      lastPageState.availableModels = cached.cachedModels;
    }
    if (cached.cachedActiveModel && typeof cached.cachedActiveModel.value === "string" && typeof cached.cachedActiveModel.label === "string") {
      lastPageState.activeModel = cached.cachedActiveModel;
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
  const extSignal = options && options.signal;
  if (extSignal) {
    if (extSignal.aborted) controller.abort();
    else extSignal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs || 35000);
  const nextOptions = { ...(options || {}) };
  delete nextOptions.signal;
  return fetch(url, { ...nextOptions, signal: controller.signal }).finally(() => clearTimeout(timer));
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
function normalizeAccount(raw) {
  const cleaned = String(raw || "").replace(/[\r\n\0]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const m = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.exec(cleaned);
  return m && m[0] ? m[0].toLowerCase() : cleaned.slice(0, 256).toLowerCase();
}
function extractAccountSlot(raw) {
  try {
    const parsed = new URL(raw || "");
    if (parsed.hostname !== "gemini.google.com") return "";
    const m = /^\/(u\/\d+\/)/i.exec(parsed.pathname);
    return m && m[1] ? m[1].toLowerCase() : "";
  } catch (_) { return ""; }
}
function resolveAccountBaseUrl(tabs, preferredTabId = null) {
  const list = Array.isArray(tabs) ? tabs : [];
  const preferred = (preferredTabId !== null
    ? list.find(tab => tab && tab.id === preferredTabId)
    : null) || list.find(tab => tab && tab.active) || null;
  if (preferred && preferred.url) {
    try {
      const parsed = new URL(preferred.url);
      if (parsed.hostname === "gemini.google.com") {
        const slot = extractAccountSlot(preferred.url);
        return parsed.origin + "/" + slot;
      }
    } catch (_) {}
  }
  for (const tab of list) {
    try {
      const parsed = new URL(tab.url || "");
      const slot = extractAccountSlot(tab.url || "");
      if (slot) return parsed.origin + "/" + slot;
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
async function probeInstalledConnectors(force = false, preferredTabId = null) {
  if (mcpProbeBusy) return lastPageState.availableMcps || [];
  if (lastPageState.blockedReason) return lastPageState.availableMcps || [];
  if (!chrome.tabs || typeof chrome.tabs.create !== "function" || typeof chrome.tabs.remove !== "function") {
    return lastPageState.availableMcps || [];
  }
  const now = Date.now();
  const currentAccount = normalizeAccount(lastPageState.account);
  const lastProbed = normalizeAccount(lastMcpProbeAccount);
  const accountChanged = Boolean(currentAccount && lastProbed && currentAccount !== lastProbed);
  if (!force && !accountChanged && connectorsAuthoritative && (now - lastMcpProbeAt < MCP_PROBE_TTL_MS)) {
    return lastPageState.availableMcps || [];
  }
  const found = await pageTabs();
  if (!force && found.tabs.length === 0) return lastPageState.availableMcps || [];
  mcpProbeBusy = true;
  let probeTabId = null;
  try {
    const baseUrl = resolveAccountBaseUrl(found.tabs, preferredTabId);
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
      lastMcpProbeAccount = normalizeAccount(result.account) || currentAccount || lastMcpProbeAccount;
      if (chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === "function") {
        try {
          await Promise.resolve(chrome.storage.local.set({
            cachedMcps: cleaned,
            cachedMcpsAt: lastMcpProbeAt,
            cachedMcpsAccount: lastMcpProbeAccount,
            cachedMcpsSchema: 6,
          }));
        } catch (_) {}
      }
    } else if (result && result.ok && Array.isArray(result.mcps) && result.mcps.length > 0) {
      lastPageState = {
        ...lastPageState,
        availableMcps: mergeUniqueMcps(lastPageState.availableMcps || [], result.mcps),
      };
    }
    wakePoll(35);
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
  const [found, browserKind] = await Promise.all([pageTabs(), resolveBrowserKind()]);
  return {
    ...found,
    hasGeminiTab: found.tabs.length > 0,
    blockedReason: lastPageState.blockedReason || "",
    account: lastPageState.account || "",
    availableMcps: Array.isArray(lastPageState.availableMcps) ? lastPageState.availableMcps : [],
    authoritativeMcps: connectorsAuthoritative,
    availableModels: Array.isArray(lastPageState.availableModels) ? lastPageState.availableModels : [],
    activeModel: lastPageState.activeModel || null,
    extensionVersion: chrome.runtime.getManifest().version,
    browserKind,
  };
}
async function dispatchControlSync(controls) {
  if (!controls || activeTaskId) return;
  try {
    const found = await pageTabs();
    if (!found.tabs.length) return;
    const wantedUrl = typeof controls.chatUrl === "string" ? controls.chatUrl.trim().split("#")[0] : "";
    let targetTab = null;
    if (wantedUrl) {
      targetTab = found.tabs.find(tab => (tab.url || "").split("#")[0] === wantedUrl) || null;
    } else {
      targetTab = found.tabs.find(tab => tab.active && (isAppHomeUrl(tab.url || "") || isAgentHomeUrl(tab.url || "")))
        || found.tabs.find(tab => isAppHomeUrl(tab.url || "") || isAgentHomeUrl(tab.url || ""))
        || found.tabs.find(tab => tab.active)
        || found.tabs[0]
        || null;
    }
    if (!targetTab || typeof targetTab.id !== "number") return;
    await ensureContentScript(targetTab.id);
    await chrome.tabs.sendMessage(targetTab.id, { type: "APPLY_WEB_CONTROLS", controls }).catch(() => {});
  } catch (_) {}
}
function extractGeminiChatKeyForMatch(raw) {
  try {
    const parsed = new URL(raw || "");
    if (parsed.hostname !== "gemini.google.com") return "";
    const match = /^\/(?:u\/\d+\/)?(app|agent)\/([A-Za-z0-9_-]+)(?:\/|$)/i.exec(parsed.pathname);
    return match ? (match[1].toLowerCase() + ":" + match[2]) : "";
  } catch (_) {
    return "";
  }
}
async function ackInteractionAction(ack) {
  if (!ack || typeof ack.actionId !== "string" || !ack.actionId) return;
  try {
    await bridgeRequest("/api/ext/interactions/ack", {
      method: "POST",
      body: JSON.stringify(ack),
      timeoutMs: 8000,
    }, false);
  } catch (_) {}
}
async function dispatchInteractionActions(actions) {
  if (!Array.isArray(actions) || actions.length === 0) return;
  const found = await pageTabs().catch(() => ({ tabs: [] }));
  for (const action of actions) {
    if (!action || typeof action.actionId !== "string") continue;
    try {
      let targetTab = null;
      if (action.taskId && activeTaskId === action.taskId && typeof activeTabId === "number") {
        targetTab = found.tabs.find(tab => tab.id === activeTabId) || { id: activeTabId };
      }
      const wantedUrl = typeof action.chatUrl === "string" ? action.chatUrl.trim().split("#")[0] : "";
      if (!targetTab && wantedUrl) {
        const wantedChatKey = extractGeminiChatKeyForMatch(wantedUrl);
        targetTab = found.tabs.find(tab => {
          const tabClean = (tab.url || "").split("#")[0];
          if (tabClean === wantedUrl) return true;
          return Boolean(wantedChatKey && extractGeminiChatKeyForMatch(tabClean) === wantedChatKey);
        }) || null;
        if (!targetTab) {
          await ackInteractionAction({ actionId: action.actionId, ok: false, error: "tab_not_found" });
          continue;
        }
      }
      if (!targetTab) {
        if (found.tabs.length === 1) {
          targetTab = found.tabs[0];
        } else {
          targetTab = found.tabs.find(tab => tab.active && (isAppHomeUrl(tab.url || "") || isAgentHomeUrl(tab.url || ""))) || null;
          if (!targetTab && found.tabs.length > 1) {
            await ackInteractionAction({ actionId: action.actionId, ok: false, error: "ambiguous_gemini_tabs" });
            continue;
          }
        }
      }
      if (!targetTab || typeof targetTab.id !== "number") {
        await ackInteractionAction({ actionId: action.actionId, ok: false, error: "tab_not_found" });
        continue;
      }
      await ensureContentScript(targetTab.id);
      const res = await chrome.tabs.sendMessage(targetTab.id, { type: "RESOLVE_INTERACTION", action }).catch(err => ({
        ok: false,
        error: String(err && err.message || err || "tab_message_failed"),
      }));
      await ackInteractionAction({
        actionId: action.actionId,
        ok: Boolean(res && res.ok),
        ...(res && res.applied ? { applied: true } : {}),
        ...(res && res.alreadyResolved ? { alreadyResolved: true } : {}),
        ...(res && res.error ? { error: String(res.error).slice(0, 256) } : {}),
      });
    } catch (err) {
      await ackInteractionAction({
        actionId: action.actionId,
        ok: false,
        error: String(err && err.message || err || "dispatch_failed").slice(0, 256),
      });
    }
  }
}
function isAgentThreadUrl(raw) {
  try {
    const parsed = new URL(raw || "");
    return parsed.hostname === "gemini.google.com" && /^\/(?:u\/\d+\/)?agent\/[A-Za-z0-9_-]+(?:\/|$)/i.test(parsed.pathname);
  } catch (_) { return false; }
}
function isAgentHomeUrl(raw) {
  try {
    const parsed = new URL(raw || "");
    return parsed.hostname === "gemini.google.com" && /^\/(?:u\/\d+\/)?agent\/?$/i.test(parsed.pathname);
  } catch (_) { return false; }
}
async function createGeminiTabSafe(url, active) {
  const makeActive = Boolean(active);
  if (chrome.tabs && typeof chrome.tabs.create === "function") {
    try {
      const created = await chrome.tabs.create({ url, active: makeActive });
      if (created && typeof created.id === "number") return created;
    } catch (_) {
      // Browser may be running in background/Dock with zero open normal windows ("No current window").
    }
  }
  if (chrome.windows && typeof chrome.windows.create === "function") {
    const win = await chrome.windows.create({ url, focused: makeActive });
    const firstTab = win && Array.isArray(win.tabs) ? win.tabs[0] : null;
    if (firstTab && typeof firstTab.id === "number") return firstTab;
    if (win && typeof win.id === "number" && chrome.tabs && typeof chrome.tabs.query === "function") {
      const winTabs = await chrome.tabs.query({ windowId: win.id }).catch(() => []);
      if (winTabs[0] && typeof winTabs[0].id === "number") return winTabs[0];
    }
  }
  throw new Error("gemini_tab_open_failed");
}
async function warmupGeminiTab(rawUrl) {
  if (warmupBusy || activeTaskId) return;
  let safeUrl = APP_URL;
  try {
    const parsed = new URL(String(rawUrl || APP_URL));
    if (parsed.protocol === "https:" && parsed.hostname === "gemini.google.com") {
      safeUrl = parsed.toString();
    }
  } catch (_) {}
  warmupBusy = true;
  try {
    const creating = (async () => {
      const existing = await pageTabs();
      if (activeTaskId || existing.tabs.length > 0) return null;
      const created = await createGeminiTabSafe(safeUrl, false);
      if (created && typeof created.id === "number") {
        warmupTabId = created.id;
        return created;
      }
      return null;
    })();
    warmupCreatePromise = creating;
    const tab = await creating.finally(() => {
      if (warmupCreatePromise === creating) warmupCreatePromise = null;
    });
    if (tab && typeof tab.id === "number") {
      const ready = await waitForTab(tab.id, 25000);
      if (ready && !activeTaskId) {
        await ensureContentScript(tab.id);
      }
    }
  } catch (_) {
  } finally {
    warmupCreatePromise = null;
    warmupTabId = null;
    warmupBusy = false;
    wakePoll(40);
  }
}
async function getOrOpenTaskTab(task) {
  if (warmupCreatePromise) {
    await warmupCreatePromise.catch(() => null);
  }
  const all = await pageTabs();
  if (all.tabs.length === 0 && warmupTabId !== null && chrome.tabs && typeof chrome.tabs.get === "function") {
    const pendingWarm = await chrome.tabs.get(warmupTabId).catch(() => null);
    const candidateUrl = pendingWarm ? String(pendingWarm.url || pendingWarm.pendingUrl || "") : "";
    if (
      pendingWarm &&
      !pendingWarm.discarded &&
      typeof pendingWarm.id === "number" &&
      /^https:\/\/gemini\.google\.com(?:\/|$)/i.test(candidateUrl) &&
      !isCustomizeUrl(candidateUrl)
    ) {
      all.tabs.push(pendingWarm.url ? pendingWarm : { ...pendingWarm, url: candidateUrl });
    }
  }
  const effectiveMode = task.mode === "chat" ? "chat" : "task";
  const baseUrl = resolveAccountBaseUrl(all.tabs);
  const agentHomeUrl = baseUrl + "agent";
  const appHomeUrl = baseUrl + "app";
  const rawWanted = typeof task.chatUrl === "string" ? task.chatUrl.trim() : "";
  if (!rawWanted && task.sessionUuid) {
    agentFallbackChatBySession.delete(task.sessionUuid);
  }
  const fallbackSessionUrl = (effectiveMode === "task" && rawWanted && task.sessionUuid)
    ? (agentFallbackChatBySession.get(task.sessionUuid) || "")
    : "";

  let wantedThread = "";
  if (effectiveMode === "task") {
    if (!agentRouteUnsupported && isAgentThreadUrl(rawWanted)) wantedThread = rawWanted;
    else if (isAppChatUrl(rawWanted)) wantedThread = rawWanted;
    else if (isAppChatUrl(fallbackSessionUrl)) wantedThread = fallbackSessionUrl;
  } else if (isAppChatUrl(rawWanted)) {
    wantedThread = rawWanted;
  }

  if (wantedThread) {
    const exact = all.tabs.find(tab => (tab.url || "").split("#")[0] === wantedThread.split("#")[0]);
    if (exact) return { tab: exact, targetUrl: "" };
    const wantedSlot = extractAccountSlot(wantedThread);
    const sameSlotTabs = all.tabs.filter(tab => extractAccountSlot(tab.url || "") === wantedSlot);
    const pool = sameSlotTabs.length > 0 ? sameSlotTabs : all.tabs;
    const reusable = pool.find(tab => isAppHomeUrl(tab.url || "") || isAgentHomeUrl(tab.url || ""))
      || pool.find(tab => tab.active)
      || pool[0];
    if (reusable) return { tab: reusable, targetUrl: wantedThread };
    const created = await createGeminiTabSafe(wantedThread, true);
    activeTabId = created.id;
    await saveSessionState();
    await waitForTab(created.id, 45000);
    return { tab: await chrome.tabs.get(created.id), targetUrl: "" };
  }

  const baseSlot = extractAccountSlot(baseUrl);
  const baseSlotTabs = all.tabs.filter(tab => extractAccountSlot(tab.url || "") === baseSlot);
  const homePool = baseSlotTabs.length > 0 ? baseSlotTabs : all.tabs;

  if (effectiveMode === "task") {
    const reusableAppHome = homePool.find(tab => tab.active && isAppHomeUrl(tab.url || ""))
      || homePool.find(tab => isAppHomeUrl(tab.url || ""));
    if (reusableAppHome) return { tab: reusableAppHome, targetUrl: "" };
    if (!agentRouteUnsupported) {
      const existingAgentHome = homePool.find(tab => tab.active && isAgentHomeUrl(tab.url || ""))
        || homePool.find(tab => isAgentHomeUrl(tab.url || ""));
      if (existingAgentHome) return { tab: existingAgentHome, targetUrl: "" };
      const existingAgentAny = homePool.find(tab => tab.active && isAgentUrl(tab.url || ""))
        || homePool.find(tab => isAgentUrl(tab.url || ""));
      if (existingAgentAny) return { tab: existingAgentAny, targetUrl: agentHomeUrl };
    }
    const existingAny = homePool.find(tab => tab.active) || homePool[0];
    if (existingAny) return { tab: existingAny, targetUrl: appHomeUrl };
    const created = await createGeminiTabSafe(appHomeUrl, true);
    activeTabId = created.id;
    await saveSessionState();
    await waitForTab(created.id, 45000);
    return { tab: await chrome.tabs.get(created.id), targetUrl: "" };
  }

  const reusableAppHome = homePool.find(tab => tab.active && isAppHomeUrl(tab.url || ""))
    || homePool.find(tab => isAppHomeUrl(tab.url || ""));
  if (reusableAppHome) return { tab: reusableAppHome, targetUrl: "" };
  const existingAny = homePool.find(tab => tab.active) || homePool[0];
  if (existingAny) return { tab: existingAny, targetUrl: appHomeUrl };
  const created = await createGeminiTabSafe(appHomeUrl, true);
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
  if (activeTaskId === taskId) {
    activeTaskId = null;
    activeTabId = null;
    await saveSessionState();
  }
  try { await bridgeRequest("/api/ext/tasks/" + encodeURIComponent(taskId) + "/finish", { method: "POST", body: JSON.stringify({ status, ...result }) }, false); } catch (_) {}
  cancelIds.delete(taskId);
  wakePoll(20);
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
  if (activeTaskId && activeTaskId !== task.id) return;
  activeTaskId = task.id;
  await saveSessionState();
  try {
    const resolved = await getOrOpenTaskTab(task);
    if (activeTaskId !== task.id || cancelIds.has(task.id)) throw new Error("cancelled");
    const tab = resolved && resolved.tab;
    if (!tab || typeof tab.id !== "number") throw new Error("gemini_tab_open_failed");
    activeTabId = tab.id;
    await saveSessionState();
    if (resolved.targetUrl) {
      const pendingClean = String(tab.pendingUrl || "").split("#")[0];
      const targetClean = String(resolved.targetUrl || "").split("#")[0];
      if (tab.status !== "complete" && pendingClean && pendingClean === targetClean) {
        if (!await waitForTab(tab.id, 45000)) throw new Error("chat_unavailable");
      } else {
        const progressUrl = isAgentUrl(resolved.targetUrl) || isAppChatUrl(resolved.targetUrl) ? resolved.targetUrl : "";
        await reportProgress(task.id, { stage: "opening_chat", chatUrl: progressUrl, thinkingText: "", responseText: "" });
        await chrome.tabs.update(tab.id, { url: resolved.targetUrl });
        if (!await waitForTab(tab.id, 45000)) throw new Error("chat_unavailable");
      }
    } else if (tab.status !== "complete") {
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
    if (result && !result.ok && result.tryAgentRoute && task.mode !== "chat" && !agentRouteUnsupported) {
      const allNow = await pageTabs();
      const baseNow = resolveAccountBaseUrl(allNow.tabs);
      const agentTarget = baseNow + "agent";
      await reportProgress(task.id, { stage: "opening_chat", chatUrl: "", thinkingText: "", responseText: "" });
      await chrome.tabs.update(tab.id, { url: agentTarget });
      if (!await waitForTab(tab.id, 45000)) throw new Error("chat_unavailable");
      await ensureContentScript(tab.id);
      if (cancelIds.has(task.id)) throw new Error("cancelled");
      currentTab = await chrome.tabs.get(tab.id).catch(() => tab);
      result = await chrome.tabs.sendMessage(tab.id, {
        type: "RUN_TASK",
        task: { ...task, refs, triedAgentRoute: true },
      });
    }
    if (result && !result.ok && result.fallbackToApp && task.mode !== "chat") {
      agentRouteUnsupported = true;
      const allNow = await pageTabs();
      const baseNow = resolveAccountBaseUrl(allNow.tabs);
      const rawTaskChatUrl = typeof task.chatUrl === "string" ? task.chatUrl.trim() : "";
      const fallbackUrl = (rawTaskChatUrl && task.sessionUuid && agentFallbackChatBySession.get(task.sessionUuid)) || (baseNow + "app");
      await reportProgress(task.id, { stage: "opening_chat", chatUrl: isAppChatUrl(fallbackUrl) ? fallbackUrl : "", thinkingText: "", responseText: "" });
      await chrome.tabs.update(tab.id, { url: fallbackUrl });
      if (!await waitForTab(tab.id, 45000)) throw new Error("chat_unavailable");
      await ensureContentScript(tab.id);
      if (cancelIds.has(task.id)) throw new Error("cancelled");
      currentTab = await chrome.tabs.get(tab.id).catch(() => tab);
      result = await chrome.tabs.sendMessage(tab.id, {
        type: "RUN_TASK",
        task: { ...task, refs, forceAppTaskMode: true, triedAgentRoute: true },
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
    const settledAccount = normalizeAccount((result && result.account) || lastPageState.account);
    if (task.mode !== "chat" && task.sessionUuid && isAppChatUrl(settledUrl)) {
      agentFallbackChatBySession.set(task.sessionUuid, settledUrl);
    }
    await finish(task.id, "completed", {
      text: result.responseText || "",
      thinkingText: result.thinkingText || "",
      chatUrl: settledUrl,
      ...(settledAccount ? { account: settledAccount } : {}),
      artifacts,
    });
    if (tab && typeof tab.id === "number") {
      void chrome.tabs.sendMessage(tab.id, { type: "REFRESH_ORBIS_BAR" }).catch(() => {});
    }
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
  pollWakePending = false;
  let nextDelayMs = 500;
  try {
    await restoreSessionState();
    const state = await statusForPoll();
    lastSentStateSignature = JSON.stringify([
      state.hasGeminiTab,
      state.activeTabs,
      state.blockedReason,
      state.account,
      state.availableMcps,
      state.availableModels,
      state.activeModel,
    ]);
    const abortCtrl = new AbortController();
    currentPollAbort = abortCtrl;
    const response = await bridgeRequest("/api/ext/poll", {
      method: "POST",
      signal: abortCtrl.signal,
      body: JSON.stringify({
        activeTabs: state.activeTabs,
        hasGeminiTab: state.hasGeminiTab,
        activeChatUrls: state.activeChatUrls,
        availableMcps: state.availableMcps,
        authoritativeMcps: state.authoritativeMcps,
        availableModels: state.availableModels,
        ...(state.activeModel ? { activeModel: state.activeModel } : {}),
        blockedReason: state.blockedReason,
        account: state.account,
        extensionVersion: state.extensionVersion,
        browserKind: state.browserKind,
      }),
      timeoutMs: 35000,
    });
    currentPollAbort = null;
    if (typeof response.contextRevision === "number" && response.contextRevision > 0) {
      if (lastContextRevision > 0 && response.contextRevision !== lastContextRevision) {
        for (const tab of state.tabs) {
          if (typeof tab.id === "number") {
            void chrome.tabs.sendMessage(tab.id, { type: "REFRESH_ORBIS_BAR" }).catch(() => {});
          }
        }
      }
      lastContextRevision = response.contextRevision;
    }
    for (const taskId of Array.isArray(response.cancelTaskIds) ? response.cancelTaskIds : []) {
      cancelIds.add(taskId);
      if (activeTaskId === taskId && activeTabId !== null) {
        await chrome.tabs.sendMessage(activeTabId, { type: "CANCEL_TASK", taskId }).catch(() => {});
      }
    }
    if (Array.isArray(response.interactionActions) && response.interactionActions.length > 0) {
      void dispatchInteractionActions(response.interactionActions);
    }
    if (response.controlSync && !response.task && !activeTaskId) {
      void dispatchControlSync(response.controlSync);
    }
    if (response.task) {
      const expectedPrev = activeTaskId;
      if (expectedPrev && expectedPrev !== response.task.id) {
        const waitStart = Date.now();
        while (activeTaskId === expectedPrev && Date.now() - waitStart < 8000) {
          await new Promise(resolve => setTimeout(resolve, 40));
        }
        if (activeTaskId === expectedPrev && cancelIds.has(expectedPrev)) {
          activeTaskId = response.task.id;
          activeTabId = null;
          await saveSessionState();
          void dispatch(response.task);
        } else if (!activeTaskId) {
          activeTaskId = response.task.id;
          await saveSessionState();
          void dispatch(response.task);
        } else if (activeTaskId !== response.task.id) {
          await finish(response.task.id, "failed", {
            errorCode: "page_busy",
            errorMessage: "Previous task is still running on Gemini tab",
          });
        }
      } else if (!activeTaskId) {
        activeTaskId = response.task.id;
        await saveSessionState();
        void dispatch(response.task);
      }
    } else if (!activeTaskId) {
      if (await maybeHotReloadExtension(response.expectedExtensionVersion, response.forceReload === true)) {
        return;
      }
      if (!mcpProbeBusy) {
        if (!state.hasGeminiTab && typeof response.warmupUrl === "string" && response.warmupUrl) {
          void warmupGeminiTab(response.warmupUrl);
        } else if (state.hasGeminiTab) {
          const stale = !connectorsAuthoritative || (Date.now() - lastMcpProbeAt > MCP_PROBE_TTL_MS);
          if (stale) void probeInstalledConnectors(false);
        }
      }
    }
  } catch (_) {
    currentPollAbort = null;
    if (pollWakePending) {
      pollWakePending = false;
      nextDelayMs = 25;
    } else {
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  } finally {
    currentPollAbort = null;
    pollBusy = false;
    schedulePoll(pollWakePending ? 25 : nextDelayMs);
  }
}
function schedulePoll(delayMs = 500) {
  if (pollTimer !== null) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => { pollTimer = null; void poll(); }, delayMs);
}
function wakePoll(delayMs = 40) {
  pollWakePending = true;
  if (currentPollAbort) {
    try { currentPollAbort.abort(); } catch (_) {}
    return;
  }
  if (!pollBusy) schedulePoll(delayMs);
}
async function refreshAllOpenGeminiTabs() {
  try {
    const found = await pageTabs();
    for (const tab of found.tabs) {
      if (typeof tab.id === "number") {
        await ensureContentScript(tab.id);
      }
    }
  } catch (_) {}
}
chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === ALARM) schedulePoll(); });
chrome.runtime.onStartup.addListener(() => { void refreshAllOpenGeminiTabs(); schedulePoll(20); });
chrome.runtime.onInstalled.addListener(() => { void refreshAllOpenGeminiTabs(); schedulePoll(20); });
setTimeout(() => { void refreshAllOpenGeminiTabs(); }, 180);
chrome.runtime.onSuspend.addListener(() => { if (pollTimer !== null) clearTimeout(pollTimer); pollTimer = null; });
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.type === "PAGE_STATUS") {
    const senderTabId = sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
    const prevAccount = normalizeAccount(lastPageState.account);
    const nextAccount = normalizeAccount(message.account);
    const accountSwitched = Boolean(prevAccount && nextAccount && prevAccount !== nextAccount);
    if (accountSwitched) {
      connectorsAuthoritative = false;
      lastMcpProbeAt = 0;
    }
    const incomingMcps = Array.isArray(message.availableMcps) && message.availableMcps.length > 0
      ? (message.authoritativeConnectors || accountSwitched
          ? mergeUniqueMcps(message.availableMcps, [])
          : mergeUniqueMcps(lastPageState.availableMcps || [], message.availableMcps))
      : (accountSwitched ? [] : (lastPageState.availableMcps || []));
    if (message.authoritativeConnectors) {
      connectorsAuthoritative = true;
      lastMcpProbeAt = Date.now();
      if (nextAccount) lastMcpProbeAccount = nextAccount;
      if (chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === "function") {
        try {
          Promise.resolve(chrome.storage.local.set({
            cachedMcps: incomingMcps,
            cachedMcpsAt: lastMcpProbeAt,
            cachedMcpsAccount: lastMcpProbeAccount,
            cachedMcpsSchema: 6,
          })).catch(() => {});
        } catch (_) {}
      }
    }
    const incomingModels = Array.isArray(message.availableModels) && message.availableModels.length > 0
      ? message.availableModels.slice(0, 16)
      : (accountSwitched ? [] : (lastPageState.availableModels || []));
    const incomingActiveModel = (message.activeModel && typeof message.activeModel.value === "string" && typeof message.activeModel.label === "string")
      ? { value: message.activeModel.value, label: message.activeModel.label }
      : (accountSwitched ? null : (lastPageState.activeModel || null));
    if (chrome.storage && chrome.storage.local && typeof chrome.storage.local.set === "function") {
      const toStore = {};
      if (Array.isArray(message.availableModels) && message.availableModels.length > 0) {
        toStore.cachedModels = incomingModels;
        toStore.cachedModelsAccount = nextAccount || prevAccount;
        toStore.cachedModelsSchema = 4;
      } else if (accountSwitched) {
        toStore.cachedModels = [];
        toStore.cachedModelsAccount = nextAccount;
        toStore.cachedModelsSchema = 4;
      }
      if (incomingActiveModel) {
        toStore.cachedActiveModel = incomingActiveModel;
      } else if (accountSwitched) {
        toStore.cachedActiveModel = null;
      }
      if (Object.keys(toStore).length > 0) {
        try { Promise.resolve(chrome.storage.local.set(toStore)).catch(() => {}); } catch (_) {}
      }
    }
    if ((sender.tab && sender.tab.id === activeTabId) || !activeTaskId) {
      const focusableSender = !sender.tab || sender.tab.active || sender.tab.id === activeTabId || !lastPageState.activeModel || accountSwitched;
      lastPageState = {
        blockedReason: String(message.blockedReason || ""),
        account: nextAccount || prevAccount,
        availableMcps: incomingMcps,
        availableModels: incomingModels,
        activeModel: focusableSender ? incomingActiveModel : (lastPageState.activeModel || incomingActiveModel),
      };
    } else {
      lastPageState = { ...lastPageState, availableMcps: incomingMcps, availableModels: incomingModels };
    }
    if ((!connectorsAuthoritative || accountSwitched) && !mcpProbeBusy && !activeTaskId) {
      void probeInstalledConnectors(accountSwitched, senderTabId);
    }
    const nextSig = JSON.stringify([
      true,
      lastPageState.blockedReason,
      lastPageState.account,
      lastPageState.availableMcps,
      lastPageState.availableModels,
      lastPageState.activeModel,
    ]);
    if (!lastSentStateSignature.startsWith("[true,") || !lastSentStateSignature.includes(nextSig.slice(6))) {
      wakePoll(35);
    }
    sendResponse({ ok: true });
    return false;
  }
  if (message && message.type === "TASK_PROGRESS") {
    const progressPayload = {
      stage: message.stage || "generating",
      chatUrl: message.chatUrl || "",
      thinkingText: message.thinkingText || "",
      responseText: message.responseText || "",
      ...(message.interaction !== undefined ? { interaction: message.interaction } : {}),
      ...(message.approvedMcp ? { approvedMcp: message.approvedMcp } : {}),
    };
    void reportProgress(message.taskId, progressPayload).then(value => sendResponse(value));
    return true;
  }
  if (message && message.type === "INTERACTION_ACK") {
    void ackInteractionAction(message.ack).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message && message.type === "PASSIVE_TURN") {
    const turnPayload = message.turn && typeof message.turn === "object" ? { ...message.turn } : {};
    const turnAccount = normalizeAccount(turnPayload.account || lastPageState.account);
    if (turnAccount) turnPayload.account = turnAccount;
    void bridgeRequest("/api/ext/passive-turn", { method: "POST", body: JSON.stringify(turnPayload) })
      .then(data => sendResponse({ ...(data && typeof data === "object" ? data : {}), ok: true }))
      .catch(() => sendResponse({ ok: false }));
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
  if (message && message.type === "REPORT_DELETED_CHATS") {
    const chatIds = Array.isArray(message.chatIds) ? message.chatIds : [];
    const chatUrl = typeof message.chatUrl === "string" ? message.chatUrl : "";
    const account = normalizeAccount(message.account || lastPageState.account);
    void bridgeRequest("/api/ext/deleted-chats", {
      method: "POST",
      body: JSON.stringify({ chatIds, chatUrl, ...(account ? { account } : {}) }),
      timeoutMs: 10000,
    }).then(async data => {
      if (typeof data.contextRevision === "number" && data.contextRevision > 0) {
        lastContextRevision = data.contextRevision;
      }
      const found = await pageTabs().catch(() => ({ tabs: [] }));
      for (const tab of found.tabs) {
        if (typeof tab.id === "number" && (!sender.tab || tab.id !== sender.tab.id)) {
          void chrome.tabs.sendMessage(tab.id, { type: "REFRESH_ORBIS_BAR" }).catch(() => {});
        }
      }
      schedulePoll(40);
      sendResponse({ ok: true, context: data.context });
    }).catch(error => sendResponse({ ok: false, error: String(error && error.message || error) }));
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
      const base = resolveAccountBaseUrl(found.tabs, tabId);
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
      const targetHref = parsed.toString();
      const checkDeleted = message.checkDeletedOnRedirect === true && isAppChatUrl(targetHref);
      const expectedAccount = normalizeAccount(message.expectedAccount);
      const targetSessionId = typeof message.sessionId === "string" ? message.sessionId : "";
      const targetTitle = typeof message.sessionTitle === "string" ? message.sessionTitle : "";
      const targetMode = message.sessionMode === "task" ? "task" : "chat";
      void chrome.tabs.update(tabId, { url: targetHref })
        .then(() => {
          sendResponse({ ok: true });
          if (checkDeleted) {
            void (async () => {
              const loaded = await waitForTab(tabId, 15000);
              if (!loaded) return;
              await new Promise(resolve => setTimeout(resolve, 650));
              const settled = await chrome.tabs.get(tabId).catch(() => null);
              if (settled && settled.status === "complete" && !lastPageState.blockedReason && isAppHomeUrl(settled.url || "")) {
                const ping = await chrome.tabs.sendMessage(tabId, { type: "PING_TASK" }).catch(() => null);
                const settledAccount = normalizeAccount((ping && ping.account) || lastPageState.account);
                const isAccountMismatch = Boolean(expectedAccount && settledAccount && expectedAccount !== settledAccount);
                if (isAccountMismatch) {
                  void chrome.tabs.sendMessage(tabId, {
                    type: "ACCOUNT_MISMATCH_REDIRECT",
                    sessionId: targetSessionId,
                    expectedAccount,
                    currentAccount: settledAccount,
                    title: targetTitle,
                    mode: targetMode,
                  }).catch(() => {});
                  return;
                }
                const data = await bridgeRequest("/api/ext/deleted-chats", {
                  method: "POST",
                  body: JSON.stringify({
                    chatIds: [targetHref],
                    chatUrl: settled.url || "",
                    ...(settledAccount ? { account: settledAccount } : {}),
                  }),
                  timeoutMs: 10000,
                }).catch(() => null);
                if (data && typeof data.contextRevision === "number" && data.contextRevision > 0) {
                  lastContextRevision = data.contextRevision;
                }
                void chrome.tabs.sendMessage(tabId, { type: "REFRESH_ORBIS_BAR" }).catch(() => {});
              }
            })();
          }
        })
        .catch(err => sendResponse({ ok: false, error: String(err && err.message || err) }));
      return true;
    } catch (_) {
      sendResponse({ ok: false, error: "invalid_url" });
      return false;
    }
  }
  if (message && message.type === "RELOAD_ORBIS_EXTENSION") {
    sendResponse({ ok: true });
    setTimeout(() => {
      void maybeHotReloadExtension(undefined, true);
    }, 40);
    return false;
  }
  if (message && message.type === "CONFIG_UPDATED") { schedulePoll(20); sendResponse({ ok: true }); }
  return false;
});
schedulePoll(20);
`;

const CONTENT_JS = String.raw`
(() => {
  const EXTENSION_VERSION = (() => {
    try { return chrome.runtime.getManifest().version || "1.7.0"; } catch (_) { return "1.7.0"; }
  })();
  function isExtensionVersionOlder(currentRaw, expectedRaw) {
    const parse = v => {
      const cleaned = String(v || "").trim().replace(/^v/i, "");
      if (!/^\d+(?:\.\d+){0,3}$/.test(cleaned)) return null;
      return cleaned.split(".").map(n => parseInt(n, 10));
    };
    const cur = parse(currentRaw);
    const exp = parse(expectedRaw);
    if (!cur || !exp) return false;
    const len = Math.max(cur.length, exp.length);
    for (let i = 0; i < len; i += 1) {
      const l = cur[i] || 0;
      const r = exp[i] || 0;
      if (l < r) return true;
      if (l > r) return false;
    }
    return false;
  }
  const BRIDGE_EPOCH = String(Date.now()) + "-" + Math.random().toString(36).slice(2);
  const ORBIS_OWNED_SELECTOR = "#orbis-gemini-web-bar-host, #orbis-gemini-web-sidebar-host, #orbis-gemini-web-modal-host, #orbis-gemini-web-menu-host";
  const ORBIS_OWNED_IDS = new Set(["orbis-gemini-web-bar-host", "orbis-gemini-web-sidebar-host", "orbis-gemini-web-modal-host", "orbis-gemini-web-menu-host"]);
  if (window.__orbisGeminiWebBridge && typeof window.__orbisGeminiWebBridge.dispose === "function") {
    try { window.__orbisGeminiWebBridge.dispose(); } catch (_) {}
  }
  try {
    if (document.documentElement) {
      document.documentElement.setAttribute("data-orbis-bridge-epoch", BRIDGE_EPOCH);
    }
    for (const stale of document.querySelectorAll("#orbis-gemini-web-bar-host, #orbis-gemini-web-sidebar-host, #orbis-gemini-web-modal-host, #orbis-gemini-web-menu-host, #orbis-gemini-sidebar-tag-style, [data-orbis-tag]")) {
      stale.remove();
    }
    for (const prevRow of document.querySelectorAll('[data-orbis-conv-row="1"]')) {
      prevRow.removeAttribute("data-orbis-conv-row");
      prevRow.removeAttribute("data-orbis-row-wired");
      if (prevRow.style && prevRow.style.removeProperty) {
        prevRow.style.removeProperty("--orbis-conv-pad-right");
      }
    }
  } catch (_) {}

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
      'button[aria-label*="Cancel task" i]',
      'button[aria-label*="停止"]',
      'button[aria-label*="取消任务"]',
      'button[data-test-id="stop-button"]',
      'button[data-test-id*="stop" i]',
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
      'spark-thinking-steps',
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
  const MENTION_CHIP_SELECTOR = 'mat-chip, .mat-mdc-chip, [data-mention], [data-at-mention-chip], .query-mention-chip, .ql-mention, [contenteditable="false"]';
  const PASSIVE_MENTION_CHIP_SELECTOR = '[data-mention], [data-at-mention-chip], .query-mention-chip, .ql-mention, mat-chip, .mat-mdc-chip';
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
  const BUILTIN_NON_MCP_RE = /^(?:google\s*(?:workspace|flights|hotels|maps|drive|docs|sheets|slides|keep|tasks|calendar|photos|contacts|password\s*manager|videos?)?|videos?|labs?|contacts|gemini\s*notebook|personal\s*intelligence(?:\s*suite)?|verify\s*ai|search\s*services|spotify|github|youtube(?:\s*music)?|gmail|upload(?:\s*(?:files?|images?|&\s*tools))?|上传(?:文件|图片|和工具)?|task\s*mode|任务模式|agent(?:\s*new)?|deep\s*research|深度研究|guided\s*learning|canvas|gems?|saved\s*info|more\s*tools|更多工具|thinking\s*level|思考(?:深度|强度|级别|水平)|share(?:\s*conversation)?|pin|unpin|rename|mark\s*as\s*(?:unread|read)|分享(?:对话)?|置顶|取消置顶|重命名|标为未读|标为已读|more_horiz|more_vert|expand_more|expand_less|chevron_right|chevron_left|arrow_drop_down|open_in_new|close|add|check|delete|edit|settings|tune|search|menu)$/iu;
  const ALLOW_PATTERNS = [
    /^(?:在此对话中允许|在此聊天中允许|本次对话允许|Allow\s+in\s+this\s+chat|Allow\s+for\s+this\s+chat)$/iu,
    /^(?:允许一次|仅允许一次|Allow\s+once|Allow\s+this\s+time)$/iu,
    /^(?:允许|确认运行|继续执行|运行工具|Allow|Run\s+tool)$/iu,
    /^(?:始终允许|总是允许|Always\s+allow)$/iu,
  ];
  const SYNTHETIC_APPROVAL_USER_RE = /^(?:在此对话中允许|在此聊天中允许|本次对话允许|允许一次|仅允许一次|允许|确认运行|继续执行|始终允许|总是允许|Allow\s+in\s+this\s+chat|Allow\s+for\s+this\s+chat|Allow\s+once|Allow\s+this\s+time|Allow|Confirm|Run\s+tool|Always\s+allow)$/iu;
  const MCP_CONFIRMATION_CARD_TEXT_RE = /(?:Let\s+Gemini\s+use\s+["“][^"”]+["”]\s+from\s+|(?:允许|让)\s*Gemini\s*使用)[\s\S]{0,400}?(?:\bTool\s*:|工具\s*[：:])/iu;
  const STANDALONE_MCP_CONFIRMATION_CARD_RE = /^(?:#{1,4}\s+[^\n]+\n+)?(?:Let\s+Gemini\s+use\s+["“][^"”]+["”]\s+from\s+[^\n]+|(?:允许|让)\s*Gemini\s*使用[^\n]+)\n+(?:Tool|工具)\s*[：:]\s*[^\n]+(?:\n+-\s+[^\n]+)*$/iu;
  const ACTION_CONFIRM_PATTERNS = [
    /^(?:开始研究|开始深度研究|Start\s+research|Begin\s+research)$/iu,
    /^(?:确认并继续|确认执行|允许操作|批准|授权|发送邮件|发送消息|创建日程|创建活动|更新日程|拨打电话|开始通话|开始执行|开始任务|Confirm\s+and\s+continue|Approve|Authorize|Send\s+(?:email|message)|Create\s+event|Update\s+event|Place\s+call|Start\s+(?:call|task))$/iu,
    /^(?:发送|创建|更新|保存|删除|回复|继续|确认|确定|是|Send|Create|Update|Save|Delete|Reply|Call|Start|Continue|Confirm|Yes)$/iu,
  ];
  const EXPLICIT_CONFIRM_CARD_SELECTOR = [
    'tool-confirmation',
    'action-confirmation',
    'mat-card',
    '.mat-mdc-card',
    '[role="dialog"]',
    '[role="alertdialog"]',
    '[class*="confirm"]',
    '[class*="approval"]',
    '[class*="permission"]',
    '[class*="workspace"]',
    '[class*="tool-call"]',
    '[data-test-id*="confirm"]',
  ].join(", ");
  const REJECT_PATTERN = /^(?:拒绝|不允许|取消|不发送|不创建|不保存|放弃|跳过|否|不，谢谢|停止|Deny|Don['’]t\s+(?:allow|send|call)|Do\s+not\s+allow|Reject|Cancel|Discard|Decline|Skip|No(?:,\s*thanks)?|Dismiss)$/iu;
  const ACTION_SECONDARY_PATTERN = /^(?:修改计划|编辑计划|调整计划|编辑|修改|Edit(?:\s+plan)?|Modify(?:\s+plan)?|Change\s+plan)$/iu;
  const DETAILS_TOGGLE_PATTERN = /^(?:显示详情|查看详情|展开详情|隐藏详情|收起详情|详情|Show\s+details|Hide\s+details|View\s+details|Details)$/iu;
  const QUESTION_SUBMIT_PATTERN = /^(?:提交|继续|下一步|完成|确认|确定|发送|应用|Submit|Continue|Next|Done|Confirm|Send|Apply)$/iu;
  const QUESTION_SKIP_PATTERN = /^(?:跳过|取消|暂不回答|Skip|Cancel|Dismiss)$/iu;
  const OTHER_OPTION_LABEL_PATTERN = /^(?:其他|其它|自定义|自行输入|填写其他|输入其他(?:内容)?|Other|Something\s+else|Custom|Type\s+your\s+own|None\s+of\s+the\s+above)(?:[：:….\s].*)?$/iu;
  const FEEDBACK_BUTTON_RE = /^(?:good\s*response|bad\s*response|helpful|not\s*helpful|copy(?:\s*(?:code|response|table))?|run\s*code|share(?:\s*(?:response|conversation))?|export\s*to(?:\s+\S+)*|open\s*in\s*(?:docs|sheets|gmail|colab)|double-?check(?:\s*response)?|google\s*it|more(?:\s*options|\s*actions)?|modify\s*response|listen|read\s*aloud|show\s*thoughts|hide\s*thoughts|reply\s*to\s*message|赞|踩|有帮助|没帮助|复制(?:代码|回答|表格)?|运行代码|分享(?:回答|对话)?|导出到.*|在\s*(?:Docs|Sheets|Gmail|Colab)\s*中打开|核查回答|更多(?:选项|操作)?|修改回答|调整回答|朗读|收听|显示思路|隐藏思路|回复(?:此)?消息)$/iu;

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let disposed = false;
  let activeTask = null;
  let activeTaskStartedAt = 0;
  let cancelTaskId = null;
  let passiveTimer = null;
  let uiTimer = null;
  let passivePending = false;
  const passiveStateByUrl = new Map();
  const reconciledTailByUrl = new Set();
  let appHomeBaselineUserNode = null;
  let pendingWebSend = null;
  let lastObservedPageModel = "";
  let lastSyncedContextModel = "";
  let applyingWebControlsUntil = 0;
  let modelProbeDone = false;
  let modelProbeBusy = false;
  let lastUserInteractionAt = 0;
  const pageLoadedAt = Date.now();
  let discoveredMcps = new Set();
  let discoveredModels = [];
  const clickedApprovalAt = new WeakMap();
  const autoClickCountByButton = new WeakMap();
  const autoExpandedDetails = new WeakSet();
  const resolvedInteractionUntilByFp = new Map();
  let postInteractionGraceUntil = 0;
  let pendingApprovedMcpHint = null;
  const SIG_SEP = String.fromCharCode(0);
  const MAX_TEXT = 500000;

  try {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && typeof chrome.storage.local.get === "function") {
      Promise.resolve(chrome.storage.local.get(["cachedModels", "cachedModelsSchema"])).then(cached => {
        if (cached && cached.cachedModelsSchema === 4 && Array.isArray(cached.cachedModels) && cached.cachedModels.length >= 1 && discoveredModels.length === 0) {
          discoveredModels = cached.cachedModels;
          modelProbeDone = true;
        }
      }).catch(() => {});
    }
  } catch (_) {}

  function isFollowingInDom(earlier, later) {
    if (!earlier || !later || earlier === later) return false;
    if (typeof earlier.compareDocumentPosition === "function") {
      return Boolean(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING);
    }
    const allEls = document.documentElement && document.documentElement.querySelectorAll
      ? Array.from(document.documentElement.querySelectorAll("*"))
      : [];
    const idxA = allEls.indexOf(earlier);
    const idxB = allEls.indexOf(later);
    return idxA >= 0 && idxB > idxA;
  }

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
        if (node.closest && node.closest(ORBIS_OWNED_SELECTOR)) continue;
        if (!mustBeVisible || visible(node)) return node;
      }
    }
    return null;
  }
  function all(selectors, root = document) {
    const result = [];
    for (const selector of selectors) {
      for (const node of root.querySelectorAll(selector)) {
        if (node.closest && node.closest(ORBIS_OWNED_SELECTOR)) continue;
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
    if (node.closest("conversations-list, mat-sidenav, bard-sidenav, nav, aside, [role=\"navigation\"], a[href], " + ORBIS_OWNED_SELECTOR)) {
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

    const headings = Array.from(document.querySelectorAll("h1, h2, h3, h4, div, span")).filter(el => {
      if (!visible(el) || isSidebarOrChatHistoryNode(el)) return false;
      const t = (el.textContent || "").trim();
      return customHeadingRe.test(t) && el.children.length === 0;
    });

    for (const btn of document.querySelectorAll('button[aria-label], [role="button"][aria-label]')) {
      if (!visible(btn) || isSidebarOrChatHistoryNode(btn)) continue;
      if (headings.length > 0 && !headings.some(h => Boolean(h.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING))) {
        continue;
      }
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

  function extractDetachedBlockText(cloneRoot) {
    if (!cloneRoot) return "";
    if (cloneRoot.querySelectorAll) {
      for (const br of Array.from(cloneRoot.querySelectorAll("br"))) {
        br.replaceWith(document.createTextNode("\n"));
      }
      for (const blk of Array.from(cloneRoot.querySelectorAll("p, div, li, pre, tr, blockquote, h1, h2, h3, h4, h5, h6"))) {
        blk.appendChild(document.createTextNode("\n"));
      }
    }
    return (cloneRoot.textContent || "")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  function stripLeadingOrbisMentions(input, extraHandles = []) {
    let cur = String(input || "").trim();
    if (!cur) return "";
    const mergedHandles = [...extraHandles, ...collectAllKnownMcps(barState && barState.context)]
      .map(h => String(h || "").replace(/^@+/, "").trim())
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    const boundedOrbisRe = /^@(?:[Oo]rbis(?:[\s·•\-_]+(?:Workstation|Studio|Dev[\s·•\-_]+Box|[A-Z0-9][A-Z0-9._-]*|[A-Za-z0-9._-]*\d[A-Za-z0-9._-]*)){1,3})(?:\s+|$)/u;
    let changed = true;
    while (changed && cur) {
      changed = false;
      for (const handle of mergedHandles) {
        const escaped = escapeRegex(handle).replace(/\s+/g, "[\\s·•\\-_]+");
        const re = new RegExp("^@" + escaped + "(?:\\s+|$)", "iu");
        if (re.test(cur)) {
          cur = cur.replace(re, "").trim();
          changed = true;
        }
      }
      if (boundedOrbisRe.test(cur)) {
        cur = cur.replace(boundedOrbisRe, "").trim();
        changed = true;
      }
      if (/^\[Orbis Workspace:[^\]]*\]\s*/iu.test(cur)) {
        cur = cur.replace(/^\[Orbis Workspace:[^\]]*\]\s*/iu, "").trim();
        changed = true;
      }
    }
    return cur;
  }
  function cleanUserTextString(rawText, extraHandles = []) {
    const base = String(rawText || "")
      .replace(/\u00a0/g, " ")
      .replace(/^(?:你说|You said)\s+/iu, "")
      .replace(/[ \t]*\[Orbis Workspace:[^\]]*\][ \t]*/giu, " ")
      .trim();
    return stripLeadingOrbisMentions(base, extraHandles).slice(0, MAX_TEXT);
  }
  function userQueryText(node) {
    if (!node) return "";
    const body = (node.querySelector && (node.querySelector(".query-text") || node.querySelector('[data-test-id*="user-query"]'))) || node;
    const clone = body.cloneNode(true);
    for (const hidden of clone.querySelectorAll(
      '[hidden], .cdk-visually-hidden, [class*="visually-hidden"], .sr-only, button, [role="button"], mat-icon, .mat-icon, .google-symbols, .material-icons, svg'
    )) {
      hidden.remove();
    }
    const chipHandles = [];
    for (const chip of clone.querySelectorAll('[data-at-mention-chip], .query-mention-chip, [data-mention], .ql-mention')) {
      const chipTxt = (chip.textContent || "").replace(/\s+/g, " ").trim().replace(/^@+/, "");
      if (chipTxt) {
        if (/^orbis\b/i.test(chipTxt)) chipHandles.push(chipTxt);
        chip.textContent = "@" + chipTxt + " ";
      }
    }
    let extracted = extractDetachedBlockText(clone);
    if (!extracted && body.querySelector) {
      const sr = body.querySelector(".screen-reader-user-query-label, .cdk-visually-hidden");
      if (sr) extracted = (sr.textContent || "").trim();
    }
    return cleanUserTextString(extracted, chipHandles);
  }
  function notHiddenElement(node) {
    if (!node || !node.isConnected || (node.hasAttribute && node.hasAttribute("hidden"))) return false;
    if (typeof getComputedStyle === "function") {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") return false;
    } else if (node.style && (node.style.display === "none" || node.style.visibility === "hidden")) {
      return false;
    }
    return true;
  }
  function markdown(node) {
    if (!node) return "";
    try { inspectTurnInteractiveRequest(node, null, { expandDetails: false }); } catch (_) {}
    const mdSelector = 'message-content .markdown, .markdown.markdown-main-panel';
    const rawCandidates = [
      ...(node.matches && node.matches(mdSelector) ? [node] : []),
      ...(node.querySelectorAll ? Array.from(node.querySelectorAll(mdSelector)) : []),
    ];
    const candidates = rawCandidates.filter(el => visible(el) || (notHiddenElement(el) && Boolean((el.textContent || "").trim())));
    const hasDedicatedMarkdownRoot = candidates.length > 0;
    const isStandardModelResponseShell = Boolean(
      (node.matches && node.matches('model-response, section[data-test-id="model-response"], response-container')) ||
      (node.querySelector && node.querySelector('response-container, spark-thinking-steps, model-response-content'))
    );
    const messageContentEl = node.querySelector && node.querySelector("message-content");
    if (!hasDedicatedMarkdownRoot && isStandardModelResponseShell && !messageContentEl) {
      return "";
    }
    const topRoots = hasDedicatedMarkdownRoot
      ? candidates.filter(el => !candidates.some(other => other !== el && other.contains(el)))
      : [messageContentEl || node];
    const bt = String.fromCharCode(96), fence = bt + bt + bt;
    const skipSelector = [
      '[hidden]',
      '[aria-hidden="true"]',
      '.cdk-visually-hidden',
      '[class*="visually-hidden"]',
      '.sr-only',
      '[role="status"]',
      '.model-response-label-announcer',
      '.hotline-card-live-region',
      '.inline-upgrade-banner-live-region',
      '.cdk-live-announcer-element',
      'model-thoughts',
      'spark-thinking-steps',
      'spark-waiting-for-user-banner',
      'tool-confirmation',
      'action-confirmation',
      '[data-orbis-interaction-card="1"]',
      '[data-test-id*="thought"]',
      '.thoughts-container',
      'button',
      '[role="button"]',
      'mat-icon',
      'gem-icon',
      'svg',
      'message-actions',
      'sources-list',
      'sensitive-memories-banner',
      'permissions-reminder-banner',
      'election-info-disclaimer',
      'finance-info-disclaimer',
      '.response-container-header',
      '.response-container-footer',
      '.response-footer',
      '.follow-up-suggestions',
      '[class*="follow-up"]',
      '[class*="upsell"]',
      '[data-test-id*="sign-in"]',
      '[data-test-id*="upsell"]',
      '[data-test-id*="suggestion"]',
    ].join(", ");
    const badLangRe = /^(?:copy|copy\s*code|复制|复制代码|运行|run|plaintext|plain\s*text|code)?$/i;
    function cleanSerializedMarkdown(raw) {
      return String(raw || "")
        .replace(/^(?:Gemini\s+(?:replied|said)|Gemini\s*(?:已回复|说))\s*/iu, "")
        .replace(/\n*(?:Gemini\s+(?:replied|said)|Gemini\s*(?:已回复|说))\s*$/iu, "")
        .replace(/\n*(?:登录(?:后使用)?\s*Google\s*账号[^\n]*保存聊天记录[\s\S]*|Sign in to save your chats[\s\S]*)$/iu, "")
        .replace(/\n*下一步可以深入或扩展这些方向[：:]\s*$/u, "")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
        .slice(0, MAX_TEXT);
    }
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
          walk(cell, false).replace(/\s*\n+\s*/g, " ").replace(/\|/g, "\\|").trim()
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
    function isHiddenNonRoot(el) {
      if (el.hasAttribute && el.hasAttribute("hidden")) return true;
      if (el.style && (el.style.display === "none" || el.style.visibility === "hidden")) return true;
      if (typeof getComputedStyle === "function") {
        const st = getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden") return true;
      }
      return false;
    }
    function walk(el, isRoot = false) {
      if (el.nodeType === Node.TEXT_NODE) return el.nodeValue || "";
      if (el.nodeType !== Node.ELEMENT_NODE) return "";
      if (!isRoot && ((el.matches && el.matches(skipSelector)) || isHiddenNonRoot(el))) return "";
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
        const tex = (el.querySelector('annotation[encoding="application/x-tex"]')?.textContent || el.querySelector(".katex-mathml")?.textContent || "").trim();
        if (tex) return el.classList.contains("katex-display") ? "\n$$\n" + tex + "\n$$\n" : "$" + tex + "$";
      }
      if (tag === "code-block" || el.classList.contains("code-block")) {
        const code = el.querySelector("pre code, code, pre");
        if (!code) return "";
        const lang = extractLang(el, code);
        const codeClone = code.cloneNode(true);
        if (codeClone.querySelectorAll) {
          for (const junk of codeClone.querySelectorAll(skipSelector)) junk.remove();
        }
        return "\n" + fence + lang + "\n" + (codeClone.textContent || "").replace(/\n+$/, "") + "\n" + fence + "\n";
      }
      if (tag === "table") return serializeTable(el);
      const children = Array.from(el.childNodes).map(ch => walk(ch, false)).join("");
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
    let serialized = cleanSerializedMarkdown(topRoots.map(rootEl => walk(rootEl, true)).filter(part => part && part.trim()).join("\n\n"));
    if (!serialized && hasDedicatedMarkdownRoot) {
      const fallbackParts = [];
      for (const rootEl of topRoots) {
        if (!rootEl || !rootEl.cloneNode) continue;
        const clone = rootEl.cloneNode(true);
        if (clone.querySelectorAll) {
          for (const junk of clone.querySelectorAll(skipSelector)) junk.remove();
          for (const sub of Array.from(clone.querySelectorAll("*"))) {
            if ((sub.hasAttribute && sub.hasAttribute("hidden")) || (sub.style && (sub.style.display === "none" || sub.style.visibility === "hidden"))) {
              sub.remove();
            }
          }
        }
        const raw = extractDetachedBlockText(clone);
        if (raw) fallbackParts.push(raw);
      }
      serialized = cleanSerializedMarkdown(fallbackParts.join("\n\n"));
    }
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
        if (parent.closest('button, [role="button"], [aria-hidden="true"], [hidden], .sr-only, [role="status"], .cdk-visually-hidden, .model-response-label-announcer')) continue;
        if (/^(?:Gemini\s+(?:replied|said)|Gemini\s*(?:已回复|说))$/iu.test(val)) continue;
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
      let role = detectExplicitTurnRole(turnNode) || "assistant";
      if (!detectExplicitTurnRole(turnNode) && textBounds) {
        const replyIsLeftOfText = replyRect.left < textBounds.left - 6;
        const rightAlignedInPane = isRightAlignedTurnBox(turnNode, textBounds, turnNode.parentElement || root, paneRect);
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

    function detectExplicitTurnRole(el) {
      if (!el || !el.matches) return null;
      const userSel = 'user-query, [data-turn-role="user"], [data-message-author-role="user"], [class*="user-query" i], [class*="user-turn" i], [class*="query-bubble" i]';
      const assistantSel = 'model-response, [data-turn-role="model"], [data-turn-role="assistant"], [data-message-author-role="model"], [data-message-author-role="assistant"], [class*="model-response" i], [class*="assistant-turn" i]';
      if (el.matches(userSel) || (el.querySelector && el.querySelector(userSel))) return "user";
      if (el.matches(assistantSel) || (el.querySelector && el.querySelector(assistantSel))) return "assistant";
      if (el.querySelector && el.querySelector("message-content, model-thoughts, spark-thinking-steps")) return "assistant";
      const st = getComputedStyle(el);
      if (st.alignSelf === "flex-end" || st.justifySelf === "end" || st.justifySelf === "flex-end") return "user";
      return null;
    }

    function isRightAlignedTurnBox(el, textBounds, containerEl, fallbackPaneRect) {
      const containerRect = containerEl ? containerEl.getBoundingClientRect() : fallbackPaneRect;
      const cStyle = containerEl ? getComputedStyle(containerEl) : null;
      const padL = cStyle ? (parseFloat(cStyle.paddingLeft) || 0) : 0;
      const padR = cStyle ? (parseFloat(cStyle.paddingRight) || 0) : 0;
      const innerLeft = containerRect.left + padL;
      const innerRight = containerRect.right - padR;
      const innerWidth = innerRight - innerLeft;
      if (innerWidth <= 180) return false;
      const elRect = el.getBoundingClientRect();
      const boxLeft = (elRect.width > 0 && elRect.width < innerWidth - 16) ? elRect.left : (textBounds ? textBounds.left : elRect.left);
      const boxRight = (elRect.width > 0 && elRect.width < innerWidth - 16) ? elRect.right : (textBounds ? textBounds.right : elRect.right);
      const leftGap = Math.max(0, boxLeft - innerLeft);
      const rightGap = Math.max(0, innerRight - boxRight);
      if (leftGap > rightGap + 24 && rightGap <= Math.max(88, innerWidth * 0.14)) return true;
      if (textBounds && fallbackPaneRect.width > 300) {
        const textLeftGap = Math.max(0, textBounds.left - innerLeft);
        const textRightGap = Math.max(0, innerRight - textBounds.right);
        if (textLeftGap > textRightGap + 32 && textRightGap <= Math.max(96, innerWidth * 0.15)) return true;
      }
      return false;
    }

    if (messageListParent && messageListParent.children) {
      for (const child of Array.from(messageListParent.children)) {
        if (seenRows.has(child) || !visible(child)) continue;
        if (composer && child.contains(composer)) continue;
        if (child.id === "orbis-gemini-web-bar-host" || child.id === "onboarding-card") continue;
        if (child.querySelector && child.querySelector(replySelector)) continue;
        const bounds = findPrimaryTextBounds(child);
        if (!bounds && mediaUrls(child).length === 0) continue;
        const rawText = markdown(child);
        if (!rawText && mediaUrls(child).length === 0) continue;
        const explicitRole = detectExplicitTurnRole(child);
        const isRightUser = explicitRole
          ? explicitRole === "user"
          : isRightAlignedTurnBox(child, bounds, messageListParent, paneRect);
        turns.push({ role: isRightUser ? "user" : "assistant", node: child, streaming: !isRightUser });
      }
    }

    turns.sort((a, b) => (a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
    return turns;
  }

  function standardResponses() {
    const raw = all(SELECTORS.responseContainers).filter(node => visible(node) && (text(node) || mediaUrls(node).length > 0));
    const topLevel = raw.filter(node => !raw.some(other => other !== node && other.contains && other.contains(node)));
    topLevel.sort((a, b) => isFollowingInDom(a, b) ? -1 : 1);
    return topLevel;
  }
  function responses() {
    if (isAgentRoute()) {
      const turns = extractAgentTurns();
      if (turns.length > 0) return turns.filter(t => t.role === "assistant").map(t => t.node);
    }
    const std = standardResponses();
    if (std.length > 0) return std;
    const fallbackTurns = extractAgentTurns();
    if (fallbackTurns.length > 0) return fallbackTurns.filter(t => t.role === "assistant").map(t => t.node);
    return std;
  }
  function snapshotConversation() {
    const stdUserNodes = Array.from(document.querySelectorAll("user-query")).filter(visible);
    const stdAssistantNodes = isAgentRoute() ? [] : standardResponses();
    if (isAgentRoute() || (stdUserNodes.length === 0 && stdAssistantNodes.length === 0)) {
      const turns = extractAgentTurns();
      if (isAgentRoute() || turns.length > 0) {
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
    }
    const lastAssistant = stdAssistantNodes.at(-1) || null;
    return {
      isAgent: false,
      turns: [],
      userNodes: stdUserNodes,
      userCount: stdUserNodes.length,
      assistantNodes: stdAssistantNodes,
      lastAssistant,
      lastAssistantText: lastAssistant ? markdown(lastAssistant) : "",
    };
  }
  function extractSingleThoughtContainer(container) {
    if (!container) return "";
    const isSparkSteps = (container.matches && container.matches("spark-thinking-steps")) ||
      Boolean(container.querySelector && container.querySelector(".spark-thinking-container, .thinking-header, .step-row .step-text"));
    if (isSparkSteps && container.querySelectorAll) {
      const lines = [];
      const seen = new Set();
      const pushLine = raw => {
        const cleaned = String(raw || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
        if (!cleaned || /^(?:Complete|Completed|Done|已完成|完成)$/iu.test(cleaned)) return;
        const key = cleaned.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        lines.push(cleaned);
      };
      const header = container.querySelector(".thinking-header");
      if (header) {
        const headerLabel = header.getAttribute("aria-label") || (header.querySelector(".gds-body-l")?.textContent || "");
        pushLine(headerLabel);
      }
      for (const stepEl of container.querySelectorAll(".step-row .step-text")) {
        const clone = stepEl.cloneNode(true);
        if (clone.querySelectorAll) {
          for (const icon of clone.querySelectorAll("mat-icon, gem-icon, .google-symbols, .material-icons, svg")) icon.remove();
        }
        pushLine(clone.textContent || "");
      }
      if (lines.length > 0) return lines.join("\n");
    }
    const visibleText = text(container);
    if (visibleText) return visibleText;
    if (container.cloneNode) {
      const clone = container.cloneNode(true);
      if (clone.querySelectorAll) {
        for (const junk of clone.querySelectorAll('[hidden], .cdk-visually-hidden, [class*="visually-hidden"], .sr-only, [role="status"], mat-icon, gem-icon, .google-symbols, .material-icons, svg, button, [role="button"]')) {
          junk.remove();
        }
      }
      return (clone.textContent || "").replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    }
    return "";
  }
  function thoughts(scopeNode) {
    const root = scopeNode && scopeNode.querySelectorAll ? scopeNode : document;
    const raw = all(SELECTORS.thoughtContainers, root).filter(el => visible(el) || notHiddenElement(el));
    const topLevel = raw.filter(node => !raw.some(other => other !== node && other.contains(node)));
    return topLevel.map(extractSingleThoughtContainer).filter(Boolean).join("\n").slice(0, MAX_TEXT);
  }
  function isGenerating() {
    if (first(SELECTORS.stopButton)) return true;
    if (Array.from(document.querySelectorAll('[aria-busy="true"], [data-loading="true"]')).some(visible)) return true;
    const root = document.querySelector(".route-island-host") || document.querySelector("main");
    if (root && Array.from(root.querySelectorAll('[role="progressbar"], .unknown-loading-hint, mat-progress-spinner, mat-spinner, .mat-mdc-progress-spinner, [aria-label*="Stop" i], [aria-label*="Cancel" i], [aria-label*="Pause" i], [aria-label*="停止"], [aria-label*="暂停"]')).some(el => visible(el) && !el.closest(ORBIS_OWNED_SELECTOR) && !isSidebarOrChatHistoryNode(el))) {
      return true;
    }
    return false;
  }
  function isStoppedResponse(turnNode) {
    if (!turnNode) return false;
    const raw = text(turnNode);
    return /(?:You stopped this response|你已停止此回答|已停止生成)/iu.test(raw);
  }
  function hashInteractionKey(raw) {
    const str = String(raw || "");
    let h1 = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h1 ^= str.charCodeAt(i);
      h1 = Math.imul(h1, 0x01000193);
    }
    return "gw-" + (h1 >>> 0).toString(16).padStart(8, "0") + "-" + str.length.toString(36);
  }
  function markResolvedInteractionFingerprint(fp, ttlMs = 3000) {
    if (!fp) return;
    const now = Date.now();
    for (const [k, until] of resolvedInteractionUntilByFp.entries()) {
      if (until <= now) resolvedInteractionUntilByFp.delete(k);
    }
    resolvedInteractionUntilByFp.set(fp, now + ttlMs);
  }
  function isRecentlyResolvedFingerprint(fp) {
    if (!fp) return false;
    const until = resolvedInteractionUntilByFp.get(fp);
    if (!until) return false;
    if (until <= Date.now()) {
      resolvedInteractionUntilByFp.delete(fp);
      return false;
    }
    return true;
  }
  function cleanButtonShortLabel(btn) {
    if (!btn) return "";
    let raw = "";
    if (typeof btn.cloneNode === "function") {
      const clone = btn.cloneNode(true);
      if (clone.querySelectorAll) {
        for (const ic of clone.querySelectorAll('mat-icon, gem-icon, .mat-icon, .google-symbols, .material-icons, [aria-hidden="true"], .cdk-visually-hidden, .sr-only, svg')) {
          ic.remove();
        }
      }
      raw = (clone.innerText || clone.textContent || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
    }
    if (!raw) {
      raw = (text(btn) || (btn.getAttribute && btn.getAttribute("aria-label")) || "").replace(/\s+/g, " ").trim();
    }
    return raw;
  }
  function isExcludedTurnControl(el, composerBox) {
    if (!el || !el.isConnected) return true;
    if (el.closest && el.closest(ORBIS_OWNED_SELECTOR)) return true;
    if (isSidebarOrChatHistoryNode(el)) return true;
    if (composerBox && composerBox !== document.body && (composerBox === el || (composerBox.contains && composerBox.contains(el)))) return true;
    if (el.closest && el.closest([
      'user-query',
      '[data-message-author-role="user"]',
      'model-thoughts',
      '.thinking-header',
      'message-actions',
      '.response-footer',
      '.response-container-footer',
      'sources-list',
      'code-block',
      '.code-block',
      '.code-block-decoration',
      'immersive-editor',
      'immersive-panel',
      'immersive-entry-chip',
      'canvas-panel',
      '[class*="immersive"]',
      '[data-test-id*="immersive"]',
      '[data-test-id*="canvas"]',
      '.follow-up-suggestions',
      '[class*="follow-up"]',
      '[class*="upsell"]',
      '[data-test-id*="suggestion"]',
      '[data-test-id*="upsell"]',
      '[data-test-id*="sign-in"]',
    ].join(", "))) {
      return true;
    }
    const aria = (el.getAttribute && el.getAttribute("aria-label")) || "";
    const lbl = cleanButtonShortLabel(el);
    if ((aria && FEEDBACK_BUTTON_RE.test(aria)) || (lbl && FEEDBACK_BUTTON_RE.test(lbl))) return true;
    return false;
  }
  const PROTECTED_TURN_CONTENT_SELECTOR = 'model-response, section[data-test-id="model-response"], response-container, message-content, .markdown, .markdown-main-panel, user-query, rich-textarea';
  function isSafeCardBoundary(el) {
    if (!el || el === document.body || el === document.documentElement) return true;
    const tag = String(el.tagName || "").toLowerCase();
    if (tag === "main" || tag === "mat-sidenav-content" || tag === "model-response" || tag === "response-container" || tag === "message-content") {
      return true;
    }
    if (el.matches && el.matches('section[data-test-id="model-response"], .markdown, .markdown-main-panel, .conversation-container, [data-turn-id], .route-island-host')) {
      return true;
    }
    if (el.querySelector && el.querySelector(PROTECTED_TURN_CONTENT_SELECTOR)) {
      return true;
    }
    return false;
  }
  function stampInteractionCardElement(cardEl, scopeBoundary) {
    if (!cardEl || cardEl === scopeBoundary || isSafeCardBoundary(cardEl)) return;
    if (cardEl.querySelector && cardEl.querySelector(PROTECTED_TURN_CONTENT_SELECTOR)) return;
    try { cardEl.setAttribute("data-orbis-interaction-card", "1"); } catch (_) {}
  }
  function resolveTurnInspectionRoots(turnNode, lastUserNode) {
    const roots = [];
    const pushRoot = candidate => {
      if (!candidate || !candidate.querySelectorAll || roots.includes(candidate)) return;
      if (candidate.closest && candidate.closest(ORBIS_OWNED_SELECTOR)) return;
      roots.push(candidate);
    };
    if (turnNode) {
      pushRoot(turnNode);
      const turnShell = turnNode.closest && turnNode.closest('model-response, section[data-test-id="model-response"], response-container, .conversation-container, [data-turn-id]');
      if (turnShell && turnShell !== turnNode) {
        const userQueriesInside = turnShell.querySelectorAll ? Array.from(turnShell.querySelectorAll("user-query")).filter(visible) : [];
        if (userQueriesInside.length <= 1 && (!userQueriesInside[0] || !lastUserNode || userQueriesInside[0] === lastUserNode)) {
          pushRoot(turnShell);
        }
      }
    }
    if (lastUserNode) {
      const convWrapper = lastUserNode.closest && lastUserNode.closest('.conversation-container, [class*="conversation-container"], [data-turn-id]');
      if (convWrapper) {
        const uqs = convWrapper.querySelectorAll ? Array.from(convWrapper.querySelectorAll("user-query")).filter(visible) : [];
        if (uqs.length <= 1) pushRoot(convWrapper);
      }
      let row = convWrapper || lastUserNode;
      if (row.parentElement && row.parentElement !== document.body) {
        let sib = row.nextElementSibling;
        let steps = 0;
        while (sib && steps < 4) {
          if (sib.querySelector && (sib.querySelector("user-query") || sib.querySelector("rich-textarea"))) break;
          if (!sib.closest || !sib.closest(ORBIS_OWNED_SELECTOR)) pushRoot(sib);
          sib = sib.nextElementSibling;
          steps++;
        }
      }
    }
    return roots;
  }
  function isControlChecked(el) {
    if (!el) return false;
    if (typeof el.checked === "boolean" && (el.tagName === "INPUT")) return el.checked;
    if (el.getAttribute) {
      const ariaChecked = el.getAttribute("aria-checked");
      if (ariaChecked === "true") return true;
      if (ariaChecked === "false") return false;
      const ariaSelected = el.getAttribute("aria-selected");
      if (ariaSelected === "true") return true;
    }
    const innerInput = el.querySelector && el.querySelector('input[type="radio"], input[type="checkbox"]');
    if (innerInput && typeof innerInput.checked === "boolean") return innerInput.checked;
    const cls = String(el.className || "");
    return /\b(?:mat-mdc-radio-checked|mat-radio-checked|mat-mdc-checkbox-checked|mat-checkbox-checked|mdc-checkbox--selected|mdc-list-item--selected|selected|checked|is-checked)\b/i.test(cls);
  }
  function extractCardTextLines(cardEl, excludeButtons = [], options = {}) {
    if (!cardEl || typeof cardEl.cloneNode !== "function") return [];
    const excludedLabels = new Set(excludeButtons.map(cleanButtonShortLabel).filter(Boolean));
    const clone = cardEl.cloneNode(true);
    if (clone.querySelectorAll) {
      const junkSelector = options && options.headerOnly
        ? 'button, [role="button"], pre, code, details, [class*="detail"], [class*="param"], [class*="arg"], mat-icon, gem-icon, .mat-icon, .google-symbols, .material-icons, [aria-hidden="true"], .cdk-visually-hidden, .sr-only, [hidden], svg'
        : 'button, [role="button"], mat-icon, gem-icon, .mat-icon, .google-symbols, .material-icons, [aria-hidden="true"], .cdk-visually-hidden, .sr-only, [hidden], svg';
      for (const junk of clone.querySelectorAll(junkSelector)) {
        junk.remove();
      }
    }
    const raw = extractDetachedBlockText(clone);
    if (!raw) return [];
    return raw
      .split(/\r?\n/)
      .map(line => line.replace(/\s+/g, " ").trim())
      .filter(line => line && !excludedLabels.has(line) && !DETAILS_TOGGLE_PATTERN.test(line));
  }
  function parseMcpToolCardMetadata(headerLines) {
    const joined = headerLines.slice(0, 6).join("\n");
    const zhUse = /(?:使用|调用|运行)\s*[“"「『']([^”"」』'\n]{1,120})[”"」』']\s*(?:来执行操作|执行操作|工具)/u.exec(joined);
    const enUse = /(?:Let\s+Gemini\s+use|Allow\s+Gemini\s+to\s+use|Run\s+tool)\s+[“"']([^”"'\n]{1,120})[”"']/iu.exec(joined);
    const toolLineMatch = /(?:^|\n)(?:Tool|工具)\s*[：:]\s*([^\n]{1,120})/iu.exec(joined);
    const knownMcps = [
      ...Array.from(discoveredMcps),
      ...((barState && barState.context && Array.isArray(barState.context.availableMcps)) ? barState.context.availableMcps : []),
    ];
    const hasKnownMcpHeader = headerLines.slice(0, 4).some(line => {
      const stripped = line.replace(/^#{1,6}\s+/, "").trim();
      const norm = normalizeMcpName(stripped);
      if (!norm) return false;
      if (/^orbis\b/i.test(stripped) || /\bmcp\b/i.test(stripped)) return true;
      return knownMcps.some(m => normalizeMcpName(m) === norm);
    });
    const toolName = (zhUse && zhUse[1] ? zhUse[1].trim() : "")
      || (enUse && enUse[1] ? enUse[1].trim() : "")
      || (hasKnownMcpHeader && toolLineMatch && toolLineMatch[1] ? toolLineMatch[1].trim() : "");
    const isMcpCard = Boolean(
      toolName ||
      hasKnownMcpHeader ||
      MCP_CONFIRMATION_CARD_TEXT_RE.test(joined) ||
      STANDALONE_MCP_CONFIRMATION_CARD_RE.test(joined) ||
      /(?:使用.+来执行操作|Let\s+Gemini\s+use|Allow\s+Gemini\s+to\s+use|Allow\s+in\s+this\s+chat|在此对话中允许|在此聊天中允许|MCP\s*工具)/iu.test(joined)
    );
    return { isMcpCard, toolName };
  }
  function findQuestionSubmitButton(scopeEl, composerBox) {
    if (!scopeEl || !scopeEl.querySelectorAll) return null;
    const btns = Array.from(scopeEl.querySelectorAll('button, [role="button"]')).filter(btn =>
      visible(btn) && !isExcludedTurnControl(btn, composerBox)
    );
    return btns.find(btn => QUESTION_SUBMIT_PATTERN.test(cleanButtonShortLabel(btn))) || null;
  }
  function findQuestionSkipButton(scopeEl, composerBox, excludeBtn) {
    if (!scopeEl || !scopeEl.querySelectorAll) return null;
    const btns = Array.from(scopeEl.querySelectorAll('button, [role="button"]')).filter(btn =>
      btn !== excludeBtn && visible(btn) && !btn.disabled && btn.getAttribute("aria-disabled") !== "true" && !isExcludedTurnControl(btn, composerBox)
    );
    return btns.find(btn => QUESTION_SKIP_PATTERN.test(cleanButtonShortLabel(btn)) || REJECT_PATTERN.test(cleanButtonShortLabel(btn))) || null;
  }
  function inspectQuestionnaireInRoot(root, lastUserNode, composerBox) {
    if (!root || !root.querySelectorAll) return null;
    const rawOptionNodes = Array.from(root.querySelectorAll([
      'mat-radio-button',
      'mat-checkbox',
      'mat-list-option[role="option"]',
      '[role="radio"]',
      '[role="checkbox"]',
      'input[type="radio"]',
      'input[type="checkbox"]',
    ].join(", "))).filter(el => {
      if (isExcludedTurnControl(el, composerBox)) return false;
      if (lastUserNode && !isFollowingInDom(lastUserNode, el)) return false;
      if (el.tagName === "INPUT") {
        const wrapper = el.closest('mat-radio-button, mat-checkbox, [role="radio"], [role="checkbox"], label');
        return wrapper ? visible(wrapper) : visible(el);
      }
      return visible(el);
    });

    const normalizedControls = [];
    const seenControlEls = new Set();
    for (const rawEl of rawOptionNodes) {
      const target = (rawEl.closest && rawEl.closest('mat-radio-button, mat-checkbox, mat-list-option[role="option"], [role="radio"], [role="checkbox"]'))
        || (rawEl.tagName === "INPUT" && rawEl.closest ? (rawEl.closest("label") || rawEl) : rawEl);
      if (!target || seenControlEls.has(target)) continue;
      if (target.disabled || (target.getAttribute && target.getAttribute("aria-disabled") === "true")) continue;
      seenControlEls.add(target);
      const isMulti = Boolean(
        (target.matches && target.matches('mat-checkbox, [role="checkbox"], input[type="checkbox"]')) ||
        (target.querySelector && target.querySelector('input[type="checkbox"]')) ||
        (target.closest && target.closest('mat-selection-list[multiple], [aria-multiselectable="true"]'))
      );
      normalizedControls.push({ el: target, isMulti });
    }

    if (normalizedControls.length === 0) {
      const questionContainers = Array.from(root.querySelectorAll([
        'ask-question',
        'question-card',
        '[data-test-id*="question"]',
        '[class*="question-card"]',
        '[class*="ask-question"]',
      ].join(", "))).filter(box =>
        visible(box) &&
        !isExcludedTurnControl(box, composerBox) &&
        (!lastUserNode || isFollowingInDom(lastUserNode, box))
      );
      for (const qBox of questionContainers) {
        const allBtns = Array.from(qBox.querySelectorAll('button, [role="button"]')).filter(btn =>
          visible(btn) &&
          !btn.disabled &&
          btn.getAttribute("aria-disabled") !== "true" &&
          !isExcludedTurnControl(btn, composerBox) &&
          !DETAILS_TOGGLE_PATTERN.test(cleanButtonShortLabel(btn))
        );
        const submitBtn = allBtns.find(b => QUESTION_SUBMIT_PATTERN.test(cleanButtonShortLabel(b))) || null;
        const skipBtn = allBtns.find(b => b !== submitBtn && (QUESTION_SKIP_PATTERN.test(cleanButtonShortLabel(b)) || REJECT_PATTERN.test(cleanButtonShortLabel(b)))) || null;
        const optBtns = allBtns.filter(b => b !== submitBtn && b !== skipBtn);
        const textInputs = Array.from(qBox.querySelectorAll('textarea:not([disabled]):not([readonly]), input[type="text"]:not([disabled]):not([readonly]), input:not([type]):not([disabled]):not([readonly])'))
          .filter(inp => visible(inp) && !isExcludedTurnControl(inp, composerBox));
        if (optBtns.length >= 2 && optBtns.length <= 8) {
          const options = [];
          const optMap = new Map();
          let otherBtn = null;
          for (let i = 0; i < optBtns.length; i++) {
            const btn = optBtns[i];
            const lbl = cleanButtonShortLabel(btn);
            if (!lbl || lbl.length > 300) continue;
            if (OTHER_OPTION_LABEL_PATTERN.test(lbl) && (textInputs.length > 0 || i === optBtns.length - 1)) {
              otherBtn = btn;
              continue;
            }
            const val = "opt_" + (options.length + 1);
            options.push({ value: val, label: lbl });
            optMap.set(val, btn);
          }
          const allowOther = Boolean(textInputs.length > 0 || otherBtn);
          if (options.length >= 2 || (options.length >= 1 && allowOther)) {
            const lines = extractCardTextLines(qBox, allBtns);
            const qPrompt = lines[0] || "请选择一个选项";
            const qId = "q_1";
            const questionTargets = new Map([[qId, {
              root: qBox,
              multiSelect: false,
              isButtonOptions: true,
              options: optMap,
              otherOptionEl: otherBtn,
              otherInputEl: textInputs[0] || null,
            }]]);
            const questions = [{
              id: qId,
              question: qPrompt,
              options,
              ...(allowOther ? { allowOther: true } : {}),
            }];
            const fp = hashInteractionKey("questionnaire:" + JSON.stringify(questions));
            stampInteractionCardElement(qBox, root);
            return {
              cardRoot: qBox,
              submitButton: submitBtn,
              rejectButton: skipBtn,
              rejectLabel: skipBtn ? cleanButtonShortLabel(skipBtn) : "",
              questionTargets,
              interaction: {
                fingerprint: fp,
                subkind: "questionnaire",
                kind: "questionnaire",
                title: qPrompt.slice(0, 140),
                questions,
              },
            };
          }
        }
      }
      return null;
    }

    const groupMap = new Map();
    const groupOrder = [];
    for (const item of normalizedControls) {
      const explicitGroup = item.el.closest && item.el.closest([
        '[role="radiogroup"]',
        'mat-radio-group',
        'mat-selection-list',
        'fieldset',
        '[data-question-id]',
        '[class*="question-group"]',
        '[class*="question-item"]',
        '[class*="question-block"]',
      ].join(", "));
      let groupEl = explicitGroup;
      if (!groupEl) {
        let cur = item.el.parentElement;
        for (let d = 0; cur && d < 4 && !isSafeCardBoundary(cur); d++, cur = cur.parentElement) {
          const countInCur = normalizedControls.filter(c => cur.contains(c.el)).length;
          if (countInCur >= 2) {
            groupEl = cur;
            break;
          }
        }
        if (!groupEl) groupEl = item.el.parentElement || root;
      }
      if (!groupMap.has(groupEl)) {
        groupMap.set(groupEl, []);
        groupOrder.push(groupEl);
      }
      groupMap.get(groupEl).push(item);
    }

    let cardRoot = groupOrder[0];
    for (let i = 1; i < groupOrder.length; i++) {
      cardRoot = lowestCommonAncestorWithin(cardRoot, groupOrder[i], root) || root;
    }
    let climb = cardRoot;
    for (let d = 0; climb && climb.parentElement && d < 5 && !isSafeCardBoundary(climb.parentElement); d++) {
      const parent = climb.parentElement;
      if (parent.querySelector && parent.querySelector(PROTECTED_TURN_CONTENT_SELECTOR)) break;
      const hasSubmitInParent = Boolean(findQuestionSubmitButton(parent, composerBox));
      climb = parent;
      if (hasSubmitInParent) {
        cardRoot = parent;
        break;
      }
    }

    const questions = [];
    const questionTargets = new Map();
    for (let qIdx = 0; qIdx < groupOrder.length && questions.length < 16; qIdx++) {
      const groupEl = groupOrder[qIdx];
      const items = groupMap.get(groupEl) || [];
      if (!items.length) continue;
      const multiSelect = items.some(it => it.isMulti);
      const options = [];
      const optMap = new Map();
      let otherOptionEl = null;
      let otherInputEl = null;

      const groupInputs = Array.from((groupEl.querySelectorAll ? groupEl : cardRoot).querySelectorAll(
        'textarea:not([disabled]):not([readonly]), input[type="text"]:not([disabled]):not([readonly]), input:not([type]):not([disabled]):not([readonly])'
      )).filter(inp => visible(inp) && !isExcludedTurnControl(inp, composerBox));
      if (groupInputs.length > 0) {
        otherInputEl = groupInputs[0];
      }

      for (let oIdx = 0; oIdx < items.length && options.length < 32; oIdx++) {
        const ctrl = items[oIdx].el;
        const embeddedInput = (ctrl.querySelector && ctrl.querySelector('textarea, input[type="text"], input:not([type]):not([type="radio"]):not([type="checkbox"])'))
          || (ctrl.parentElement && ctrl.parentElement !== groupEl && ctrl.parentElement.querySelector
            ? ctrl.parentElement.querySelector('textarea, input[type="text"], input:not([type]):not([type="radio"]):not([type="checkbox"])')
            : null);
        const clone = ctrl.cloneNode(true);
        if (clone.querySelectorAll) {
          for (const junk of clone.querySelectorAll('input, textarea, mat-icon, gem-icon, .mat-icon, .google-symbols, .material-icons, [aria-hidden="true"], .cdk-visually-hidden, .sr-only, svg')) {
            junk.remove();
          }
        }
        const optLines = extractDetachedBlockText(clone).split(/\r?\n/).map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean);
        const label = optLines[0] || ((ctrl.getAttribute && ctrl.getAttribute("aria-label")) || "").trim();
        const desc = optLines.length > 1 ? optLines.slice(1).join(" ").slice(0, 500) : "";
        if (embeddedInput || (label && OTHER_OPTION_LABEL_PATTERN.test(label))) {
          otherOptionEl = ctrl;
          if (embeddedInput) otherInputEl = embeddedInput;
          continue;
        }
        if (!label) continue;
        const val = "opt_" + (options.length + 1);
        options.push({
          value: val,
          label: label.slice(0, 500),
          ...(desc ? { description: desc } : {}),
        });
        optMap.set(val, ctrl);
      }

      if (!otherInputEl && groupOrder.length === 1 && cardRoot && cardRoot.querySelectorAll) {
        const cardInputs = Array.from(cardRoot.querySelectorAll(
          'textarea:not([disabled]):not([readonly]), input[type="text"]:not([disabled]):not([readonly]), input:not([type]):not([disabled]):not([readonly])'
        )).filter(inp => visible(inp) && !isExcludedTurnControl(inp, composerBox));
        if (cardInputs.length > 0) otherInputEl = cardInputs[0];
      }
      const allowOther = Boolean(otherOptionEl || otherInputEl);
      if (options.length === 0 && !allowOther) continue;

      let questionPrompt = "";
      const promptScope = (groupEl !== root && groupEl.parentElement && groupOrder.length > 1) ? groupEl : (cardRoot || groupEl);
      const firstCtrl = items[0].el;
      if (promptScope && promptScope.querySelectorAll) {
        const headingEls = Array.from(promptScope.querySelectorAll('legend, h1, h2, h3, h4, h5, p, [class*="question-title"], [class*="question-text"], [class*="prompt"], .gds-title-m, .gds-body-l, div, span'))
          .filter(el => {
            if (!visible(el) || el.contains(firstCtrl) || firstCtrl.contains(el)) return false;
            if (items.some(it => el.contains(it.el) || it.el.contains(el))) return false;
            if (el.closest('button, [role="button"], mat-radio-button, mat-checkbox, label')) return false;
            if (!isFollowingInDom(el, firstCtrl)) return false;
            return true;
          });
        for (let hIdx = headingEls.length - 1; hIdx >= 0; hIdx--) {
          const lines = extractCleanNodeLines(headingEls[hIdx]);
          const candidateLine = lines.find(l => l.length >= 2 && !DETAILS_TOGGLE_PATTERN.test(l) && !QUESTION_SUBMIT_PATTERN.test(l));
          if (candidateLine) {
            questionPrompt = candidateLine;
            break;
          }
        }
      }
      if (!questionPrompt && groupEl.getAttribute) {
        questionPrompt = (groupEl.getAttribute("aria-label") || "").trim();
      }
      if (!questionPrompt) {
        questionPrompt = groupOrder.length > 1 ? ("问题 " + (questions.length + 1)) : "请选择一个选项";
      }

      const qId = "q_" + (questions.length + 1);
      questions.push({
        id: qId,
        question: questionPrompt.slice(0, 2000),
        options,
        ...(multiSelect ? { multiSelect: true } : {}),
        ...(allowOther ? { allowOther: true } : {}),
      });
      questionTargets.set(qId, {
        root: groupEl,
        multiSelect,
        options: optMap,
        otherOptionEl,
        otherInputEl,
      });
    }

    if (questions.length === 0) return null;
    const submitBtn = findQuestionSubmitButton(cardRoot || root, composerBox);
    const skipBtn = findQuestionSkipButton(cardRoot || root, composerBox, submitBtn);
    const title = questions.length === 1
      ? questions[0].question.slice(0, 140)
      : ("需要确认 " + questions.length + " 个问题");
    const fp = hashInteractionKey("questionnaire:" + JSON.stringify(questions));
    stampInteractionCardElement(cardRoot, root);
    return {
      cardRoot: cardRoot || root,
      submitButton: submitBtn,
      rejectButton: skipBtn,
      rejectLabel: skipBtn ? cleanButtonShortLabel(skipBtn) : "",
      questionTargets,
      interaction: {
        fingerprint: fp,
        subkind: "questionnaire",
        kind: "questionnaire",
        title,
        questions,
      },
    };
  }
  function inspectStandaloneInputInRoot(root, lastUserNode, composerBox) {
    if (!root || !root.querySelectorAll) return null;
    const inputs = Array.from(root.querySelectorAll(
      'textarea:not([disabled]):not([readonly]), input[type="text"]:not([disabled]):not([readonly]), input:not([type]):not([disabled]):not([readonly])'
    )).filter(inp => {
      if (!visible(inp) || isExcludedTurnControl(inp, composerBox)) return false;
      if (lastUserNode && !isFollowingInDom(lastUserNode, inp)) return false;
      return true;
    });
    for (const inp of inputs) {
      let card = inp.parentElement;
      for (let d = 0; card && d < 5 && !isSafeCardBoundary(card); d++, card = card.parentElement) {
        if (card.querySelector && card.querySelector("user-query, rich-textarea")) break;
        const submitBtn = findQuestionSubmitButton(card, composerBox);
        if (!submitBtn) continue;
        const cancelBtn = findQuestionSkipButton(card, composerBox, submitBtn);
        const lines = extractCardTextLines(card, [submitBtn, cancelBtn].filter(Boolean));
        const placeholder = ((inp.getAttribute && (inp.getAttribute("placeholder") || inp.getAttribute("aria-label"))) || "").trim();
        const title = lines[0] || placeholder || "请输入补充信息";
        const description = lines.length > 1 ? lines.slice(1).join("\n").slice(0, 1500) : "";
        const fp = hashInteractionKey("input:" + title + ":" + placeholder);
        stampInteractionCardElement(card, root);
        return {
          cardRoot: card,
          inputElement: inp,
          submitButton: submitBtn,
          rejectButton: cancelBtn,
          rejectLabel: cancelBtn ? cleanButtonShortLabel(cancelBtn) : "",
          interaction: {
            fingerprint: fp,
            subkind: "input",
            kind: "input",
            title: title.slice(0, 160),
            ...(description ? { description } : {}),
            ...(placeholder ? { placeholder: placeholder.slice(0, 200) } : {}),
          },
        };
      }
    }
    return null;
  }
  function inspectConfirmationInRoot(root, lastUserNode, composerBox, options = {}) {
    if (!root || !root.querySelectorAll) return null;
    const expandDetails = options.expandDetails !== false;
    const buttons = Array.from(root.querySelectorAll('button, [role="button"]')).filter(btn => {
      if (!visible(btn) || btn.disabled || btn.getAttribute("aria-disabled") === "true") return false;
      if (isExcludedTurnControl(btn, composerBox)) return false;
      if (lastUserNode && !isFollowingInDom(lastUserNode, btn)) return false;
      return true;
    });
    if (buttons.length < 2) return null;

    let bestCandidate = null;
    for (const btn of buttons) {
      const btnText = cleanButtonShortLabel(btn);
      if (!btnText || btnText.length > 56 || DETAILS_TOGGLE_PATTERN.test(btnText)) continue;
      let mcpPrio = -1;
      for (let i = 0; i < ALLOW_PATTERNS.length; i++) {
        if (ALLOW_PATTERNS[i].test(btnText)) { mcpPrio = i; break; }
      }
      let actionPrio = -1;
      if (mcpPrio < 0) {
        for (let i = 0; i < ACTION_CONFIRM_PATTERNS.length; i++) {
          if (ACTION_CONFIRM_PATTERNS[i].test(btnText)) { actionPrio = i; break; }
        }
      }
      if (mcpPrio < 0 && actionPrio < 0) continue;

      let card = btn.parentElement;
      let matchedCard = null;
      let rejectBtn = null;
      let rejectButtons = [];
      let secondaryButtons = [];
      let cardActionButtons = [];
      for (let depth = 0; card && depth < 7; depth++) {
        if (isSafeCardBoundary(card)) break;
        const hasQuestionInputs = card.querySelector && card.querySelector('mat-radio-button, mat-checkbox, [role="radio"], [role="checkbox"], input[type="radio"], input[type="checkbox"]');
        if (hasQuestionInputs) break;
        const siblings = Array.from(card.querySelectorAll('button, [role="button"]')).filter(other =>
          visible(other) &&
          !other.disabled &&
          other.getAttribute("aria-disabled") !== "true" &&
          !isExcludedTurnControl(other, composerBox) &&
          !DETAILS_TOGGLE_PATTERN.test(cleanButtonShortLabel(other))
        );
        const foundRejects = siblings.filter(other => other !== btn && REJECT_PATTERN.test(cleanButtonShortLabel(other)));
        const foundSecondaries = actionPrio >= 0
          ? siblings.filter(other => other !== btn && !foundRejects.includes(other) && ACTION_SECONDARY_PATTERN.test(cleanButtonShortLabel(other)))
          : [];
        const allowSecondaryAsReject = actionPrio >= 0 && actionPrio < 2 && siblings.length === 2;
        const primaryReject = foundRejects[0] || (allowSecondaryAsReject ? foundSecondaries[0] : null) || null;
        if (primaryReject && siblings.length <= 5) {
          matchedCard = card;
          rejectBtn = primaryReject;
          rejectButtons = foundRejects;
          secondaryButtons = foundSecondaries;
          cardActionButtons = siblings;
          let up = card.parentElement;
          for (let extra = 0; up && extra < 3 && !isSafeCardBoundary(up); extra++, up = up.parentElement) {
            const upQuestionInputs = up.querySelector && up.querySelector('mat-radio-button, mat-checkbox, [role="radio"], [role="checkbox"], input[type="radio"], input[type="checkbox"]');
            if (upQuestionInputs) break;
            const upActionBtns = Array.from(up.querySelectorAll('button, [role="button"]')).filter(other =>
              visible(other) &&
              !other.disabled &&
              other.getAttribute("aria-disabled") !== "true" &&
              !isExcludedTurnControl(other, composerBox) &&
              !DETAILS_TOGGLE_PATTERN.test(cleanButtonShortLabel(other))
            );
            if (upActionBtns.length > cardActionButtons.length) break;
            matchedCard = up;
          }
          break;
        }
        card = card.parentElement;
      }

      if (!matchedCard || !rejectBtn) continue;
      if (mcpPrio < 0 && actionPrio === 2) {
        const inExplicitConfirmCard = Boolean(
          (matchedCard.matches && matchedCard.matches(EXPLICIT_CONFIRM_CARD_SELECTOR)) ||
          (matchedCard.closest && matchedCard.closest(EXPLICIT_CONFIRM_CARD_SELECTOR))
        );
        const cardRawLen = ((matchedCard.textContent || "").trim()).length;
        if (!inExplicitConfirmCard && (rejectButtons.length === 0 || cardActionButtons.length > 4 || cardRawLen > 1600)) {
          continue;
        }
      }
      const rank = mcpPrio >= 0 ? mcpPrio : (10 + actionPrio);
      if (!bestCandidate || rank < bestCandidate.rank) {
        bestCandidate = {
          rank,
          isMcpAllow: mcpPrio >= 0,
          confirmBtn: btn,
          confirmLabel: btnText,
          rejectBtn,
          rejectLabel: cleanButtonShortLabel(rejectBtn),
          rejectButtons,
          secondaryButtons,
          cardRoot: matchedCard,
          actionButtons: cardActionButtons,
        };
      }
    }

    if (!bestCandidate) return null;
    const { cardRoot, confirmBtn, confirmLabel, rejectBtn, rejectLabel, rejectButtons, secondaryButtons, actionButtons } = bestCandidate;
    stampInteractionCardElement(cardRoot, root);

    const headerLinesBeforeExpand = extractCardTextLines(cardRoot, actionButtons, { headerOnly: true });
    if (expandDetails && cardRoot.querySelectorAll) {
      const toggleBtn = Array.from(cardRoot.querySelectorAll('button, [role="button"]')).find(b => {
        if (!visible(b) || autoExpandedDetails.has(b)) return false;
        const lbl = cleanButtonShortLabel(b);
        if (!/^(?:显示详情|查看详情|展开详情|Show\s+details|View\s+details|Details)$/iu.test(lbl)) return false;
        return b.getAttribute("aria-expanded") !== "true";
      });
      if (toggleBtn) {
        autoExpandedDetails.add(toggleBtn);
        try { realisticClick(toggleBtn); } catch (_) {}
      }
    }

    let fullLines = extractCardTextLines(cardRoot, actionButtons);
    let headerLines = headerLinesBeforeExpand.length > 0 ? headerLinesBeforeExpand : fullLines;
    let mcpMeta = parseMcpToolCardMetadata(headerLines);
    if (bestCandidate.isMcpAllow && !mcpMeta.isMcpCard) {
      const explicitMcpContainer = Boolean(
        (cardRoot.matches && cardRoot.matches('tool-confirmation, [class*="mcp" i]')) ||
        (cardRoot.closest && cardRoot.closest('tool-confirmation, [class*="mcp" i]'))
      );
      const rootAllLines = extractCardTextLines(root, actionButtons);
      const rootJoined = rootAllLines.join("\n");
      const rootMeta = parseMcpToolCardMetadata(rootAllLines);
      if (rootMeta.isMcpCard || MCP_CONFIRMATION_CARD_TEXT_RE.test(rootJoined) || STANDALONE_MCP_CONFIRMATION_CARD_RE.test(rootJoined) || explicitMcpContainer) {
        const fallbackToolMatch = /(?:^|\n)(?:Tool|工具)\s*[：:]\s*([^\n]{1,120})/iu.exec(rootJoined);
        mcpMeta = {
          isMcpCard: true,
          toolName: rootMeta.toolName || (fallbackToolMatch && fallbackToolMatch[1] ? fallbackToolMatch[1].trim() : ""),
        };
        if (headerLines.length === 0 && rootAllLines.length > 0) {
          const startIdx = rootAllLines.findIndex(line => {
            const stripped = line.replace(/^#{1,6}\s+/, "").trim();
            return /^orbis\b/i.test(stripped) || /\bmcp\b/i.test(stripped) ||
              /(?:Let\s+Gemini\s+use|Allow\s+Gemini\s+to\s+use|(?:允许|让)\s*Gemini\s*使用|使用.+来执行操作|^(?:Tool|工具)\s*[：:])/iu.test(stripped);
          });
          const cardSlice = (startIdx >= 0 ? rootAllLines.slice(startIdx) : rootAllLines.slice(-6))
            .map(l => l.replace(/^#{1,6}\s+/, "").trim())
            .filter(Boolean);
          if (cardSlice.length > 0) {
            fullLines = cardSlice;
            headerLines = cardSlice.filter(l => !/^-\s+/.test(l) && !/^(?:Tool|工具)\s*[：:]/iu.test(l));
            if (headerLines.length === 0) headerLines = cardSlice.slice(0, 2);
          }
        }
      }
    }
    const subkind = (bestCandidate.isMcpAllow && mcpMeta.isMcpCard)
      ? "mcp_tool"
      : "action_confirm";
    const toolName = subkind === "mcp_tool" ? (mcpMeta.toolName || "") : "";
    let title = "";
    let detailLines = fullLines;
    if (subkind === "mcp_tool") {
      const actionLineIdx = headerLines.findIndex(l => /(?:使用.+来执行操作|Let\s+Gemini\s+use|Allow\s+Gemini\s+to\s+use|(?:允许|让)\s*Gemini\s*使用)/iu.test(l));
      if (actionLineIdx >= 0) {
        const prefix = actionLineIdx > 0 ? (headerLines[0] + " · ") : "";
        title = prefix + headerLines[actionLineIdx];
        const usedSet = new Set([headerLines[0], headerLines[actionLineIdx]]);
        detailLines = fullLines.filter(l => !usedSet.has(l));
      } else if (headerLines.length >= 2) {
        title = headerLines[0] + " · " + headerLines[1];
        const usedSet = new Set([headerLines[0], headerLines[1]]);
        detailLines = fullLines.filter(l => !usedSet.has(l));
      } else {
        title = headerLines[0] || (toolName ? ("允许使用 " + toolName) : "允许执行 MCP 工具");
        detailLines = headerLines[0] ? fullLines.filter(l => l !== headerLines[0]) : fullLines;
      }
    } else {
      const head0 = headerLines[0] || fullLines[0] || "";
      title = head0 || ("确认操作（" + confirmLabel + "）");
      detailLines = head0 ? fullLines.filter((l, idx) => !(idx === 0 && l === head0)) : fullLines;
    }
    const argumentSummary = detailLines.join("\n").slice(0, 3500);
    const rejectSet = new Set(rejectButtons.length > 0 ? rejectButtons : [rejectBtn]);
    const secondarySet = new Set(secondaryButtons.filter(b => !rejectSet.has(b)));
    const allowScopeButtons = actionButtons.filter(b => !rejectSet.has(b) && !secondarySet.has(b));

    if (actionButtons.length >= 3 && (allowScopeButtons.length >= 2 || (allowScopeButtons.length >= 1 && secondarySet.size >= 1))) {
      const selectOptions = [];
      const optionTargets = new Map();
      const ordered = [...allowScopeButtons].sort((a, b) => {
        const la = cleanButtonShortLabel(a);
        const lb = cleanButtonShortLabel(b);
        const pa = ALLOW_PATTERNS.findIndex(re => re.test(la));
        const pb = ALLOW_PATTERNS.findIndex(re => re.test(lb));
        return (pa < 0 ? 99 : pa) - (pb < 0 ? 99 : pb);
      });
      for (let i = 0; i < ordered.length; i++) {
        const b = ordered[i];
        const lbl = cleanButtonShortLabel(b);
        if (!lbl) continue;
        const val = i === 0 ? "allow" : ("allow_" + (i + 1));
        selectOptions.push({ value: val, label: lbl });
        optionTargets.set(val, { element: b, isAllow: true, label: lbl });
      }
      let secIdx = 0;
      for (const secBtn of secondarySet) {
        const lbl = cleanButtonShortLabel(secBtn);
        if (!lbl) continue;
        secIdx += 1;
        const val = "secondary_" + secIdx;
        selectOptions.push({ value: val, label: lbl });
        optionTargets.set(val, { element: secBtn, isAllow: false, isSecondary: true, label: lbl });
      }
      let rejIdx = 0;
      for (const rBtn of rejectSet) {
        const lbl = cleanButtonShortLabel(rBtn);
        if (!lbl) continue;
        const val = rejIdx === 0 ? "reject" : ("reject_" + (rejIdx + 1));
        rejIdx += 1;
        selectOptions.push({ value: val, label: lbl });
        optionTargets.set(val, { element: rBtn, isAllow: false, label: lbl });
      }
      const fp = hashInteractionKey(subkind + ":select:" + title + ":" + toolName + ":" + selectOptions.map(o => o.label).join("|"));
      return {
        cardRoot,
        allowButton: ordered[0] || confirmBtn,
        confirmButton: ordered[0] || confirmBtn,
        rejectButton: rejectBtn,
        label: cleanButtonShortLabel(ordered[0] || confirmBtn) || confirmLabel,
        rejectLabel,
        optionTargets,
        interaction: {
          fingerprint: fp,
          subkind,
          kind: "select",
          title: title.slice(0, 240),
          ...(toolName ? { toolName } : {}),
          ...(argumentSummary ? { argumentSummary, description: argumentSummary.slice(0, 1200) } : {}),
          options: selectOptions,
        },
      };
    }

    const fp = hashInteractionKey(subkind + ":confirm:" + title + ":" + toolName + ":" + confirmLabel + ":" + rejectLabel);
    return {
      cardRoot,
      allowButton: confirmBtn,
      confirmButton: confirmBtn,
      rejectButton: rejectBtn,
      label: confirmLabel,
      rejectLabel,
      interaction: {
        fingerprint: fp,
        subkind,
        kind: "confirm",
        title: title.slice(0, 240),
        confirmLabel,
        cancelLabel: rejectLabel,
        ...(toolName ? { toolName } : {}),
        ...(argumentSummary ? { argumentSummary, description: argumentSummary.slice(0, 1200) } : {}),
      },
    };
  }
  function inspectTurnInteractiveRequest(turnNode, lastUserNode = null, options = {}) {
    const roots = resolveTurnInspectionRoots(turnNode, lastUserNode);
    if (roots.length === 0) return null;
    const composer = findComposer();
    const composerBox = composer ? composerContainer(composer) : null;
    for (const root of roots) {
      const confirmDetected = inspectConfirmationInRoot(root, lastUserNode, composerBox, options);
      if (confirmDetected && !isRecentlyResolvedFingerprint(confirmDetected.interaction.fingerprint)) {
        return confirmDetected;
      }
      const questionnaireDetected = inspectQuestionnaireInRoot(root, lastUserNode, composerBox);
      if (questionnaireDetected && !isRecentlyResolvedFingerprint(questionnaireDetected.interaction.fingerprint)) {
        return questionnaireDetected;
      }
      const inputDetected = inspectStandaloneInputInRoot(root, lastUserNode, composerBox);
      if (inputDetected && !isRecentlyResolvedFingerprint(inputDetected.interaction.fingerprint)) {
        return inputDetected;
      }
    }
    return null;
  }
  function inspectTurnConfirmationCard(turnNode, lastUserNode = null) {
    const detected = inspectTurnInteractiveRequest(turnNode, lastUserNode, { expandDetails: false });
    if (!detected || (detected.interaction.subkind !== "mcp_tool" && detected.interaction.subkind !== "action_confirm")) {
      return null;
    }
    return detected;
  }
  async function applyInteractionActionInDom(action) {
    if (!action || !action.response) return { ok: false, error: "invalid_action" };
    const snap = snapshotConversation();
    const lastUserNode = snap.userNodes.at(-1) || null;
    const trailingResp = findTrailingResponseAfterUser(lastUserNode, snap);
    const detected = inspectTurnInteractiveRequest(trailingResp, lastUserNode, { expandDetails: false });
    if (!detected) {
      return { ok: true, applied: false, alreadyResolved: true };
    }
    if (action.fingerprint && detected.interaction.fingerprint !== action.fingerprint) {
      return { ok: false, applied: false, error: "interaction_changed" };
    }
    const resp = action.response;
    const fp = detected.interaction.fingerprint;
    const composer = findComposer();
    const composerBox = composer ? composerContainer(composer) : null;

    if (resp.kind === "cancel") {
      const canClickReject = Boolean(
        detected.rejectButton &&
        (detected.interaction.subkind === "mcp_tool" ||
         REJECT_PATTERN.test(detected.rejectLabel || "") ||
         QUESTION_SKIP_PATTERN.test(detected.rejectLabel || ""))
      );
      markResolvedInteractionFingerprint(fp, 2800);
      postInteractionGraceUntil = Math.max(postInteractionGraceUntil, Date.now() + 2400);
      if (canClickReject) {
        realisticClick(detected.rejectButton);
        await sleep(140);
        return { ok: true, applied: true };
      }
      return { ok: true, applied: false };
    }

    if (resp.kind === "confirm") {
      const targetBtn = resp.value ? detected.confirmButton : detected.rejectButton;
      if (!targetBtn) return { ok: false, applied: false, error: "button_not_found" };
      if (targetBtn.disabled || targetBtn.getAttribute("aria-disabled") === "true") {
        return { ok: false, applied: false, error: "button_disabled" };
      }
      if (resp.value && detected.interaction.subkind === "mcp_tool") {
        pendingApprovedMcpHint = {
          ...(detected.interaction.toolName ? { toolName: detected.interaction.toolName } : {}),
          ...(detected.interaction.argumentSummary ? { argumentSummary: detected.interaction.argumentSummary } : {}),
        };
      }
      markResolvedInteractionFingerprint(fp, 3200);
      postInteractionGraceUntil = Math.max(postInteractionGraceUntil, Date.now() + (resp.value ? 6000 : 2400));
      realisticClick(targetBtn);
      await sleep(160);
      return { ok: true, applied: true };
    }

    if (resp.kind === "select") {
      const optTarget = detected.optionTargets && detected.optionTargets.get(resp.value);
      if (!optTarget || !optTarget.element) return { ok: false, applied: false, error: "option_not_found" };
      if (optTarget.element.disabled || optTarget.element.getAttribute("aria-disabled") === "true") {
        return { ok: false, applied: false, error: "option_disabled" };
      }
      if (optTarget.isAllow && detected.interaction.subkind === "mcp_tool") {
        pendingApprovedMcpHint = {
          ...(detected.interaction.toolName ? { toolName: detected.interaction.toolName } : {}),
          ...(detected.interaction.argumentSummary ? { argumentSummary: detected.interaction.argumentSummary } : {}),
        };
      }
      markResolvedInteractionFingerprint(fp, 3200);
      postInteractionGraceUntil = Math.max(postInteractionGraceUntil, Date.now() + (optTarget.isAllow !== false || optTarget.isSecondary ? 6000 : 2400));
      realisticClick(optTarget.element);
      await sleep(140);
      if (detected.submitButton && !detected.submitButton.disabled && detected.submitButton.getAttribute("aria-disabled") !== "true") {
        realisticClick(detected.submitButton);
        await sleep(120);
      }
      return { ok: true, applied: true };
    }

    if (resp.kind === "multi-select") {
      const values = Array.isArray(resp.values) ? resp.values : [];
      if (!detected.optionTargets) return { ok: false, applied: false, error: "options_unavailable" };
      for (const val of values) {
        const optTarget = detected.optionTargets.get(val);
        if (optTarget && optTarget.element && !isControlChecked(optTarget.element)) {
          realisticClick(optTarget.element);
          await sleep(70);
        }
      }
      let submitBtn = detected.submitButton || findQuestionSubmitButton(detected.cardRoot, composerBox);
      if (submitBtn) {
        const waitStart = Date.now();
        while ((submitBtn.disabled || submitBtn.getAttribute("aria-disabled") === "true") && Date.now() - waitStart < 550) {
          await sleep(60);
          submitBtn = findQuestionSubmitButton(detected.cardRoot, composerBox) || submitBtn;
        }
      }
      if (!submitBtn) return { ok: false, applied: false, error: "submit_button_not_found" };
      if (submitBtn.disabled || submitBtn.getAttribute("aria-disabled") === "true") {
        return { ok: false, applied: false, error: "submit_button_disabled" };
      }
      markResolvedInteractionFingerprint(fp, 3200);
      postInteractionGraceUntil = Math.max(postInteractionGraceUntil, Date.now() + 6000);
      realisticClick(submitBtn);
      await sleep(140);
      return { ok: true, applied: true };
    }

    if (resp.kind === "input") {
      const inputEl = detected.inputElement;
      if (!inputEl) return { ok: false, applied: false, error: "input_not_found" };
      inputEl.focus();
      if (isTextInputControl(inputEl)) {
        setNativeInputValue(inputEl, String(resp.value || ""));
      } else {
        await insertTextSingleShot(inputEl, String(resp.value || ""));
      }
      await sleep(120);
      let submitBtn = detected.submitButton || findQuestionSubmitButton(detected.cardRoot, composerBox);
      if (submitBtn) {
        const waitStart = Date.now();
        while ((submitBtn.disabled || submitBtn.getAttribute("aria-disabled") === "true") && Date.now() - waitStart < 550) {
          await sleep(60);
          submitBtn = findQuestionSubmitButton(detected.cardRoot, composerBox) || submitBtn;
        }
        if (submitBtn.disabled || submitBtn.getAttribute("aria-disabled") === "true") {
          return { ok: false, applied: false, error: "submit_button_disabled" };
        }
        markResolvedInteractionFingerprint(fp, 3200);
        postInteractionGraceUntil = Math.max(postInteractionGraceUntil, Date.now() + 6000);
        realisticClick(submitBtn);
      } else {
        markResolvedInteractionFingerprint(fp, 3200);
        postInteractionGraceUntil = Math.max(postInteractionGraceUntil, Date.now() + 6000);
        inputEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      }
      await sleep(140);
      return { ok: true, applied: true };
    }

    if (resp.kind === "questionnaire") {
      const answers = Array.isArray(resp.answers) ? resp.answers : [];
      if (!detected.questionTargets) return { ok: false, applied: false, error: "questions_unavailable" };
      let lastTouchedInput = null;
      let clickedSelfSubmittingButton = false;
      for (const ans of answers) {
        if (!ans || typeof ans.id !== "string") continue;
        const qTarget = detected.questionTargets.get(ans.id);
        if (!qTarget) continue;
        const values = Array.isArray(ans.values) ? ans.values : [];
        const otherText = typeof ans.other === "string" ? ans.other.trim() : "";

        if (qTarget.multiSelect) {
          const desired = new Set(values);
          for (const [optVal, optEl] of qTarget.options.entries()) {
            const checked = isControlChecked(optEl);
            if (desired.has(optVal) !== checked) {
              realisticClick(optEl);
              await sleep(65);
            }
          }
        } else if (values.length > 0 && !otherText) {
          const optEl = qTarget.options.get(values[0]);
          if (optEl && !isControlChecked(optEl)) {
            realisticClick(optEl);
            if (qTarget.isButtonOptions && !detected.submitButton) {
              clickedSelfSubmittingButton = true;
            }
            await sleep(75);
          }
        }

        if (otherText) {
          if (qTarget.otherOptionEl && (!isControlChecked(qTarget.otherOptionEl) || !qTarget.multiSelect)) {
            realisticClick(qTarget.otherOptionEl);
            await sleep(95);
          }
          let targetInput = qTarget.otherInputEl;
          if (!targetInput || !visible(targetInput)) {
            const searchScope = qTarget.root || detected.cardRoot;
            if (searchScope && searchScope.querySelectorAll) {
              const newlyVisible = Array.from(searchScope.querySelectorAll(
                'textarea:not([disabled]):not([readonly]), input[type="text"]:not([disabled]):not([readonly]), input:not([type]):not([disabled]):not([readonly])'
              )).find(inp => visible(inp) && !isExcludedTurnControl(inp, composerBox));
              if (newlyVisible) targetInput = newlyVisible;
            }
          }
          if (targetInput) {
            targetInput.focus();
            if (isTextInputControl(targetInput)) {
              setNativeInputValue(targetInput, otherText);
            } else {
              await insertTextSingleShot(targetInput, otherText);
            }
            lastTouchedInput = targetInput;
            await sleep(90);
          }
        }
      }

      let submitBtn = detected.submitButton || findQuestionSubmitButton(detected.cardRoot, composerBox);
      if (submitBtn) {
        const waitStart = Date.now();
        while ((submitBtn.disabled || submitBtn.getAttribute("aria-disabled") === "true") && Date.now() - waitStart < 550) {
          await sleep(60);
          submitBtn = findQuestionSubmitButton(detected.cardRoot, composerBox) || submitBtn;
        }
        if (submitBtn.disabled || submitBtn.getAttribute("aria-disabled") === "true") {
          return { ok: false, applied: false, error: "submit_button_disabled" };
        }
        markResolvedInteractionFingerprint(fp, 3200);
        postInteractionGraceUntil = Math.max(postInteractionGraceUntil, Date.now() + 6000);
        realisticClick(submitBtn);
        await sleep(160);
        return { ok: true, applied: true };
      }
      if (lastTouchedInput) {
        markResolvedInteractionFingerprint(fp, 3200);
        postInteractionGraceUntil = Math.max(postInteractionGraceUntil, Date.now() + 6000);
        lastTouchedInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        await sleep(140);
        return { ok: true, applied: true };
      }
      if (clickedSelfSubmittingButton) {
        markResolvedInteractionFingerprint(fp, 3200);
        postInteractionGraceUntil = Math.max(postInteractionGraceUntil, Date.now() + 6000);
        return { ok: true, applied: true };
      }
      return { ok: false, applied: false, error: "submit_button_not_found" };
    }

    return { ok: false, applied: false, error: "unsupported_response_kind" };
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

  function parseModelChoiceFromText(rawText) {
    const cleaned = String(rawText || "")
      .replace(/^(?:Selected|已选择|当前已选)\s*/iu, "")
      .replace(/^(?:Open\s+mode\s+picker,?\s*currently|Mode\s+picker,?\s*currently|打开模式选择器[，,\s]*当前(?:为|已选|选择)?[：:\s]*|模式选择器[，,\s]*当前(?:为|已选|选择)?[：:\s]*)\s*/iu, "")
      .replace(/\b(?:New|Experimental|Preview)\b/gi, " ")
      .replace(/(?:最新|实验版|预览版)/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned) return null;
    if (/^(?:Low|Medium|High|低|中|高)\b/iu.test(cleaned) || /thinking\s*level|思考(?:深度|强度|级别|水平)/iu.test(cleaned)) {
      return null;
    }
    if (/^(?:Upgrade|More\s+models|Learn\s+more|升级|更多模型|了解详情)\b/iu.test(cleaned)) {
      return null;
    }
    const verMatch = /(?:^|\b)(\d+(?:\.\d+)?\s*(?:Flash(?:\s*Thinking)?|Pro|Thinking|Ultra|Nano))\b/i.exec(cleaned);
    if (verMatch && verMatch[1]) {
      const label = verMatch[1].replace(/\s+/g, " ").trim();
      const value = label.toLowerCase().replace(/\s+/g, "-");
      return { value, label, matchedToken: verMatch[1] };
    }
    const enThinking = /\b(Neon|Thinking)\b/i.exec(cleaned);
    if (enThinking && enThinking[1]) {
      const tok = enThinking[1];
      return { value: "neon", label: tok[0].toUpperCase() + tok.slice(1).toLowerCase(), matchedToken: tok };
    }
    const zhThinking = /^(深度思考|思考)(?:$|[\s，,。：:·•(（])/u.exec(cleaned);
    if (zhThinking && zhThinking[1]) {
      return { value: "neon", label: zhThinking[1], matchedToken: zhThinking[1] };
    }
    const enFast = /\b(Helium|Fast|Flash)\b/i.exec(cleaned);
    if (enFast && enFast[1]) {
      const tok = enFast[1];
      return { value: "helium", label: tok[0].toUpperCase() + tok.slice(1).toLowerCase(), matchedToken: tok };
    }
    const zhFast = /^(快速|极速)(?:$|[\s，,。：:·•(（])/u.exec(cleaned);
    if (zhFast && zhFast[1]) {
      return { value: "helium", label: zhFast[1], matchedToken: zhFast[1] };
    }
    const enPro = /\b(Carbon|Pro)\b/i.exec(cleaned);
    if (enPro && enPro[1]) {
      const tok = enPro[1];
      return { value: "carbon", label: tok[0].toUpperCase() + tok.slice(1).toLowerCase(), matchedToken: tok };
    }
    const zhPro = /^(专业版|高级版)(?:$|[\s，,。：:·•(（])/u.exec(cleaned);
    if (zhPro && zhPro[1]) {
      return { value: "carbon", label: zhPro[1], matchedToken: zhPro[1] };
    }
    const enAuto = /\b(Auto)\b/i.exec(cleaned);
    if (enAuto && enAuto[1]) {
      return { value: "auto", label: "Auto", matchedToken: enAuto[1] };
    }
    const zhAuto = /^(自动)(?:$|[\s，,。：:·•(（])/u.exec(cleaned) || (/^自动/u.test(cleaned) ? ["自动", "自动"] : null);
    if (zhAuto && zhAuto[1]) {
      return { value: "auto", label: "自动", matchedToken: zhAuto[1] };
    }
    return null;
  }

  function extractCleanNodeLines(node) {
    if (!node) return [];
    if (typeof node.cloneNode === "function") {
      const clone = node.cloneNode(true);
      if (clone.querySelectorAll) {
        for (const junk of clone.querySelectorAll('mat-icon, .mat-icon, .google-symbols, .material-icons, [aria-hidden="true"], .cdk-visually-hidden, [hidden], svg')) {
          junk.remove();
        }
      }
      const detached = extractDetachedBlockText(clone);
      if (detached) {
        return detached.split(/\r?\n/).map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean);
      }
    }
    const raw = text(node);
    return raw ? raw.split(/\r?\n/).map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean) : [];
  }

  function isLockedUpgradeModelItem(item) {
    if (!item) return false;
    const upsellWordRe = /(?:^|\b)(?:Upgrade|Unlock|Get\s+(?:Google\s+AI\s+)?(?:Ultra|Pro)|Try\s+(?:Google\s+AI\s+)?(?:Ultra|Pro))(?:\b|$)|升级|解锁|开通|订阅/iu;
    let probeRoot = item;
    for (let depth = 0; depth < 2 && probeRoot && probeRoot.parentElement; depth++) {
      const p = probeRoot.parentElement;
      const radioCount = p.querySelectorAll ? p.querySelectorAll('[role="menuitemradio"], [role="option"]').length : 2;
      if (radioCount <= 1) probeRoot = p;
      else break;
    }
    if ((item.getAttribute && item.getAttribute("aria-disabled") === "true") ||
        (probeRoot.getAttribute && probeRoot.getAttribute("aria-disabled") === "true")) {
      return true;
    }
    const rawCheck = ((probeRoot.getAttribute && probeRoot.getAttribute("aria-label")) || "") + "\n" +
      (probeRoot.innerText || probeRoot.textContent || "");
    if (upsellWordRe.test(rawCheck)) return true;
    if (probeRoot.querySelectorAll) {
      for (const sub of probeRoot.querySelectorAll('[aria-label], button, [role="button"], a, mat-chip, .mat-mdc-chip')) {
        const subText = ((sub.getAttribute && sub.getAttribute("aria-label")) || "") + " " + (sub.textContent || "");
        if (upsellWordRe.test(subText)) return true;
      }
    }
    return false;
  }

  function recordOverlayModels(menuItems) {
    const found = [];
    const seen = new Set();
    for (const item of menuItems) {
      const role = item.getAttribute && item.getAttribute("role");
      if (role !== "menuitemradio" && role !== "option") continue;
      if (isLockedUpgradeModelItem(item)) continue;
      const lines = extractCleanNodeLines(item);
      const full = labelOf(item).replace(/^(?:Selected|已选择|当前已选)\s*/iu, "").replace(/\b(?:New|Experimental|Preview)\b/gi, "").trim();
      if (/^(?:Low|Medium|High|低|中|高)\b/iu.test(full) || /thinking\s*level|思考(?:深度|强度|级别|水平)/iu.test(full)) continue;
      const parsed = (lines[0] && parseModelChoiceFromText(lines[0])) || parseModelChoiceFromText(full);
      if (!parsed || seen.has(parsed.value)) continue;
      seen.add(parsed.value);
      let desc = "";
      if (lines.length >= 2) {
        desc = lines.slice(1)
          .map(l => l.replace(/^(?:New|最新|实验版|预览版|Selected|已选择)$/iu, "").trim())
          .filter(Boolean)
          .join(" ")
          .trim();
      }
      if (!desc) {
        desc = full
          .replace(new RegExp("^" + escapeRegex(parsed.matchedToken) + "\\s*", "iu"), "")
          .replace(new RegExp("\\b" + escapeRegex(parsed.matchedToken) + "\\b", "iu"), "")
          .replace(/^(?:自动|快速|极速|深度思考|思考|专业版|高级版)\s*/u, "")
          .replace(/\s+/g, " ")
          .trim();
      }
      if (desc && desc.toLowerCase() === parsed.label.toLowerCase()) desc = "";
      found.push({ value: parsed.value, label: parsed.label, ...(desc ? { description: desc.slice(0, 140) } : {}) });
    }
    if (found.length >= 1) discoveredModels = found;
  }

  function detectCurrentPageModel() {
    if (isAgentRoute() || isCustomizeRoute()) return null;
    const button = findModePickerButton();
    if (!button) return null;
    const aria = (button.getAttribute && button.getAttribute("aria-label")) || "";
    const curEn = /currently\s+(.+)$/i.exec(aria);
    if (curEn && curEn[1]) {
      const parsedAria = parseModelChoiceFromText(curEn[1]);
      if (parsedAria) return { value: parsedAria.value, label: parsedAria.label };
    }
    const curZh = /当前(?:为|已选|选择)?[：:\s]*(.+)$/u.exec(aria);
    if (curZh && curZh[1]) {
      const parsedZh = parseModelChoiceFromText(curZh[1]);
      if (parsedZh) return { value: parsedZh.value, label: parsedZh.label };
    }
    const lines = extractCleanNodeLines(button);
    for (const line of lines) {
      const parsedLine = parseModelChoiceFromText(line);
      if (parsedLine) return { value: parsedLine.value, label: parsedLine.label };
    }
    const parsedFull = parseModelChoiceFromText(labelOf(button));
    return parsedFull ? { value: parsedFull.value, label: parsedFull.label } : null;
  }

  async function maybeProbeAvailableModels() {
    if (discoveredModels.length >= 2 || modelProbeDone || modelProbeBusy) return;
    if (disposed || activeTask || isCustomizeRoute() || isAgentRoute() || isGuestPage() || isGenerating()) return;
    if (Date.now() - pageLoadedAt < 900 || Date.now() - lastUserInteractionAt < 1500) return;
    if (modalState.open || barState.mcpMenuOpen) return;
    if (document.querySelector('.cdk-overlay-container [role="menu"], .cdk-overlay-container [role="listbox"], .cdk-overlay-container [role="dialog"]')) {
      return;
    }
    const button = findModePickerButton();
    if (!button) return;
    modelProbeBusy = true;
    modelProbeDone = true;
    const prevFocus = document.activeElement;
    try {
      realisticClick(button);
      await sleep(190);
      const menuItems = Array.from(document.querySelectorAll(
        '.cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="option"], [role="menuitemradio"]'
      )).filter(visible);
      recordOverlayModels(menuItems);
      await dismissOverlays();
      if (prevFocus && prevFocus !== button && typeof prevFocus.focus === "function") {
        try { prevFocus.focus(); } catch (_) {}
      }
      if (discoveredModels.length >= 2) {
        postPageStatus(false);
      }
    } catch (_) {
    } finally {
      modelProbeBusy = false;
    }
  }

  function scanPassiveMcps() {
    if (isConnectorsRoute()) {
      scrapeConnectorsFromDom();
      return;
    }
    const openModelItems = Array.from(document.querySelectorAll('.cdk-overlay-container [role="menuitemradio"]')).filter(visible);
    if (openModelItems.length >= 2) {
      recordOverlayModels(openModelItems);
    }
    for (const chip of document.querySelectorAll(PASSIVE_MENTION_CHIP_SELECTOR)) {
      if (visible(chip) && !chip.closest("#orbis-gemini-web-bar-host")) recordDiscoveredMcp(primaryLineOf(chip), false);
    }
    for (const opt of document.querySelectorAll(MENTION_OPTION_SELECTOR)) {
      if (visible(opt)) recordDiscoveredMcp(primaryLineOf(opt), false, opt);
    }
  }
  function postPageStatus(authoritativeConnectors = false) {
    scanPassiveMcps();
    const issue = blocked();
    const activeModel = detectCurrentPageModel();
    chrome.runtime.sendMessage({
      type: "PAGE_STATUS",
      blockedReason: issue ? issue.reason : "",
      account: getAccount(),
      availableMcps: Array.from(discoveredMcps),
      availableModels: discoveredModels,
      ...(activeModel ? { activeModel } : {}),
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
    if (node.closest && node.closest(ORBIS_OWNED_SELECTOR)) return false;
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
      if (ORBIS_OWNED_IDS.has(root.id)) continue;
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
          if (ORBIS_OWNED_IDS.has(el.id)) continue;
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
        !btn.closest(ORBIS_OWNED_SELECTOR)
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

  function bgAlphaOf(el) {
    if (!el) return 0;
    const bg = getComputedStyle(el).backgroundColor || "";
    if (!bg || bg === "transparent") return 0;
    const rgba = /rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)/i.exec(bg);
    if (rgba) return Number(rgba[1]);
    if (/^rgb\(/i.test(bg)) return 1;
    return 0;
  }
  function isSegmentButtonSelected(el) {
    if (!el) return false;
    const checkNode = node => {
      if (!node || !node.getAttribute) return false;
      if (node.getAttribute("aria-pressed") === "true" ||
          node.getAttribute("aria-selected") === "true" ||
          node.getAttribute("aria-checked") === "true" ||
          node.getAttribute("data-state") === "active" ||
          node.getAttribute("data-selected") === "true") {
        return true;
      }
      const cls = String(node.className || "");
      return /\b(?:selected|active|checked|is-active|mat-button-toggle-checked|mdc-tab--active)\b/i.test(cls);
    };
    return checkNode(el) || checkNode(el.closest && el.closest("mat-button-toggle, [role='tab'], [role='radio']"));
  }
  function findNativeChatTaskButtons() {
    if (isCustomizeRoute()) return null;
    const scope = document.querySelector("main") || document.querySelector("mat-sidenav-content") || document.body;
    if (!scope || !scope.querySelectorAll) return null;
    const candidates = Array.from(scope.querySelectorAll('button, [role="button"], [role="tab"], [role="radio"]')).filter(el => {
      if (!visible(el) || el.disabled || el.getAttribute("aria-disabled") === "true") return false;
      if (el.closest(ORBIS_OWNED_SELECTOR)) return false;
      if (isSidebarOrChatHistoryNode(el)) return false;
      if (el.closest("user-query, model-response, message-content, model-thoughts, .response-footer")) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 36 && r.width <= 210 && r.height >= 22 && r.height <= 76;
    });
    const chatRe = /^(?:Chat|对话|聊天)$/iu;
    const taskRe = /^(?:Task|Tasks|任务|任务模式|Agent)$/iu;
    const cleanBtnText = el => {
      const clone = el.cloneNode(true);
      if (clone.querySelectorAll) {
        for (const ic of clone.querySelectorAll("mat-icon, .mat-icon, .google-symbols, .material-icons, [aria-hidden='true'], svg")) {
          ic.remove();
        }
      }
      return ((clone.innerText || clone.textContent || "").replace(/\s+/g, " ").trim()) ||
        ((el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim());
    };
    const chatBtns = candidates.filter(el => chatRe.test(cleanBtnText(el)));
    const taskBtns = candidates.filter(el => taskRe.test(cleanBtnText(el)));
    for (const cBtn of chatBtns) {
      const cr = cBtn.getBoundingClientRect();
      for (const tBtn of taskBtns) {
        if (tBtn === cBtn) continue;
        const tr = tBtn.getBoundingClientRect();
        const sameRow = Math.abs(cr.top - tr.top) <= 20;
        const horizontalGap = Math.min(Math.abs(tr.left - cr.right), Math.abs(cr.left - tr.right));
        if (!sameRow || horizontalGap > 96) continue;
        const chatSel = isSegmentButtonSelected(cBtn);
        const taskSel = isSegmentButtonSelected(tBtn);
        let activeMode = "";
        if (taskSel && !chatSel) activeMode = "task";
        else if (chatSel && !taskSel) activeMode = "chat";
        else {
          const cAlpha = Math.max(bgAlphaOf(cBtn), bgAlphaOf(cBtn.parentElement !== tBtn.parentElement ? cBtn.parentElement : null));
          const tAlpha = Math.max(bgAlphaOf(tBtn), bgAlphaOf(tBtn.parentElement !== cBtn.parentElement ? tBtn.parentElement : null));
          if (tAlpha > cAlpha + 0.05) activeMode = "task";
          else if (cAlpha > tAlpha + 0.05) activeMode = "chat";
          else if (!findComposer()) {
            const bodyTxt = text(scope).slice(0, 4000);
            if (/Try\s+your\s+new\s+agent|Let['’]s\s+get\s+started|体验.*智能体|开始使用/iu.test(bodyTxt)) {
              activeMode = "task";
            }
          }
        }
        return { chatBtn: cBtn, taskBtn: tBtn, activeMode: activeMode || "chat" };
      }
    }
    return null;
  }
  function detectCurrentPageMode() {
    if (isAgentRoute()) return "task";
    const seg = findNativeChatTaskButtons();
    if (seg) return seg.activeMode === "task" ? "task" : "chat";
    if (barState && barState.context && barState.context.boundSessionId && (barState.context.mode === "task" || barState.context.mode === "chat")) {
      return barState.context.mode;
    }
    return "chat";
  }
  async function tryDismissOnboardingGate() {
    const roots = [
      document.querySelector(".route-island-host"),
      document.querySelector("main"),
      document.querySelector("mat-sidenav-content"),
      ...Array.from(document.querySelectorAll('.cdk-overlay-container [role="dialog"], [role="dialog"]')),
    ].filter(Boolean);
    const gateBtnRe = /^(?:Let['’]s\s+get\s+started|Get\s+started|Try\s+it(?:\s+now)?|Start\s+now|Start\s+using|Continue|Got\s+it|开始使用|立即开始|立即体验|开始体验|继续|知道了)$/iu;
    for (const root of roots) {
      if (!root.querySelectorAll) continue;
      const buttons = Array.from(root.querySelectorAll('button, [role="button"]')).filter(btn => {
        if (!visible(btn) || btn.disabled || btn.getAttribute("aria-disabled") === "true") return false;
        if (btn.closest(ORBIS_OWNED_SELECTOR)) return false;
        if (isSidebarOrChatHistoryNode(btn)) return false;
        if (btn.closest("header, user-query, model-response, message-content, .response-footer")) return false;
        if (btn.closest('a[href*="accounts.google"], a[href*="one.google"], a[href*="pay.google"], a[href*="subscriptions"]')) return false;
        return true;
      });
      for (const btn of buttons) {
        const raw = (primaryLineOf(btn) || (btn.getAttribute("aria-label") || "")).replace(/\s+/g, " ").trim();
        if (gateBtnRe.test(raw)) {
          realisticClick(btn);
          await sleep(420);
          return true;
        }
      }
    }
    return false;
  }
  async function ensureComposerForMode(effectiveMode, task) {
    const maxWaitSteps = isAgentRoute() ? 40 : 28;
    for (let waitIdx = 0; waitIdx < maxWaitSteps; waitIdx++) {
      const issue = blocked();
      if (issue) return { blocked: issue };

      const seg = findNativeChatTaskButtons();
      if (effectiveMode === "chat" && seg && seg.chatBtn) {
        if (seg.activeMode === "task" || !findComposer()) {
          realisticClick(seg.chatBtn);
          await sleep(360);
        }
      } else if (effectiveMode === "task" && !isAgentRoute()) {
        if (seg && seg.taskBtn) {
          if (seg.activeMode !== "task") {
            realisticClick(seg.taskBtn);
            await sleep(380);
          }
        } else if (!task.forceAppTaskMode && !task.triedAgentRoute && !task.chatUrl && findComposer()) {
          return { tryAgentRoute: true };
        }
      }

      let composer = findComposer();
      if (!composer) {
        const dismissed = await tryDismissOnboardingGate();
        if (dismissed) composer = findComposer();
      }
      if (!composer && (isAgentRoute() || effectiveMode === "task") && (waitIdx === 3 || waitIdx === 10)) {
        const activated = await tryActivateNewAgentTaskTrigger();
        if (activated) composer = findComposer();
      }
      if (composer) {
        if (effectiveMode === "task" && !isAgentRoute()) {
          const segAfter = findNativeChatTaskButtons();
          if (segAfter && segAfter.taskBtn && segAfter.activeMode !== "task") {
            realisticClick(segAfter.taskBtn);
            await sleep(380);
            await tryDismissOnboardingGate();
            composer = findComposer();
          }
        }
        if (composer) return { composer };
      }
      await sleep(250);
    }
    return { composer: null };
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
    if ((node.textContent || "").trim() || (node.querySelector && node.querySelector(MENTION_CHIP_SELECTOR))) {
      node.replaceChildren();
      node.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
    }
  }

  function composerSignature(node) {
    if (!node) return "";
    if (isTextInputControl(node)) return node.value || "";
    const chipCount = node.querySelectorAll ? node.querySelectorAll(MENTION_CHIP_SELECTOR).length : 0;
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
    return !!(el && el.closest && el.closest("nav, aside, mat-sidenav, bard-sidenav, [role=\"navigation\"], a[href], " + ORBIS_OWNED_SELECTOR));
  }
  function findModePickerButton() {
    const triggerSelectors = [
      'bard-mode-switcher button',
      '[data-test-id="bard-mode-menu-button"]',
      '[data-test-id*="mode-menu"]',
      'button[aria-label*="mode picker" i]',
      '[role="button"][aria-label*="mode picker" i]',
      'button[aria-label*="模式选择器"]',
      '[role="button"][aria-label*="模式选择器"]',
      '.input-area-switch button',
    ];
    let button = first(triggerSelectors);
    if (!button) {
      const modelLabelRe = /mode\s*picker|模式选择器|\b(?:auto|helium|neon|carbon|fast|flash|thinking|pro)\b|^(?:自动|快速|极速|思考|深度思考|专业版|高级版)$/iu;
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
      auto: [/\bauto\b|自动/iu],
      helium: [/\bhelium\b|\bfast\b|(?!.*thinking)\bflash\b|快速|极速/iu],
      fast: [/\bhelium\b|\bfast\b|(?!.*thinking)\bflash\b|快速|极速/iu],
      flash: [/\bhelium\b|\bfast\b|(?!.*thinking)\bflash\b|快速|极速/iu],
      neon: [/\bneon\b|\bthinking\b|深度思考|思考/iu],
      thinking: [/\bneon\b|\bthinking\b|深度思考|思考/iu],
      carbon: [/\bcarbon\b|\bpro\b|专业版|高级版/iu],
      pro: [/\bcarbon\b|\bpro\b|专业版|高级版/iu],
    };
    const slugPattern = new RegExp("(?:^|\\b)" + escapeRegex(normalized).replace(/\\-/g, "[\\s-]+") + "(?:\\b|$)", "iu");
    const variants = tierPatterns[normalized] || [slugPattern];
    const button = findModePickerButton();
    if (!button) return;
    const detectedNow = detectCurrentPageModel();
    if (detectedNow && detectedNow.value === normalized) return;
    if (!detectedNow && variants.some(pattern => pattern.test(labelOf(button)))) return;
    realisticClick(button);
    await sleep(240);
    const menuItems = Array.from(document.querySelectorAll(
      '.cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="option"], [role="menuitemradio"], [role="menuitem"]'
    )).filter(visible);
    recordOverlayModels(menuItems);
    const byParsed = menuItems.find(node => {
      if (/thinking\s*level|思考(?:深度|强度|级别|水平)/iu.test(labelOf(node))) return false;
      const lines = extractCleanNodeLines(node);
      const parsed = (lines[0] && parseModelChoiceFromText(lines[0])) || parseModelChoiceFromText(labelOf(node));
      return Boolean(parsed && parsed.value === normalized);
    });
    let choice = byParsed || null;
    if (!choice) {
      for (const pattern of variants) {
        choice = menuItems.find(node => !/thinking\s*level|思考(?:深度|强度|级别|水平)/iu.test(labelOf(node)) && pattern.test(labelOf(node))) || null;
        if (choice) break;
      }
    }
    if (choice && !isLockedUpgradeModelItem(choice)) {
      const alreadySelected = choice.getAttribute("aria-checked") === "true" || choice.getAttribute("aria-selected") === "true";
      if (!alreadySelected) {
        realisticClick(choice);
        await sleep(160);
        const upsellDialog = Array.from(document.querySelectorAll('.cdk-overlay-container [role="dialog"], [role="dialog"]'))
          .find(dlg => visible(dlg) && /\b(?:Unlock\s+\w+|Upgrade\s+to\s+Google\s+AI)\b|解锁|升级到\s*Google\s*AI/iu.test(labelOf(dlg)));
        if (upsellDialog) {
          await dismissOverlays();
        }
      } else {
        await dismissOverlays();
      }
      const afterPick = detectCurrentPageModel();
      if (afterPick) {
        lastObservedPageModel = afterPick.value;
        lastSyncedContextModel = afterPick.value;
      }
      return;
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
      const chips = root.querySelectorAll(MENTION_CHIP_SELECTOR);
      for (const chip of chips) {
        if (chip.closest && chip.closest(ORBIS_OWNED_SELECTOR + ", bard-mode-switcher")) continue;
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
    const chips = Array.from(composer.querySelectorAll(MENTION_CHIP_SELECTOR));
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
    const chipsBefore = new Set(composer.querySelectorAll ? composer.querySelectorAll(MENTION_CHIP_SELECTOR) : []);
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
  let activeStopPromise = null;
  function findStopButton() {
    const direct = first(SELECTORS.stopButton);
    if (direct && !direct.disabled && direct.getAttribute("aria-disabled") !== "true") return direct;
    const root = document.querySelector(".route-island-host") || document.querySelector("main") || document.querySelector("mat-sidenav-content");
    if (!root || !root.querySelectorAll) return null;
    const candidates = Array.from(root.querySelectorAll('button, [role="button"]')).filter(el =>
      visible(el) &&
      !el.disabled &&
      el.getAttribute("aria-disabled") !== "true" &&
      !el.closest(ORBIS_OWNED_SELECTOR) &&
      !isSidebarOrChatHistoryNode(el) &&
      !el.closest("user-query, model-response, message-content, model-thoughts, spark-thinking-steps, .response-footer")
    );
    return candidates.find(el => /(?:^|\b)(?:stop(?:\s+(?:generating|response|task|run))?|cancel\s+task)(?:\b|$)|停止(?:生成|回答|任务|运行)?|取消任务/iu.test(labelOf(el))) || null;
  }
  function findStopConfirmationButton(excludeBtn) {
    const confirmLabelRe = /^(?:Stop(?:\s+(?:task|generating|response|run))?|Cancel\s+task|Yes,?\s*(?:stop|cancel)|Confirm(?:\s+(?:stop|cancel))?|停止(?:任务|生成|回答|运行)?|确认(?:停止|取消)|取消任务)$/iu;
    const keepRunningRe = /^(?:Keep\s+running|Continue(?:\s+(?:task|running|generating))?|Don['’]t\s+stop|Back|Dismiss|No|继续(?:运行|执行|生成)?|不停止|返回|否)$/iu;
    const dialogContextRe = /(?:stop|cancel|abort|interrupt|task|generating|response|停止|取消|中断|终止|任务|生成|回答)/iu;
    const containers = [
      ...Array.from(document.querySelectorAll('.cdk-overlay-container [role="alertdialog"], .cdk-overlay-container [role="dialog"], .cdk-overlay-container mat-dialog-container, .cdk-overlay-container .mat-mdc-dialog-container, .cdk-overlay-container .mat-mdc-menu-panel, [role="alertdialog"], [role="dialog"]')),
    ].filter(el => visible(el) && !el.closest(ORBIS_OWNED_SELECTOR));
    for (const box of containers) {
      const boxText = text(box);
      const buttons = Array.from(box.querySelectorAll('button, [role="button"], [role="menuitem"]')).filter(btn =>
        btn !== excludeBtn &&
        visible(btn) &&
        !btn.disabled &&
        btn.getAttribute("aria-disabled") !== "true" &&
        !btn.closest(ORBIS_OWNED_SELECTOR)
      );
      if (buttons.length === 0) continue;
      const hasKeepRunningSibling = buttons.some(btn => keepRunningRe.test(primaryLineOf(btn) || labelOf(btn)));
      if (!hasKeepRunningSibling && !dialogContextRe.test(boxText)) continue;
      for (const btn of buttons) {
        const raw = (primaryLineOf(btn) || (btn.getAttribute("aria-label") || "")).replace(/\s+/g, " ").trim();
        if (!raw || keepRunningRe.test(raw)) continue;
        if (confirmLabelRe.test(raw) || (hasKeepRunningSibling && /^(?:Confirm|Yes|确认|确定|是)$/iu.test(raw))) {
          return btn;
        }
      }
    }
    return null;
  }
  async function stopGenerationWithConfirmation(maxWaitMs = 4500) {
    if (activeStopPromise) return activeStopPromise;
    activeStopPromise = (async () => {
      const firstStop = findStopButton();
      if (!firstStop && !isGenerating()) return true;
      if (firstStop) realisticClick(firstStop);
      const started = Date.now();
      let clickedConfirm = false;
      let reclickedStop = false;
      while (Date.now() - started < maxWaitMs) {
        await sleep(110);
        const confirmBtn = findStopConfirmationButton(reclickedStop ? null : firstStop);
        if (confirmBtn) {
          realisticClick(confirmBtn);
          clickedConfirm = true;
          await sleep(220);
        }
        if (!isGenerating() && !findStopConfirmationButton(null)) {
          return true;
        }
        if (!clickedConfirm && !reclickedStop && Date.now() - started >= 520) {
          const secondStop = findStopButton();
          if (secondStop) {
            realisticClick(secondStop);
            reclickedStop = true;
            await sleep(180);
          }
        }
      }
      return !isGenerating();
    })().finally(() => {
      activeStopPromise = null;
    });
    return activeStopPromise;
  }
  async function cancel(taskId) {
    if (activeTask !== taskId) return;
    cancelTaskId = taskId;
    await stopGenerationWithConfirmation(4500);
  }
  async function run(task) {
    if (activeTask && activeTask !== task.id) {
      if (Date.now() - activeTaskStartedAt > Math.max(45000, (Number(task.timeoutMs) || 300000) + 10000) || cancelTaskId === activeTask) {
        activeTask = null;
      } else {
        return { ok: false, reason: "page_busy", message: "A task is already running" };
      }
    }
    activeTask = task.id;
    activeTaskStartedAt = Date.now();
    cancelTaskId = null;
    if (isGenerating() || findStopConfirmationButton(null)) {
      const stopped = await stopGenerationWithConfirmation(4500);
      const settleStart = Date.now();
      while ((isGenerating() || findStopConfirmationButton(null)) && Date.now() - settleStart < 1500) {
        await sleep(100);
      }
      if (!stopped || isGenerating() || findStopConfirmationButton(null)) {
        activeTask = null;
        return { ok: false, reason: "page_busy", message: "Previous generation could not be stopped", chatUrl: currentChatUrl() };
      }
    }
    const effectiveMode = task.mode === "chat" ? "chat" : "task";
    const ensured = await ensureComposerForMode(effectiveMode, task);
    if (ensured.blocked) {
      activeTask = null;
      return { ok: false, blocked: true, reason: ensured.blocked.reason, message: ensured.blocked.message, chatUrl: currentChatUrl() };
    }
    if (ensured.tryAgentRoute) {
      activeTask = null;
      return { ok: false, tryAgentRoute: true, reason: "try_agent_route", message: "Switching to /agent route", chatUrl: currentChatUrl() };
    }
    let composer = ensured.composer;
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
    const beforeResponseSet = new Set(beforeResponses);
    const beforeUsers = snapBefore.userCount;
    const beforeLastUser = snapBefore.userNodes.at(-1) || null;
    const beforeTurnCount = snapBefore.turns.length;
    const beforeMedia = new Set(beforeResponses.flatMap(mediaUrls).map(item => item.url));
    const beforeLast = snapBefore.lastAssistant;
    const beforeLastText = snapBefore.lastAssistantText;

    try {
      if (!isAgentRoute()) {
        await selectModel(task.model);
        if (effectiveMode === "chat") {
          await selectThinking(task.thinking);
        } else if (!findNativeChatTaskButtons()) {
          await tryEnableAppTaskMode(composer);
        }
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
      const afterSubmitSnap = snapshotConversation();
      const afterLastUser = afterSubmitSnap.userNodes.at(-1) || null;
      if (!isGenerating() && afterSubmitSnap.userCount < beforeUsers + 1 && afterLastUser === beforeLastUser && afterSubmitSnap.turns.length <= beforeTurnCount) {
        await dismissOverlays();
        composer = findComposer() || composer;
        placeCaretAtEnd(composer);
        const retrySend = findSendButton(composer);
        if (retrySend) realisticClick(retrySend);
        else composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      }
      let previous = "", stable = 0, stoppedStable = 0, responseText = "", thinkingText = "", settled = false;
      let latestMedia = [];
      let liveMode = effectiveMode;
      let lastActiveAt = attemptedAt;
      let lastConfirmationAt = 0;
      let confirmationSnapshotText = "";
      const hasMcpHandles = Boolean(
        (Array.isArray(task.mcpHandles) && task.mcpHandles.length > 0) ||
        (Array.isArray(task.inlineMcpHandles) && task.inlineMcpHandles.length > 0)
      );
      const idleBudgetMs = Math.max(30000, Number(task.timeoutMs) || 300000);
      const hardCeilingMs = Math.max(idleBudgetMs * 6, 3600000);
      let declinedConfirmationTicks = 0;
      while ((Date.now() - lastActiveAt < idleBudgetMs) && (Date.now() - attemptedAt < hardCeilingMs)) {
        if (cancelTaskId === task.id) {
          await stopGenerationWithConfirmation(4500);
          throw new Error("cancelled");
        }
        const blockedNow = blocked();
        if (blockedNow) throw Object.assign(new Error(blockedNow.message), { blockedReason: blockedNow.reason });

        const snap = snapshotConversation();
        const nodes = snap.assistantNodes;
        const currentLastUser = snap.userNodes.at(-1) || null;
        const hasNewUserNode = currentLastUser !== null && currentLastUser !== beforeLastUser;
        const userConfirmed = snap.userCount >= beforeUsers + 1 || hasNewUserNode || (snap.isAgent && snap.turns.length >= beforeTurnCount + 2);
        let hasNewResponseNode = false;
        let candidate = null;

        if (snap.isAgent) {
          const lastTurn = snap.turns.at(-1);
          if (userConfirmed && lastTurn && lastTurn.role === "assistant" && (nodes.length > beforeResponses.length || lastTurn.node !== beforeLast)) {
            hasNewResponseNode = true;
            candidate = lastTurn.node;
          }
        } else {
          const tailNode = nodes.at(-1) || null;
          const tailFollowsNewUser = !hasNewUserNode || !tailNode || isFollowingInDom(currentLastUser, tailNode);
          hasNewResponseNode = Boolean(tailNode && tailFollowsNewUser && (nodes.length > beforeResponses.length || tailNode !== beforeLast));
          candidate = hasNewResponseNode ? tailNode : (hasNewUserNode ? findTrailingResponseAfterUser(currentLastUser, snap) : beforeLast);
          if (candidate && candidate !== beforeLast) {
            hasNewResponseNode = true;
          }
        }

        const generatingNow = isGenerating();
        if (generatingNow && postInteractionGraceUntil > 0) {
          postInteractionGraceUntil = 0;
        }

        let detectedReq = null;
        if (userConfirmed && (hasNewResponseNode || hasNewUserNode)) {
          const autoMcpCandidate = liveMode === "task"
            ? inspectTurnInteractiveRequest(hasNewResponseNode ? candidate : null, hasNewUserNode ? currentLastUser : null, { expandDetails: false })
            : null;
          if (autoMcpCandidate && autoMcpCandidate.interaction.subkind === "mcp_tool" && autoMcpCandidate.confirmButton) {
            const attempts = autoClickCountByButton.get(autoMcpCandidate.confirmButton) || 0;
            if (attempts < 2) {
              detectedReq = autoMcpCandidate;
            }
          }
          if (!detectedReq) {
            detectedReq = inspectTurnInteractiveRequest(
              hasNewResponseNode ? candidate : null,
              hasNewUserNode ? currentLastUser : null,
              { expandDetails: true }
            );
          }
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
          ? nodes.filter(n => !beforeResponseSet.has(n)).flatMap(mediaUrls).filter(item => !beforeMedia.has(item.url))
          : [];

        let currentStage = generatingNow ? "generating" : "settling";
        let progressInteraction = null;
        let approvedMcpPayload = pendingApprovedMcpHint;
        pendingApprovedMcpHint = null;

        if (detectedReq) {
          lastConfirmationAt = Date.now();
          confirmationSnapshotText = responseText;
          const canAutoApproveMcp = Boolean(
            liveMode === "task" &&
            detectedReq.interaction.subkind === "mcp_tool" &&
            detectedReq.confirmButton &&
            (autoClickCountByButton.get(detectedReq.confirmButton) || 0) < 2
          );
          if (canAutoApproveMcp) {
            const lastClicked = clickedApprovalAt.get(detectedReq.confirmButton) || 0;
            if (Date.now() - lastClicked > 1500) {
              clickedApprovalAt.set(detectedReq.confirmButton, Date.now());
              autoClickCountByButton.set(detectedReq.confirmButton, (autoClickCountByButton.get(detectedReq.confirmButton) || 0) + 1);
              approvedMcpPayload = {
                ...(detectedReq.interaction.toolName ? { toolName: detectedReq.interaction.toolName } : {}),
                ...(detectedReq.interaction.argumentSummary ? { argumentSummary: detectedReq.interaction.argumentSummary } : {}),
              };
              postInteractionGraceUntil = Math.max(postInteractionGraceUntil, Date.now() + 4500);
              realisticClick(detectedReq.confirmButton);
              await sleep(180);
            }
            currentStage = "approving_mcp";
            stable = 0;
          } else {
            currentStage = "waiting_interaction";
            progressInteraction = detectedReq.interaction;
            stable = 0;
            stoppedStable = 0;
          }
        }

        const progress = await chrome.runtime.sendMessage({
          type: "TASK_PROGRESS",
          taskId: task.id,
          stage: currentStage,
          chatUrl: currentChatUrl(),
          thinkingText,
          responseText,
          interaction: progressInteraction,
          ...(approvedMcpPayload ? { approvedMcp: approvedMcpPayload } : {}),
        });
        if (progress && progress.cancelRequested) {
          cancelTaskId = task.id;
          await stopGenerationWithConfirmation(4500);
          throw new Error("cancelled");
        }
        if (progress && (progress.mode === "task" || progress.mode === "chat")) {
          liveMode = progress.mode;
        }
        const hostMcpBusy = Boolean(progress && progress.mcpBusy);
        if (progress && progress.interactionAction) {
          const applied = await applyInteractionActionInDom(progress.interactionAction);
          await chrome.runtime.sendMessage({
            type: "INTERACTION_ACK",
            ack: {
              actionId: progress.interactionAction.actionId,
              ok: Boolean(applied && applied.ok),
              ...(applied && applied.applied ? { applied: true } : {}),
              ...(applied && applied.alreadyResolved ? { alreadyResolved: true } : {}),
              ...(applied && applied.error ? { error: applied.error } : {}),
            },
          }).catch(() => {});
          lastConfirmationAt = Date.now();
          confirmationSnapshotText = responseText;
          lastActiveAt = Date.now();
          stable = 0;
          await sleep(180);
          continue;
        }
        const isWaitingStage = currentStage === "waiting_interaction" || currentStage === "awaiting_mcp_confirmation";
        const standaloneConfirmationNow = Boolean(responseText && STANDALONE_MCP_CONFIRMATION_CARD_RE.test(responseText.trim()));
        if (hasNewResponseNode && candidate && !isGenerating() && !isWaitingStage && isStoppedResponse(candidate)) {
          stoppedStable++;
          if (stoppedStable >= 2) {
            if (responseText && !standaloneConfirmationNow) { settled = true; break; }
            responseText = "";
            throw new Error("cancelled");
          }
        } else {
          stoppedStable = 0;
        }
        const signature = responseText + SIG_SEP + thinkingText + SIG_SEP + latestMedia.map(item => item.url).join(SIG_SEP);
        if (
          signature !== previous ||
          currentStage === "approving_mcp" ||
          isWaitingStage ||
          hostMcpBusy
        ) {
          lastActiveAt = Date.now();
        }
        const inPostApprovalGrace = (
          (lastConfirmationAt > 0 && (Date.now() - lastConfirmationAt < 4000)) ||
          Date.now() < postInteractionGraceUntil
        ) && responseText === confirmationSnapshotText;
        if (
          lastConfirmationAt > 0 &&
          currentStage !== "approving_mcp" &&
          !isWaitingStage &&
          !hostMcpBusy &&
          !inPostApprovalGrace &&
          !generatingNow &&
          (!responseText || standaloneConfirmationNow) &&
          !latestMedia.length
        ) {
          declinedConfirmationTicks++;
          if (declinedConfirmationTicks >= 26) {
            responseText = "";
            throw new Error("cancelled");
          }
        } else {
          declinedConfirmationTicks = 0;
        }
        const requiredStableTicks = (hasMcpHandles || lastConfirmationAt > 0 || hostMcpBusy) ? 7 : 3;
        if (
          currentStage !== "approving_mcp" &&
          !isWaitingStage &&
          !hostMcpBusy &&
          !inPostApprovalGrace &&
          !isGenerating() &&
          userConfirmed &&
          hasNewResponseNode &&
          ((responseText && !standaloneConfirmationNow) || latestMedia.length)
        ) {
          if (signature === previous) stable++; else { previous = signature; stable = 1; }
          if (stable >= requiredStableTicks) { settled = true; break; }
        } else {
          previous = signature;
          stable = 0;
        }
        postPageStatus(false);
        await sleep(250);
      }
      if (!settled) throw new Error("generation_timeout");
      void refreshOrbisBarContext(true);
      return { ok: true, responseText, thinkingText, chatUrl: currentChatUrl(), account: getAccount(), artifacts: latestMedia };
    } catch (error) {
      const errMsg = String(error && error.message ? error.message : error);
      return {
        ok: false,
        blocked: !!error.blockedReason,
        reason: error.blockedReason || (errMsg === "cancelled" ? "cancelled" : errMsg === "generation_timeout" ? "generation_timeout" : "generation_failed"),
        message: errMsg,
        responseText: (typeof responseText === "string" && !STANDALONE_MCP_CONFIRMATION_CARD_RE.test(responseText.trim())) ? responseText : "",
        thinkingText: typeof thinkingText === "string" ? thinkingText : "",
        chatUrl: currentChatUrl(),
      };
    } finally {
      pendingWebSend = null;
      syncPassiveBaselineToCurrentDom(currentChatUrl());
      activeTask = null;
      activeTaskStartedAt = 0;
    }
  }

  function findTrailingResponseAfterUser(lastUserNode, snap) {
    if (snap.isAgent) {
      const lastTurn = snap.turns.at(-1);
      return (lastTurn && lastTurn.role === "assistant" && (!lastUserNode || lastTurn.node !== lastUserNode))
        ? lastTurn.node
        : null;
    }
    for (let i = snap.assistantNodes.length - 1; i >= 0; i--) {
      const cand = snap.assistantNodes[i];
      if (!lastUserNode || isFollowingInDom(lastUserNode, cand)) return cand;
    }
    if (lastUserNode) {
      const rawShells = all(SELECTORS.responseContainers).filter(visible);
      const topShells = rawShells.filter(node => !rawShells.some(other => other !== node && other.contains && other.contains(node)));
      for (let i = topShells.length - 1; i >= 0; i--) {
        if (isFollowingInDom(lastUserNode, topShells[i])) return topShells[i];
      }
    }
    return null;
  }

  function isConversationNearBottom(anchorNode) {
    if (!anchorNode) return true;
    for (const uq of document.querySelectorAll("user-query")) {
      if (uq !== anchorNode && visible(uq) && !(anchorNode.contains && anchorNode.contains(uq)) && !(uq.contains && uq.contains(anchorNode))) {
        if (isFollowingInDom(anchorNode, uq)) return false;
      }
    }
    const respShells = all(SELECTORS.responseContainers).filter(visible);
    for (const rs of respShells) {
      if (rs !== anchorNode && !(anchorNode.contains && anchorNode.contains(rs)) && !(rs.contains && rs.contains(anchorNode))) {
        if (isFollowingInDom(anchorNode, rs)) return false;
      }
    }
    let scroller = anchorNode.parentElement;
    for (let depth = 0; scroller && scroller !== document.body && depth < 14; depth++, scroller = scroller.parentElement) {
      if (typeof scroller.scrollHeight === "number" && typeof scroller.clientHeight === "number" && typeof scroller.scrollTop === "number") {
        if (scroller.scrollHeight > scroller.clientHeight + 48) {
          const st = getComputedStyle(scroller);
          if (st.overflowY === "auto" || st.overflowY === "scroll" || scroller.tagName === "INFINITE-SCROLLER") {
            if (anchorNode.getBoundingClientRect && scroller.getBoundingClientRect) {
              const aRect = anchorNode.getBoundingClientRect();
              const sRect = scroller.getBoundingClientRect();
              const anchorBottomInScroll = scroller.scrollTop + (aRect.bottom - sRect.top);
              if (scroller.scrollHeight - anchorBottomInScroll > 450) {
                return false;
              }
            } else if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 600) {
              return false;
            }
            break;
          }
        }
      }
    }
    let row = anchorNode;
    let listParent = null;
    for (let depth = 0; row && row.parentElement && row.parentElement !== document.body && depth < 12; depth++) {
      const parent = row.parentElement;
      const kids = parent.children ? Array.from(parent.children) : [];
      if (kids.length >= 2) {
        const turnLikeCount = kids.filter(k => {
          if (k.closest && k.closest(ORBIS_OWNED_SELECTOR)) return false;
          if (k.matches && k.matches('.conversation-container, [class*="conversation-container"], [data-turn-id]')) return true;
          if (k.querySelector && k.querySelector("user-query, model-response, section[data-test-id=\"model-response\"]")) return true;
          return false;
        }).length;
        if (turnLikeCount >= 2 || (turnLikeCount >= 1 && kids.length >= 3)) {
          listParent = parent;
          break;
        }
      }
      row = parent;
    }
    if (listParent && listParent.children) {
      const siblings = Array.from(listParent.children);
      const idx = siblings.indexOf(row);
      if (idx >= 0) {
        for (let i = idx + 1; i < siblings.length; i++) {
          const sib = siblings[i];
          if (sib.closest && sib.closest(ORBIS_OWNED_SELECTOR)) continue;
          if (sib.matches && sib.matches('button, [role="button"]')) continue;
          if (sib.querySelector && sib.querySelector('rich-textarea, textarea, [contenteditable="true"]')) continue;
          const isExplicitTurnWrapper = Boolean(sib.matches && sib.matches('.conversation-container, [class*="conversation-container"], [data-turn-id]'));
          const r = sib.getBoundingClientRect ? sib.getBoundingClientRect() : { height: 0 };
          if (isExplicitTurnWrapper && r.height >= 48) return false;
          if (r.height >= 450) return false;
        }
      }
    }
    return true;
  }

  function recordDirectWebSendIntent(rawText) {
    const cleaned = cleanUserTextString(rawText);
    if (!cleaned) return;
    pendingWebSend = {
      userText: cleaned,
      turnKey: "web-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8),
      startedAt: Date.now(),
      originChatUrl: currentChatUrl(),
    };
  }

  function syncPassiveBaselineToCurrentDom(url) {
    const snap = snapshotConversation();
    const lastUserNode = snap.userNodes.at(-1) || null;
    const trailingResp = findTrailingResponseAfterUser(lastUserNode, snap);
    if (!url) {
      appHomeBaselineUserNode = lastUserNode;
      return;
    }
    const uText = lastUserNode ? userQueryText(lastUserNode) : "";
    const rText = trailingResp ? markdown(trailingResp) : "";
    const sig = (uText && rText) ? (uText + "\u0000" + rText) : "";
    passiveStateByUrl.set(url, {
      baselineUserNode: lastUserNode,
      baselineAssistantNode: trailingResp,
      baselineTailSig: sig,
      lastDeliveredSig: sig,
      activeTurnKey: "",
      turnUserText: "",
      lastProgressAt: 0,
      lastProgressSig: "",
      lastInteractionFp: "",
      settleSig: "",
      settleCount: 0,
      settleStartedAt: 0,
      emptyIdleSince: 0,
      lastConfirmationAt: 0,
      confirmationSnapshotText: "",
      sawMcpActivity: false,
    });
  }

  function syncPageModelToHostIfNeeded() {
    if (disposed || activeTask || isCustomizeRoute() || isAgentRoute() || modelProbeBusy) return;
    if (Date.now() < applyingWebControlsUntil) return;
    const detected = detectCurrentPageModel();
    if (!detected) return;
    if (lastObservedPageModel && detected.value !== lastObservedPageModel) {
      lastObservedPageModel = detected.value;
      lastSyncedContextModel = detected.value;
      postPageStatus(false);
      void applyContextUpdate({ model: detected.value, modelLabel: detected.label });
      return;
    }
    if (!lastObservedPageModel) {
      lastObservedPageModel = detected.value;
    }
    const ctx = barState.context;
    if (ctx && ctx.boundSessionId && ctx.model && ctx.model !== detected.value && lastSyncedContextModel !== detected.value) {
      lastSyncedContextModel = detected.value;
      void applyContextUpdate({ model: detected.value, modelLabel: detected.label });
    }
  }

  async function applyWebControls(controls) {
    if (!controls || activeTask || isCustomizeRoute()) return { ok: false, reason: "busy" };
    const wantedUrl = typeof controls.chatUrl === "string" ? controls.chatUrl.trim().split("#")[0] : "";
    const curUrl = currentChatUrl();
    if (wantedUrl && curUrl && curUrl !== wantedUrl) {
      return { ok: false, reason: "url_mismatch" };
    }
    if (controls.stopPassive) {
      const stopped = await stopGenerationWithConfirmation(4500);
      return { ok: stopped };
    }
    applyingWebControlsUntil = Date.now() + 2800;
    try {
      if (!isAgentRoute()) {
        if (controls.mode === "task" || controls.mode === "chat") {
          const seg = findNativeChatTaskButtons();
          if (seg) {
            const targetBtn = controls.mode === "task" ? seg.taskBtn : seg.chatBtn;
            if (targetBtn && seg.activeMode !== controls.mode) {
              realisticClick(targetBtn);
              await sleep(320);
            }
          }
        }
        if (controls.model) {
          await selectModel(controls.model);
        }
        if (controls.mode === "chat" && controls.thinking && controls.thinking !== "auto") {
          await selectThinking(controls.thinking);
        }
      }
      const afterModel = detectCurrentPageModel();
      if (afterModel) {
        lastObservedPageModel = afterModel.value;
        lastSyncedContextModel = afterModel.value;
      }
      postPageStatus(false);
      void refreshOrbisBarContext(true);
      return { ok: true };
    } finally {
      applyingWebControlsUntil = Date.now() + 900;
    }
  }

  function reconcileMissedBoundTailTurnIfNeeded(chatUrl, ctx) {
    if (!chatUrl || isAgentRoute() || !ctx || !ctx.boundSessionId) return;
    if (reconciledTailByUrl.has(chatUrl) || activeTask || passivePending || isGenerating()) return;
    if (typeof ctx.lastAssistantText !== "string") return;
    const st = passiveStateByUrl.get(chatUrl);
    if (st && st.activeTurnKey) return;
    const snap = snapshotConversation();
    const rawPairs = [];
    for (let i = 0; i < snap.userNodes.length; i++) {
      const uNode = snap.userNodes[i];
      const nextUNode = snap.userNodes[i + 1] || null;
      let rNode = null;
      for (let j = 0; j < snap.assistantNodes.length; j++) {
        const cand = snap.assistantNodes[j];
        if (isFollowingInDom(uNode, cand) && (!nextUNode || isFollowingInDom(cand, nextUNode))) {
          rNode = cand;
        }
      }
      if (!rNode && i === snap.userNodes.length - 1) {
        rNode = findTrailingResponseAfterUser(uNode, snap);
      }
      if (!rNode) continue;
      const uText = userQueryText(uNode);
      const rText = markdown(rNode);
      if (uText && rText) {
        rawPairs.push({ uNode, rNode, domUText: uText, uText, rText, tText: thoughts(rNode) });
      }
    }
    const pairs = [];
    for (let i = 0; i < rawPairs.length; i++) {
      const prev = pairs.length > 0 ? pairs[pairs.length - 1] : null;
      const cur = rawPairs[i];
      if (
        prev &&
        SYNTHETIC_APPROVAL_USER_RE.test(cur.domUText) &&
        (inspectTurnInteractiveRequest(prev.rNode, prev.uNode, { expandDetails: false }) || MCP_CONFIRMATION_CARD_TEXT_RE.test(prev.rText))
      ) {
        pairs[pairs.length - 1] = {
          uNode: cur.uNode,
          rNode: cur.rNode,
          domUText: cur.domUText,
          uText: prev.uText,
          rText: cur.rText,
          tText: prev.tText ? (cur.tText ? prev.tText + "\n" + cur.tText : prev.tText) : cur.tText,
        };
      } else {
        pairs.push(cur);
      }
    }
    if (!pairs.length) return;
    const tail = pairs[pairs.length - 1];
    if (inspectTurnInteractiveRequest(tail.rNode, tail.uNode, { expandDetails: false }) || STANDALONE_MCP_CONFIRMATION_CARD_RE.test(tail.rText)) return;
    if (!isConversationNearBottom(tail.rNode)) return;
    reconciledTailByUrl.add(chatUrl);
    if (tail.rText === ctx.lastAssistantText || (ctx.lastUserText === tail.uText && ctx.lastAssistantText === tail.rText)) {
      return;
    }
    let anchorIdx = -1;
    for (let i = pairs.length - 2; i >= 0; i--) {
      if (pairs[i].rText === ctx.lastAssistantText || (ctx.lastUserText && pairs[i].uText === ctx.lastUserText && pairs[i].rText === ctx.lastAssistantText)) {
        anchorIdx = i;
        break;
      }
    }
    const toSync = anchorIdx >= 0 ? pairs.slice(anchorIdx + 1, anchorIdx + 11) : [tail];
    const detectedModel = detectCurrentPageModel();
    const sig = (tail.domUText || tail.uText) + "\u0000" + tail.rText;
    if (st) {
      st.baselineUserNode = tail.uNode;
      st.baselineAssistantNode = tail.rNode;
      st.baselineTailSig = sig;
      st.lastDeliveredSig = sig;
    }
    passivePending = true;
    (async () => {
      for (const item of toSync) {
        await chrome.runtime.sendMessage({
          type: "PASSIVE_TURN",
          turn: {
            chatUrl,
            userText: item.uText,
            thinkingText: item.tText,
            responseText: item.rText,
            phase: "completed",
            liveObserved: false,
            cwd: ctx.cwd || "",
            mode: ctx.mode || detectCurrentPageMode(),
            ...(detectedModel ? { model: detectedModel.value, modelLabel: detectedModel.label } : {}),
          },
        }).catch(() => {});
      }
    })().finally(() => { passivePending = false; });
  }

  function resolveLogicalUserTextFromSnap(snap, fallbackUserText = "") {
    if (!snap || !Array.isArray(snap.userNodes) || snap.userNodes.length === 0) return fallbackUserText;
    let idx = snap.userNodes.length - 1;
    while (idx > 0) {
      const curText = userQueryText(snap.userNodes[idx]);
      if (!SYNTHETIC_APPROVAL_USER_RE.test(curText)) break;
      const prevUNode = snap.userNodes[idx - 1];
      const curUNode = snap.userNodes[idx];
      let prevRNode = null;
      for (let j = 0; j < snap.assistantNodes.length; j++) {
        const cand = snap.assistantNodes[j];
        if (isFollowingInDom(prevUNode, cand) && isFollowingInDom(cand, curUNode)) {
          prevRNode = cand;
        }
      }
      const prevRText = prevRNode ? markdown(prevRNode) : "";
      if (prevRNode && (inspectTurnInteractiveRequest(prevRNode, prevUNode, { expandDetails: false }) || MCP_CONFIRMATION_CARD_TEXT_RE.test(prevRText))) {
        idx--;
      } else {
        break;
      }
    }
    return userQueryText(snap.userNodes[idx]) || fallbackUserText;
  }

  function observePassive() {
    if (disposed) return;
    postPageStatus(false);
    syncPageModelToHostIfNeeded();
    void maybeProbeAvailableModels();
    if (activeTask || isCustomizeRoute() || barState.injectingDirectSend) return;

    const chatUrl = currentChatUrl();
    const snap = snapshotConversation();
    const generating = isGenerating();
    const lastUserNode = snap.userNodes.at(-1) || null;

    if (!chatUrl) {
      if (!generating && !pendingWebSend) {
        appHomeBaselineUserNode = lastUserNode;
        return;
      }
      if (!pendingWebSend && (generating || (lastUserNode && lastUserNode !== appHomeBaselineUserNode))) {
        const homeUserText = lastUserNode ? userQueryText(lastUserNode) : "";
        pendingWebSend = {
          userText: homeUserText,
          turnKey: "web-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8),
          startedAt: Date.now(),
          originChatUrl: "",
        };
      }
      return;
    }

    if (pendingWebSend && !generating && Date.now() - pendingWebSend.startedAt > 90000) {
      const existingSt = passiveStateByUrl.get(chatUrl);
      if (!existingSt || !existingSt.activeTurnKey) {
        pendingWebSend = null;
      }
    }

    const trailingResp = findTrailingResponseAfterUser(lastUserNode, snap);
    if (generating && postInteractionGraceUntil > 0) {
      postInteractionGraceUntil = 0;
    }
    const nearBottomNow = isConversationNearBottom(trailingResp || lastUserNode);
    const preDetectedInteraction = (lastUserNode && nearBottomNow)
      ? inspectTurnInteractiveRequest(trailingResp, lastUserNode, { expandDetails: false })
      : null;

    let st = passiveStateByUrl.get(chatUrl);
    if (!st) {
      const matchesPending = Boolean(
        pendingWebSend && (pendingWebSend.originChatUrl === "" || pendingWebSend.originChatUrl === chatUrl)
      );
      if (matchesPending || generating || preDetectedInteraction) {
        st = {
          baselineUserNode: null,
          baselineAssistantNode: null,
          baselineTailSig: "",
          lastDeliveredSig: "",
          activeTurnKey: (pendingWebSend && pendingWebSend.turnKey) || ("web-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8)),
          turnUserText: (pendingWebSend && pendingWebSend.userText) || "",
          lastProgressAt: 0,
          lastProgressSig: "",
          lastInteractionFp: "",
          lastRealActivityAt: Date.now(),
          settleSig: "",
          settleCount: 0,
          settleStartedAt: 0,
          emptyIdleSince: 0,
          lastConfirmationAt: 0,
          confirmationSnapshotText: "",
          sawMcpActivity: false,
        };
        passiveStateByUrl.set(chatUrl, st);
      } else {
        syncPassiveBaselineToCurrentDom(chatUrl);
        if (barState.context && barState.context.boundSessionId) {
          reconcileMissedBoundTailTurnIfNeeded(chatUrl, barState.context);
        }
        return;
      }
    }

    if (!st.activeTurnKey) {
      const currentUserText = lastUserNode ? userQueryText(lastUserNode) : "";
      const currentRespText = trailingResp ? markdown(trailingResp) : "";
      const currentPairSig = (currentUserText && currentRespText) ? (currentUserText + SIG_SEP + currentRespText) : "";
      const pendingForThisChat = Boolean(
        pendingWebSend && (pendingWebSend.originChatUrl === chatUrl || pendingWebSend.originChatUrl === "")
      );

      if (!generating && !pendingForThisChat && !preDetectedInteraction) {
        if (currentPairSig && (currentPairSig === st.baselineTailSig || currentPairSig === st.lastDeliveredSig)) {
          st.baselineUserNode = lastUserNode;
          st.baselineAssistantNode = trailingResp;
          if (barState.context && barState.context.boundSessionId && !reconciledTailByUrl.has(chatUrl)) {
            reconcileMissedBoundTailTurnIfNeeded(chatUrl, barState.context);
          }
          return;
        }
        if (!nearBottomNow) return;
        const knownCtxSig = (barState.context && barState.context.lastUserText && barState.context.lastAssistantText)
          ? (barState.context.lastUserText + SIG_SEP + barState.context.lastAssistantText)
          : "";
        if (currentPairSig && (currentPairSig === knownCtxSig || currentRespText === barState.context?.lastAssistantText)) {
          st.baselineUserNode = lastUserNode;
          st.baselineAssistantNode = trailingResp;
          st.baselineTailSig = currentPairSig;
          return;
        }
      }

      const hasNewTailDom = Boolean(
        lastUserNode &&
        lastUserNode !== st.baselineUserNode &&
        nearBottomNow
      );
      if (generating || preDetectedInteraction || (pendingForThisChat && (lastUserNode !== st.baselineUserNode || !st.baselineUserNode)) || hasNewTailDom) {
        st.activeTurnKey = (pendingForThisChat && pendingWebSend.turnKey)
          || ("web-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8));
        st.turnUserText = (pendingForThisChat && pendingWebSend.userText)
          || resolveLogicalUserTextFromSnap(snap, currentUserText);
        st.lastProgressAt = 0;
        st.lastProgressSig = "";
        st.lastInteractionFp = "";
        st.lastRealActivityAt = Date.now();
        st.settleSig = "";
        st.settleCount = 0;
        st.settleStartedAt = 0;
        st.emptyIdleSince = 0;
        st.lastConfirmationAt = 0;
        st.confirmationSnapshotText = "";
        st.sawMcpActivity = false;
      } else {
        return;
      }
    }

    const currentDomUserText = (lastUserNode ? userQueryText(lastUserNode) : "")
      || (pendingWebSend ? pendingWebSend.userText : "");
    if (!st.turnUserText && currentDomUserText) {
      st.turnUserText = resolveLogicalUserTextFromSnap(snap, currentDomUserText);
    }
    const userText = st.turnUserText || currentDomUserText;
    const detectedModel = detectCurrentPageModel();
    const ctx = barState.context;
    const effectiveCwd = (ctx && ctx.cwd) || barState.lastInjectedCwd || "";
    const effectiveMode = (ctx && ctx.boundSessionId && ctx.mode) ? ctx.mode : detectCurrentPageMode();

    let detectedReq = null;
    if (lastUserNode) {
      const canAutoMcpInPassive = Boolean(
        effectiveMode === "task" &&
        ((ctx && ctx.boundSessionId) || isAgentRoute())
      );
      if (canAutoMcpInPassive && preDetectedInteraction && preDetectedInteraction.interaction.subkind === "mcp_tool" && preDetectedInteraction.confirmButton) {
        const attempts = autoClickCountByButton.get(preDetectedInteraction.confirmButton) || 0;
        if (attempts < 2) {
          detectedReq = preDetectedInteraction;
        }
      }
      if (!detectedReq) {
        detectedReq = inspectTurnInteractiveRequest(trailingResp, lastUserNode, { expandDetails: true });
      }
    }

    const responseText = trailingResp ? markdown(trailingResp) : "";
    const thinkingText = trailingResp ? thoughts(trailingResp) : "";
    const handlePassiveControlResponse = res => {
      if (res && res.mcpBusy) {
        st.sawMcpActivity = true;
        st.lastRealActivityAt = Date.now();
      }
      if (barState.context && res && (res.mode === "task" || res.mode === "chat")) {
        barState.context.mode = res.mode;
      }
    };

    if (detectedReq) {
      st.settleCount = 0;
      st.settleSig = "";
      st.settleStartedAt = 0;
      st.emptyIdleSince = 0;
      st.lastConfirmationAt = Date.now();
      st.confirmationSnapshotText = responseText;
      if (detectedReq.interaction.subkind === "mcp_tool") {
        st.sawMcpActivity = true;
      }

      const canAutoApprovePassiveMcp = Boolean(
        effectiveMode === "task" &&
        ((ctx && ctx.boundSessionId) || isAgentRoute()) &&
        detectedReq.interaction.subkind === "mcp_tool" &&
        detectedReq.confirmButton &&
        (autoClickCountByButton.get(detectedReq.confirmButton) || 0) < 2
      );
      if (canAutoApprovePassiveMcp) {
        const lastClicked = clickedApprovalAt.get(detectedReq.confirmButton) || 0;
        if (Date.now() - lastClicked > 1500) {
          clickedApprovalAt.set(detectedReq.confirmButton, Date.now());
          autoClickCountByButton.set(detectedReq.confirmButton, (autoClickCountByButton.get(detectedReq.confirmButton) || 0) + 1);
          pendingApprovedMcpHint = {
            ...(detectedReq.interaction.toolName ? { toolName: detectedReq.interaction.toolName } : {}),
            ...(detectedReq.interaction.argumentSummary ? { argumentSummary: detectedReq.interaction.argumentSummary } : {}),
          };
          postInteractionGraceUntil = Math.max(postInteractionGraceUntil, Date.now() + 4500);
          realisticClick(detectedReq.confirmButton);
        }
        if (userText && (pendingApprovedMcpHint || st.lastInteractionFp)) {
          const approvedToSend = pendingApprovedMcpHint;
          pendingApprovedMcpHint = null;
          st.lastInteractionFp = "";
          st.lastProgressAt = Date.now();
          chrome.runtime.sendMessage({
            type: "PASSIVE_TURN",
            turn: {
              chatUrl,
              userText,
              thinkingText,
              responseText,
              phase: "progress",
              turnKey: st.activeTurnKey,
              liveObserved: true,
              cwd: effectiveCwd,
              mode: effectiveMode,
              interaction: null,
              ...(approvedToSend ? { approvedMcp: approvedToSend } : {}),
              ...(detectedModel ? { model: detectedModel.value, modelLabel: detectedModel.label } : {}),
            },
          }).then(handlePassiveControlResponse).catch(() => {});
        }
        return;
      }

      if (!userText || passivePending) return;
      const now = Date.now();
      const waitSig = userText + SIG_SEP + thinkingText + SIG_SEP + responseText + SIG_SEP +
        detectedReq.interaction.fingerprint + SIG_SEP + (detectedReq.interaction.argumentSummary || "");
      const sigChanged = waitSig !== st.lastProgressSig || st.lastInteractionFp !== detectedReq.interaction.fingerprint;
      if (sigChanged) st.lastRealActivityAt = now;
      const keepaliveDue = Boolean(
        !st.lastProgressAt ||
        (now - st.lastProgressAt >= 10000 && now - (st.lastRealActivityAt || now) < 3600000)
      );
      if (sigChanged || Boolean(pendingApprovedMcpHint) || keepaliveDue) {
        const approvedToSend = pendingApprovedMcpHint;
        pendingApprovedMcpHint = null;
        st.lastProgressSig = waitSig;
        st.lastInteractionFp = detectedReq.interaction.fingerprint;
        st.lastProgressAt = now;
        passivePending = true;
        chrome.runtime.sendMessage({
          type: "PASSIVE_TURN",
          turn: {
            chatUrl,
            userText,
            thinkingText,
            responseText,
            phase: "progress",
            turnKey: st.activeTurnKey,
            liveObserved: true,
            cwd: effectiveCwd,
            mode: effectiveMode,
            interaction: detectedReq.interaction,
            ...(approvedToSend ? { approvedMcp: approvedToSend } : {}),
            ...(detectedModel ? { model: detectedModel.value, modelLabel: detectedModel.label } : {}),
          },
        }).then(handlePassiveControlResponse).catch(() => {}).finally(() => { passivePending = false; });
      }
      return;
    }

    const hadActiveInteraction = Boolean(st.lastInteractionFp);
    const standaloneConfirmationIdle = Boolean(responseText && STANDALONE_MCP_CONFIRMATION_CARD_RE.test(responseText.trim()));
    if (hadActiveInteraction) {
      st.lastInteractionFp = "";
      st.lastConfirmationAt = Date.now();
      st.confirmationSnapshotText = responseText;
      if (!generating && userText && responseText && !standaloneConfirmationIdle) {
        const approvedToSend = pendingApprovedMcpHint;
        pendingApprovedMcpHint = null;
        st.lastProgressAt = Date.now();
        chrome.runtime.sendMessage({
          type: "PASSIVE_TURN",
          turn: {
            chatUrl,
            userText,
            thinkingText,
            responseText,
            phase: "progress",
            turnKey: st.activeTurnKey,
            liveObserved: true,
            cwd: effectiveCwd,
            mode: effectiveMode,
            interaction: null,
            ...(approvedToSend ? { approvedMcp: approvedToSend } : {}),
            ...(detectedModel ? { model: detectedModel.value, modelLabel: detectedModel.label } : {}),
          },
        }).then(handlePassiveControlResponse).catch(() => {});
      }
    }

    if (generating) {
      st.settleCount = 0;
      st.settleSig = "";
      st.settleStartedAt = 0;
      st.emptyIdleSince = 0;
      if (!userText || passivePending) return;
      const now = Date.now();
      const progSig = userText + SIG_SEP + thinkingText + SIG_SEP + responseText + SIG_SEP + "gen";
      const sigChanged = progSig !== st.lastProgressSig && (!st.lastProgressAt || now - st.lastProgressAt >= 320);
      if (sigChanged) st.lastRealActivityAt = now;
      const keepaliveDue = Boolean(
        st.lastProgressAt &&
        now - st.lastProgressAt >= 10000 &&
        now - (st.lastRealActivityAt || now) < 3600000
      );
      if (hadActiveInteraction || Boolean(pendingApprovedMcpHint) || sigChanged || keepaliveDue) {
        const approvedToSend = pendingApprovedMcpHint;
        pendingApprovedMcpHint = null;
        st.lastProgressSig = progSig;
        st.lastProgressAt = now;
        passivePending = true;
        chrome.runtime.sendMessage({
          type: "PASSIVE_TURN",
          turn: {
            chatUrl,
            userText,
            thinkingText,
            responseText,
            phase: "progress",
            turnKey: st.activeTurnKey,
            liveObserved: true,
            cwd: effectiveCwd,
            mode: effectiveMode,
            interaction: null,
            ...(approvedToSend ? { approvedMcp: approvedToSend } : {}),
            ...(detectedModel ? { model: detectedModel.value, modelLabel: detectedModel.label } : {}),
          },
        }).then(handlePassiveControlResponse).catch(() => {}).finally(() => { passivePending = false; });
      }
      return;
    }

    if (!userText || !responseText || standaloneConfirmationIdle) {
      if (!st.emptyIdleSince) st.emptyIdleSince = Date.now();
      const idleElapsed = Date.now() - st.emptyIdleSince;
      if ((!pendingWebSend || Date.now() - pendingWebSend.startedAt > 6500) && idleElapsed > 6500) {
        if (st.lastProgressAt > 0 && userText) {
          if (passivePending) return;
          const cancelledKey = st.activeTurnKey;
          const cancelDomSig = ((currentDomUserText || userText) && responseText)
            ? ((currentDomUserText || userText) + SIG_SEP + responseText)
            : "";
          const cancelReason = standaloneConfirmationIdle
            ? "网页端已取消或未确认 MCP 工具调用"
            : "网页端已停止生成";
          passivePending = true;
          chrome.runtime.sendMessage({
            type: "PASSIVE_TURN",
            turn: {
              chatUrl,
              userText,
              thinkingText,
              responseText: standaloneConfirmationIdle ? "" : responseText,
              phase: "cancelled",
              cancelReason,
              turnKey: cancelledKey,
              liveObserved: true,
              cwd: effectiveCwd,
              mode: effectiveMode,
              ...(detectedModel ? { model: detectedModel.value, modelLabel: detectedModel.label } : {}),
            },
          }).then(res => {
            if (res && res.deferCompletion) {
              st.sawMcpActivity = true;
              st.lastRealActivityAt = Date.now();
              st.emptyIdleSince = Date.now();
              return;
            }
            if (st.activeTurnKey === cancelledKey) {
              st.activeTurnKey = "";
              st.turnUserText = "";
              st.settleCount = 0;
              st.settleSig = "";
              st.settleStartedAt = 0;
              st.emptyIdleSince = 0;
              st.lastProgressAt = 0;
              st.lastProgressSig = "";
              st.lastInteractionFp = "";
              st.sawMcpActivity = false;
              st.baselineUserNode = lastUserNode;
              st.baselineAssistantNode = trailingResp;
              if (cancelDomSig) {
                st.baselineTailSig = cancelDomSig;
                st.lastDeliveredSig = cancelDomSig;
              }
              if (pendingWebSend && (pendingWebSend.turnKey === cancelledKey || pendingWebSend.userText === userText)) {
                pendingWebSend = null;
              }
            }
          }).catch(() => {}).finally(() => { passivePending = false; });
          return;
        }
        st.activeTurnKey = "";
        st.turnUserText = "";
        st.settleCount = 0;
        st.settleSig = "";
        st.settleStartedAt = 0;
        st.emptyIdleSince = 0;
        st.lastProgressAt = 0;
        st.lastProgressSig = "";
        st.lastInteractionFp = "";
        st.sawMcpActivity = false;
        st.baselineUserNode = lastUserNode;
        st.baselineAssistantNode = trailingResp;
        if (pendingWebSend && Date.now() - pendingWebSend.startedAt > 6500) pendingWebSend = null;
      }
      return;
    }
    st.emptyIdleSince = 0;

    const inPostApprovalGrace = (
      (st.lastConfirmationAt > 0 && (Date.now() - st.lastConfirmationAt < 4000)) ||
      Date.now() < postInteractionGraceUntil
    ) && responseText === st.confirmationSnapshotText;
    if (inPostApprovalGrace) {
      st.settleCount = 0;
      st.settleSig = "";
      st.settleStartedAt = 0;
      return;
    }

    const compSig = userText + SIG_SEP + thinkingText + SIG_SEP + responseText;
    if (compSig === st.settleSig) st.settleCount++;
    else { st.settleSig = compSig; st.settleCount = 1; st.settleStartedAt = Date.now(); }
    if (st.settleCount < 2 || passivePending) return;
    const hasMcpContext = Boolean(
      st.sawMcpActivity ||
      (ctx && Array.isArray(ctx.resolvedMcps) && ctx.resolvedMcps.length > 0)
    );
    if (hasMcpContext && st.settleStartedAt > 0 && (Date.now() - st.settleStartedAt < 1500)) {
      return;
    }

    const completedKey = st.activeTurnKey;
    const deliveredDomSig = (currentDomUserText || userText) + SIG_SEP + responseText;
    if (!completedKey) return;
    const approvedToSend = pendingApprovedMcpHint;
    pendingApprovedMcpHint = null;
    passivePending = true;
    chrome.runtime.sendMessage({
      type: "PASSIVE_TURN",
      turn: {
        chatUrl,
        userText,
        thinkingText,
        responseText,
        phase: "completed",
        turnKey: completedKey,
        liveObserved: true,
        cwd: effectiveCwd,
        mode: effectiveMode,
        ...(approvedToSend ? { approvedMcp: approvedToSend } : {}),
        ...(detectedModel ? { model: detectedModel.value, modelLabel: detectedModel.label } : {}),
      },
    }).then(res => {
      if (res && res.deferCompletion) {
        st.sawMcpActivity = true;
        st.settleCount = 0;
        st.settleSig = "";
        st.settleStartedAt = 0;
        return;
      }
      if (st.activeTurnKey === completedKey) {
        st.activeTurnKey = "";
        st.turnUserText = "";
        st.settleCount = 0;
        st.settleSig = "";
        st.settleStartedAt = 0;
        st.lastProgressSig = "";
        st.lastInteractionFp = "";
        st.sawMcpActivity = false;
        st.baselineUserNode = lastUserNode;
        st.baselineAssistantNode = trailingResp;
        st.baselineTailSig = deliveredDomSig;
        st.lastDeliveredSig = deliveredDomSig;
        reconciledTailByUrl.add(chatUrl);
        if (pendingWebSend && (pendingWebSend.turnKey === completedKey || pendingWebSend.userText === userText)) {
          pendingWebSend = null;
        }
      }
      void refreshOrbisBarContext(true);
    }).catch(() => {
      st.settleCount = 0;
      st.settleSig = "";
      st.settleStartedAt = 0;
    }).finally(() => { passivePending = false; });
  }

  const SVG_NS = "http" + "://www.w3.org/2000/svg";
  const M3_ICON_PATHS = {
    folder: "M160-160q-33 0-56.5-23.5T80-240v-480q0-33 23.5-56.5T160-800h240l80 80h320q33 0 56.5 23.5T880-640v400q0 33-23.5 56.5T800-160H160Zm0-80h640v-400H447l-80-80H160v480Zm0 0v-480 480Z",
    add: "M440-440H200v-80h240v-240h80v240h240v80H520v240h-80v-240Z",
    drive_file_move: "M160-160q-33 0-56.5-23.5T80-240v-480q0-33 23.5-56.5T160-800h240l80 80h320q33 0 56.5 23.5T880-640v400q0 33-23.5 56.5T800-160H160Zm0-80h640v-400H447l-80-80H160v480Zm320-120 160-160-160-160-56 56 64 64H320v80h168l-64 64 56 56ZM160-240v-480 480Z",
    apps: "M120-520v-320h320v320H120Zm0 400v-320h320v320H120Zm400-400v-320h320v320H520Zm0 400v-320h320v320H520ZM200-600h160v-160H200v160Zm400 0h160v-160H600v160Zm0 400h160v-160H600v160Zm-400 0h160v-160H200v160Z",
    computer: "M80-160v-80h800v80H80Zm80-120q-33 0-56.5-23.5T80-360v-400q0-33 23.5-56.5T160-840h640q33 0 56.5 23.5T880-760v400q0 33-23.5 56.5T800-280H160Zm0-80h640v-400H160v400Zm0 0v-400 400Z",
    chevron_down: "M480-344 240-584l56-56 184 184 184-184 56 56-240 240Z",
    chevron_right: "M504-480 320-664l56-56 240 240-240 240-56-56 184-184Z",
    check: "M382-240 154-468l57-57 171 171 367-367 57 57-424 424Z",
    refresh: "M480-160q-134 0-227-93t-93-227q0-134 93-227t227-93q69 0 132 28.5T720-690v-110h80v280H520v-80h168q-32-56-87.5-88T480-720q-100 0-170 70t-70 170q0 100 70 170t170 70q77 0 139-44t87-116h84q-28 106-114 173t-196 67Z",
    close: "m256-200-56-56 224-224-224-224 56-56 224 224 224-224 56 56-224 224 224 224-56 56-224-224-224 224Z",
    arrow_upward: "M440-160v-487L216-423l-56-57 320-320 320 320-56 57-224-224v487h-80Z",
    search: "M784-120 532-372q-30 24-69 38t-83 14q-109 0-184.5-75.5T120-580q0-109 75.5-184.5T380-840q109 0 184.5 75.5T640-580q0 44-14 83t-38 69l252 252-56 56ZM380-400q75 0 127.5-52.5T560-580q0-75-52.5-127.5T380-760q-75 0-127.5 52.5T200-580q0 75 52.5 127.5T380-400Z",
    bolt: "m280-80 160-300-320-40 480-460h80L520-580l320 40L360-80h-80Z",
    chat: "M240-400h320v-80H240v80Zm0-120h480v-80H240v80Zm0-120h480v-80H240v80ZM80-80v-720q0-33 23.5-56.5T160-880h640q33 0 56.5 23.5T880-800v480q0 33-23.5 56.5T800-240H240L80-80Zm126-240h594v-480H160v525l46-45Zm-46 0v-480 480Z",
    archive: "M200-120q-33 0-56.5-23.5T120-200v-499q0-14 4.5-27t13.5-24l50-61q11-14 27.5-21.5T250-840h460q18 0 34.5 7.5T772-811l50 61q9 11 13.5 24t4.5 27v499q0 33-23.5 56.5T760-120H200Zm16-600h528l-34-40H250l-34 40Zm-16 520h560v-440H200v440Zm280-120 160-160-56-56-64 62v-166h-80v166l-64-62-56 56 160 160Z",
  };

  function createM3Icon(name, size = 18) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 -960 960 960");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("aria-hidden", "true");
    svg.style.cssText = "display:inline-block;flex-shrink:0;vertical-align:middle;fill:currentColor;pointer-events:none;";
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", M3_ICON_PATHS[name] || M3_ICON_PATHS.folder);
    svg.appendChild(p);
    return svg;
  }

  function isBridgeSuperseded() {
    if (disposed) return true;
    try {
      if (document.documentElement && document.documentElement.getAttribute("data-orbis-bridge-epoch") !== BRIDGE_EPOCH) {
        if (window.__orbisGeminiWebBridge && typeof window.__orbisGeminiWebBridge.dispose === "function") {
          window.__orbisGeminiWebBridge.dispose(true);
        } else {
          disposed = true;
        }
        return true;
      }
    } catch (_) {}
    return false;
  }

  const barState = {
    online: false,
    context: null,
    mcpMenuOpen: false,
    statusHint: "",
    refreshingMcps: false,
    autoAttachWebSend: true,
    injectingDirectSend: false,
    lastInjectedCwd: "",
    lastFetchedUrl: "",
    lastFetchedAt: 0,
    sampledFont: "",
    sampledColor: "",
    sampledBtnHeight: 36,
    inlineMode: true,
    handoffNotice: null,
  };
  const modalState = {
    open: false,
    intent: "bind-current",
    target: null,
    pathInput: "",
    filterQuery: "",
    browse: null,
    browseLoading: false,
    browseError: "",
  };
  const sidebarState = {
    sectionOpen: (() => {
      try { return localStorage.getItem("orbis_gemini_sidebar_sec_v3") !== "0"; } catch (_) { return true; }
    })(),
    folderOverrides: (() => {
      try {
        const raw = localStorage.getItem("orbis_gemini_folder_overrides_v3");
        const obj = raw ? JSON.parse(raw) : null;
        return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
      } catch (_) { return {}; }
    })(),
    expandedAllFolders: new Set(),
  };
  let barHost = null;
  let barShadow = null;
  let menuHost = null;
  let menuShadow = null;
  let mcpTriggerRectGetter = null;
  let sidebarHost = null;
  let sidebarShadow = null;
  let modalHost = null;
  let modalShadow = null;
  let nativeTagStyleEl = null;
  let mutatedSlotEl = null;
  let mutatedSlotOrigDisplay = "";
  let mutatedSlotOrigAlign = "";

  function restoreMutatedSlotStyle() {
    if (mutatedSlotEl) {
      try {
        mutatedSlotEl.style.display = mutatedSlotOrigDisplay;
        mutatedSlotEl.style.alignItems = mutatedSlotOrigAlign;
      } catch (_) {}
      mutatedSlotEl = null;
      mutatedSlotOrigDisplay = "";
      mutatedSlotOrigAlign = "";
    }
  }

  function saveFolderOverrides() {
    try {
      localStorage.setItem("orbis_gemini_folder_overrides_v3", JSON.stringify(sidebarState.folderOverrides));
      localStorage.setItem("orbis_gemini_sidebar_sec_v3", sidebarState.sectionOpen ? "1" : "0");
    } catch (_) {}
  }

  function normalizePathKey(p) {
    return String(p || "").replace(/[\\/]+$/, "").toLowerCase();
  }
  function folderBaseName(p) {
    const clean = String(p || "").replace(/[\\/]+$/, "");
    if (!clean) return "目录";
    const parts = clean.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || clean;
  }
  function parentFolderHint(p) {
    const clean = String(p || "").replace(/[\\/]+$/, "");
    const parts = clean.split(/[\\/]/).filter(Boolean);
    if (parts.length < 2) return "";
    return parts[parts.length - 2] || "";
  }
  function shortPathLabel(fullPath) {
    if (!fullPath) return "";
    const parts = String(fullPath).split(/[\\/]/).filter(Boolean);
    if (parts.length <= 2) return fullPath;
    return parts[0] + (fullPath.includes("\\") ? "\\…\\" : "/…/") + parts.slice(-2).join(fullPath.includes("\\") ? "\\" : "/");
  }

  function isDarkPage() {
    const probeEl = document.querySelector("bard-sidenav, mat-sidenav, main") || document.body;
    for (const el of [document.body, probeEl]) {
      if (!el) continue;
      const bg = getComputedStyle(el).backgroundColor || "";
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?/.exec(bg);
      if (m && (m[4] === undefined || Number(m[4]) > 0.2)) {
        const lum = (Number(m[1]) * 299 + Number(m[2]) * 587 + Number(m[3]) * 114) / 1000;
        return lum < 128;
      }
    }
    return Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  }

  function sampleNativeFontFamily(el) {
    try {
      const target = el || document.body;
      const ff = target ? getComputedStyle(target).fontFamily : "";
      if (ff && ff.trim()) return ff;
    } catch (_) {}
    return "'Google Sans Flex', 'Google Sans', Roboto, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  }

  function findComposerCardRoot(composer) {
    if (!composer || composer.ownerDocument !== document || composer.getRootNode() !== document) return null;
    let best = composerContainer(composer);
    if (!best || best === document.body || !visible(best)) return null;
    let cur = composer.parentElement;
    for (let depth = 0; cur && depth < 8; depth++, cur = cur.parentElement) {
      if (cur === document.body || cur.tagName === "MAIN" || cur.tagName === "MAT-SIDENAV-CONTENT" || cur.classList?.contains("route-island-host")) {
        break;
      }
      const r = cur.getBoundingClientRect();
      if (r.width >= 240 && r.width <= 1160 && r.height >= 58 && r.height <= 480) {
        const cs = getComputedStyle(cur);
        const rad = parseFloat(cs.borderRadius || "0") || 0;
        if (rad >= 14 || cur.matches?.('form, .input-area-container, .input-area, .text-input-field, [data-test-id*="composer"]')) {
          best = cur;
        }
      }
    }
    return best;
  }

  function lowestCommonAncestorWithin(a, b, boundary) {
    if (!a || !b) return null;
    const ancestorsA = new Set();
    let cur = a;
    while (cur) {
      ancestorsA.add(cur);
      if (cur === boundary) break;
      cur = cur.parentElement;
    }
    cur = b;
    while (cur) {
      if (ancestorsA.has(cur)) return cur;
      if (cur === boundary) break;
      cur = cur.parentElement;
    }
    return null;
  }

  function findComposerToolbarMount() {
    if (isCustomizeRoute()) return null;
    const composer = findComposer();
    const card = findComposerCardRoot(composer);
    if (!composer || !card) return null;
    const compRect = composer.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    if (cardRect.width < 220) return null;

    const actionCandidates = Array.from(card.querySelectorAll('button, [role="button"]')).filter(btn => {
      if (!visible(btn)) return false;
      if (btn.closest(ORBIS_OWNED_SELECTOR)) return false;
      if (composer.contains(btn)) return false;
      const r = btn.getBoundingClientRect();
      if (r.width < 20 || r.height < 20 || r.height > 58) return false;
      return r.top >= compRect.top - 14;
    });

    if (actionCandidates.length === 0) return null;

    actionCandidates.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    const midX = cardRect.left + cardRect.width * 0.48;
    const leftBtns = actionCandidates.filter(b => {
      const br = b.getBoundingClientRect();
      return (br.left + br.width / 2) < midX;
    });
    const rightBtns = actionCandidates.filter(b => {
      const br = b.getBoundingClientRect();
      return (br.left + br.width / 2) >= midX;
    });

    const leadBtn = leftBtns.length > 0 ? leftBtns[leftBtns.length - 1] : null;
    const trailBtn = rightBtns.length > 0 ? rightBtns[0] : null;
    const refBtn = leadBtn || trailBtn;

    if (leadBtn && trailBtn) {
      const lca = lowestCommonAncestorWithin(leadBtn, trailBtn, card);
      if (lca) {
        let leadSlot = leadBtn;
        while (leadSlot && leadSlot.parentElement !== lca) leadSlot = leadSlot.parentElement;
        if (leadSlot && !leadSlot.contains(composer) && !leadSlot.contains(trailBtn)) {
          const isInteractiveLeaf = leadSlot.matches?.('button, a, [role="button"]');
          if (!isInteractiveLeaf) {
            return { mode: "slot-append", container: leadSlot, refBtn };
          }
          if (!lca.contains(composer) && lca.getBoundingClientRect().height <= 80) {
            return { mode: "inline", parent: lca, afterChild: leadSlot, refBtn };
          }
        }
      }
    }

    if (refBtn) {
      let cur = refBtn.parentElement;
      for (let i = 0; cur && i < 5 && cur !== card.parentElement; i++, cur = cur.parentElement) {
        if (cur.contains(composer)) break;
        if (cur.matches?.('button, a, [role="button"]')) continue;
        const cs = getComputedStyle(cur);
        const cr = cur.getBoundingClientRect();
        if (cs.display.includes("flex") && !cs.flexDirection.startsWith("column") && cr.height <= 80) {
          let afterChild = null;
          if (leadBtn && cur.contains(leadBtn)) {
            let step = leadBtn;
            while (step && step.parentElement !== cur) step = step.parentElement;
            afterChild = step;
          }
          return { mode: "inline", parent: cur, afterChild, refBtn };
        }
      }
    }

    return null;
  }

  function ensureOrbisBarMounted() {
    if (disposed || isCustomizeRoute()) {
      if (barHost && barHost.parentElement) barHost.parentElement.removeChild(barHost);
      restoreMutatedSlotStyle();
      closeMcpMenu();
      return;
    }
    const target = findComposerToolbarMount();
    if (!target) {
      closeMcpMenu();
      if (barHost && barHost.parentElement) barHost.parentElement.removeChild(barHost);
      restoreMutatedSlotStyle();
      return;
    }
    if (!barHost) {
      barHost = document.createElement("div");
      barHost.id = "orbis-gemini-web-bar-host";
      barShadow = barHost.attachShadow({ mode: "open" });
    }

    if (target.refBtn) {
      const cs = getComputedStyle(target.refBtn);
      const rr = target.refBtn.getBoundingClientRect();
      barState.sampledFont = cs.fontFamily || "";
      barState.sampledColor = cs.color || "";
      if (rr.height >= 28 && rr.height <= 42) {
        barState.sampledBtnHeight = Math.round(rr.height);
      }
    } else {
      barState.sampledFont = sampleNativeFontFamily(document.body);
      barState.sampledBtnHeight = 36;
    }

    if (target.mode === "slot-append" && target.container) {
      barState.inlineMode = true;
      if (mutatedSlotEl && mutatedSlotEl !== target.container) {
        restoreMutatedSlotStyle();
      }
      const slotCs = getComputedStyle(target.container);
      if (!slotCs.display.includes("flex")) {
        if (mutatedSlotEl !== target.container) {
          mutatedSlotEl = target.container;
          mutatedSlotOrigDisplay = target.container.style.display || "";
          mutatedSlotOrigAlign = target.container.style.alignItems || "";
        }
        target.container.style.display = "inline-flex";
        target.container.style.alignItems = "center";
      }
      barHost.style.cssText = "display:inline-flex;align-items:center;flex:0 1 auto;min-width:0;max-width:100%;overflow:hidden;margin-left:4px;vertical-align:middle;z-index:5;";
      if (barHost.parentElement !== target.container || target.container.lastElementChild !== barHost) {
        target.container.appendChild(barHost);
        renderOrbisBar();
      }
      return;
    }

    if (mutatedSlotEl) {
      restoreMutatedSlotStyle();
    }

    if (target.mode === "inline" && target.parent) {
      barState.inlineMode = true;
      const rowCs = getComputedStyle(target.parent);
      let siblingHasFlexGrow = false;
      for (const ch of Array.from(target.parent.children)) {
        if (ch === barHost) continue;
        if ((parseFloat(getComputedStyle(ch).flexGrow || "0") || 0) > 0) {
          siblingHasFlexGrow = true;
          break;
        }
      }
      const needsAutoRight = !siblingHasFlexGrow && rowCs.justifyContent.includes("space-between");
      barHost.style.cssText = [
        "display:inline-flex",
        "align-items:center",
        "flex:0 1 auto",
        "min-width:0",
        "margin-left:4px",
        "margin-right:" + (needsAutoRight ? "auto" : "2px"),
        "vertical-align:middle",
        "z-index:5",
      ].join(";");

      const desiredNext = target.afterChild ? target.afterChild.nextSibling : target.parent.firstChild;
      if (barHost.parentElement !== target.parent || (desiredNext !== barHost && barHost.previousSibling !== target.afterChild)) {
        target.parent.insertBefore(barHost, desiredNext);
        renderOrbisBar();
      }
    }
  }

  function ensureMenuMounted() {
    if (disposed || isBridgeSuperseded()) return;
    if (!menuHost) {
      menuHost = document.createElement("div");
      menuHost.id = "orbis-gemini-web-menu-host";
      menuHost.style.cssText = "position:fixed;inset:0;z-index:2147483500;pointer-events:none;display:none;";
      menuShadow = menuHost.attachShadow({ mode: "open" });
    }
    if (!menuHost.parentElement && document.body) {
      document.body.appendChild(menuHost);
    }
  }

  function closeMcpMenu() {
    if (!barState.mcpMenuOpen && (!menuHost || menuHost.style.display === "none")) return;
    barState.mcpMenuOpen = false;
    if (menuHost) menuHost.style.display = "none";
    if (menuShadow) menuShadow.innerHTML = "";
  }

  async function refreshOrbisBarContext(force = false) {
    if (isBridgeSuperseded() || isCustomizeRoute()) return;
    const url = currentChatUrl() || location.href.split("#")[0];
    if (!force && url === barState.lastFetchedUrl && Date.now() - barState.lastFetchedAt < 4000) return;
    barState.lastFetchedUrl = url;
    barState.lastFetchedAt = Date.now();
    const res = await chrome.runtime.sendMessage({ type: "GET_ORBIS_CONTEXT", chatUrl: url }).catch(() => null);
    if (disposed || isBridgeSuperseded()) return;
    if (res && res.ok && res.context) {
      barState.online = true;
      barState.context = res.context;
      if (Array.isArray(res.context.availableMcps)) {
        for (const m of res.context.availableMcps) discoveredMcps.add(m);
      }
      syncPageModelToHostIfNeeded();
      const activeChat = currentChatUrl();
      if (activeChat) {
        reconcileMissedBoundTailTurnIfNeeded(activeChat, res.context);
      }
    } else {
      barState.online = false;
    }
    ensureOrbisBarMounted();
    renderOrbisBar();
    if (barState.mcpMenuOpen) renderMcpMenuPortal();
    renderOrbisSidebar();
    decorateNativeSidebarChats();
    if (modalState.open) renderOrbisModal();
  }

  async function applyContextUpdate(partialUpdate) {
    const url = currentChatUrl() || location.href.split("#")[0];
    const incoming = partialUpdate || {};
    const explicitMode = incoming.mode === "task" || incoming.mode === "chat" ? incoming.mode : undefined;
    const isUnboundContext = !barState.context || !barState.context.boundSessionId;
    let inferredMode;
    if (explicitMode) {
      inferredMode = explicitMode;
    } else if (isUnboundContext) {
      if (isAgentRoute()) {
        inferredMode = "task";
      } else {
        const seg = findNativeChatTaskButtons();
        if (seg && (seg.activeMode === "task" || seg.activeMode === "chat")) {
          inferredMode = seg.activeMode;
        }
      }
    }
    const updatePayload = {
      chatUrl: url,
      ...incoming,
    };
    if (inferredMode) updatePayload.mode = inferredMode;
    else delete updatePayload.mode;
    const res = await chrome.runtime.sendMessage({
      type: "SET_ORBIS_CONTEXT",
      update: updatePayload,
    }).catch(() => null);
    if (disposed || isBridgeSuperseded()) return false;
    if (res && res.ok && res.context) {
      barState.online = true;
      barState.context = res.context;
      renderOrbisBar();
      if (barState.mcpMenuOpen) renderMcpMenuPortal();
      renderOrbisSidebar();
      decorateNativeSidebarChats();
      return true;
    }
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

  function ensureModalMounted() {
    if (disposed || isBridgeSuperseded()) return;
    if (!modalHost) {
      modalHost = document.createElement("div");
      modalHost.id = "orbis-gemini-web-modal-host";
      modalHost.style.cssText = "position:fixed;inset:0;z-index:2147483600;display:none;";
      modalShadow = modalHost.attachShadow({ mode: "open" });
    }
    if (!modalHost.parentElement && document.body) {
      document.body.appendChild(modalHost);
    }
  }

  function closeDirectoryModal() {
    modalState.open = false;
    modalState.target = null;
    modalState.filterQuery = "";
    modalState.browseError = "";
    if (modalHost) modalHost.style.display = "none";
  }

  async function loadModalBrowse(targetPath) {
    modalState.browseLoading = true;
    modalState.browseError = "";
    renderOrbisModal();
    const res = await chrome.runtime.sendMessage({ type: "BROWSE_ORBIS_DIR", path: targetPath || "" }).catch(() => null);
    modalState.browseLoading = false;
    if (res && res.ok && res.browse) {
      modalState.browse = res.browse;
      modalState.pathInput = res.browse.path || targetPath || "";
      modalState.filterQuery = "";
      modalState.browseError = "";
    } else {
      modalState.browseError = (res && res.error === "directory_not_found")
        ? "目录不存在，请检查路径"
        : "无法读取本地目录，请确认桌面端处于运行状态";
    }
    renderOrbisModal();
  }

  function openDirectoryModal(opts = {}) {
    if (disposed || isBridgeSuperseded()) return;
    ensureModalMounted();
    const ctx = barState.context;
    const startPath = opts.initialPath || (ctx && (ctx.cwd || ctx.defaultCwd)) || "";
    modalState.open = true;
    modalState.intent = opts.intent || "bind-current";
    modalState.target = opts.target || null;
    modalState.pathInput = startPath;
    modalState.filterQuery = "";
    modalState.browseError = "";
    closeMcpMenu();
    renderOrbisBar();
    if (modalHost) modalHost.style.display = "block";
    void loadModalBrowse(startPath);
  }

  async function confirmModalDirectory(chosenPath) {
    const cleanPath = String(chosenPath || "").trim();
    if (!cleanPath) return;
    const intent = modalState.intent;
    const target = modalState.target;
    if (intent === "new-session") {
      closeDirectoryModal();
      const key = normalizePathKey(cleanPath);
      if (key) {
        sidebarState.sectionOpen = true;
        sidebarState.folderOverrides[key] = true;
        saveFolderOverrides();
      }
      await createNewChatInDirectory(cleanPath);
      return;
    }
    if (intent === "move-session" && target) {
      closeDirectoryModal();
      const key = normalizePathKey(cleanPath);
      if (key) {
        sidebarState.sectionOpen = true;
        sidebarState.folderOverrides[key] = true;
        saveFolderOverrides();
      }
      await assignSessionOrChatToDirectory(target, cleanPath);
      return;
    }
    const ok = await applyContextUpdate({ cwd: cleanPath });
    if (ok) {
      const key = normalizePathKey(cleanPath);
      if (key) {
        sidebarState.sectionOpen = true;
        sidebarState.folderOverrides[key] = true;
        saveFolderOverrides();
      }
      closeDirectoryModal();
      renderOrbisSidebar();
    } else {
      modalState.browseError = "目录无效或无法访问，请重新选择";
      renderOrbisModal();
    }
  }

  function renderOrbisModal() {
    if (!modalShadow || !modalHost || disposed) return;
    if (!modalState.open) {
      modalHost.style.display = "none";
      modalShadow.innerHTML = "";
      return;
    }
    modalHost.style.display = "block";
    const dark = isDarkPage();
    const ctx = barState.context;
    const currentCwd = (ctx && ctx.cwd) || "";
    const fontStack = barState.sampledFont || sampleNativeFontFamily(document.body);
    const titleText = modalState.intent === "new-session"
      ? "选择目录并发起新对话"
      : modalState.intent === "move-session"
        ? ("移动到目录" + (modalState.target && (modalState.target.displayTitle || modalState.target.title) ? (" · " + (modalState.target.displayTitle || modalState.target.title).slice(0, 22)) : ""))
        : "选择工作目录";
    const primaryActionText = modalState.intent === "new-session"
      ? "新建对话"
      : modalState.intent === "move-session"
        ? "移动"
        : "确定";

    modalShadow.innerHTML = "";
    const style = document.createElement("style");
    style.textContent = [
      ":host { all: initial; font-family: " + fontStack + "; }",
      ".backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.38); display: flex; align-items: center; justify-content: center; padding: 16px; }",
      ".dialog { width: min(520px, 94vw); max-height: min(540px, 86vh); display: flex; flex-direction: column; gap: 12px; padding: 20px 24px; border-radius: 24px; background: " + (dark ? "#1e1f20" : "#ffffff") + "; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; box-shadow: " + (dark ? "0 12px 40px rgba(0,0,0,0.56)" : "0 8px 32px rgba(0,0,0,0.16), 0 2px 6px rgba(0,0,0,0.08)") + "; box-sizing: border-box; }",
      ".hdr { display: flex; align-items: center; justify-content: space-between; gap: 8px; }",
      ".title { font-size: 18px; font-weight: 500; letter-spacing: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
      ".close { width: 36px; height: 36px; border-radius: 50%; border: 0; background: transparent; color: " + (dark ? "#c4c7c5" : "#444746") + "; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }",
      ".close:hover { background: " + (dark ? "rgba(255,255,255,0.08)" : "rgba(68,71,70,0.08)") + "; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; }",
      ".row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }",
      ".input-wrap { flex: 1; min-width: 180px; height: 40px; padding: 0 14px; border-radius: 999px; background: " + (dark ? "#282a2c" : "#f0f4f9") + "; display: flex; align-items: center; gap: 8px; box-sizing: border-box; border: 1.5px solid transparent; transition: border-color 0.14s, background 0.14s; }",
      ".input-wrap:focus-within { border-color: " + (dark ? "#a8c7fa" : "#0b57d0") + "; background: " + (dark ? "#131314" : "#ffffff") + "; }",
      ".input-wrap.compact { height: 32px; padding: 0 12px; min-width: 130px; flex: 0 1 180px; }",
      ".input { flex: 1; min-width: 0; border: 0; background: transparent; color: inherit; font: 13px " + fontStack + "; outline: none; }",
      ".btn { height: 36px; padding: 0 16px; border-radius: 999px; border: 0; cursor: pointer; font: 500 13.5px " + fontStack + "; background: " + (dark ? "#282a2c" : "#f0f4f9") + "; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; white-space: nowrap; transition: background 0.14s; }",
      ".btn:hover { background: " + (dark ? "#333538" : "#e1e7ef") + "; }",
      ".btn.primary { background: " + (dark ? "#a8c7fa" : "#0b57d0") + "; color: " + (dark ? "#062e6f" : "#ffffff") + "; }",
      ".btn.primary:hover { filter: brightness(1.05); }",
      ".chip { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 12px; border-radius: 999px; border: 0; background: " + (dark ? "#282a2c" : "#f0f4f9") + "; color: " + (dark ? "#c4c7c5" : "#444746") + "; cursor: pointer; font: 500 12.5px " + fontStack + "; max-width: 210px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
      ".chip:hover { background: " + (dark ? "#333538" : "#e1e7ef") + "; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; }",
      ".chip.active { background: " + (dark ? "#004a77" : "#d3e3fd") + "; color: " + (dark ? "#c2e7ff" : "#041e49") + "; }",
      ".sub { font-size: 12px; color: " + (dark ? "#8e918f" : "#5f6368") + "; }",
      ".err { font-size: 12.5px; color: " + (dark ? "#f28b82" : "#b3261e") + "; padding: 0 4px; }",
      ".list { flex: 1; min-height: 160px; max-height: 260px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; padding-top: 4px; }",
      ".dir-row { display: flex; align-items: center; gap: 10px; height: 38px; padding: 0 10px 0 12px; border-radius: 999px; cursor: pointer; font-size: 13.5px; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; }",
      ".dir-row:hover { background: " + (dark ? "#282a2c" : "#f0f4f9") + "; }",
      ".dir-icon { color: " + (dark ? "#c4c7c5" : "#444746") + "; display: inline-flex; }",
      ".dir-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
      ".pick-btn { height: 26px; padding: 0 12px; border-radius: 999px; border: 0; cursor: pointer; font: 500 12px " + fontStack + "; background: transparent; color: " + (dark ? "#a8c7fa" : "#0b57d0") + "; opacity: 0; transition: opacity 0.12s, background 0.12s; }",
      ".dir-row:hover .pick-btn { opacity: 1; }",
      ".pick-btn:hover { background: " + (dark ? "rgba(168,199,250,0.14)" : "rgba(11,87,208,0.10)") + "; }",
    ].join("\n");
    modalShadow.appendChild(style);

    const backdrop = document.createElement("div");
    backdrop.className = "backdrop";
    backdrop.addEventListener("click", e => {
      if (e.target === backdrop) closeDirectoryModal();
    });

    const dialog = document.createElement("div");
    dialog.className = "dialog";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.addEventListener("keydown", e => {
      e.stopPropagation();
      if (e.key === "Escape") closeDirectoryModal();
    });

    const hdr = document.createElement("div");
    hdr.className = "hdr";
    const titleEl = document.createElement("div");
    titleEl.className = "title";
    titleEl.textContent = titleText;
    const closeBtn = document.createElement("button");
    closeBtn.className = "close";
    closeBtn.type = "button";
    closeBtn.title = "关闭";
    closeBtn.appendChild(createM3Icon("close", 20));
    closeBtn.addEventListener("click", closeDirectoryModal);
    hdr.append(titleEl, closeBtn);
    dialog.appendChild(hdr);

    const recents = (modalState.browse && modalState.browse.recentWorkspaces) || (ctx && ctx.recentWorkspaces) || [];
    if (recents.length > 0) {
      const recentRow = document.createElement("div");
      recentRow.className = "row";
      for (const r of recents.slice(0, 6)) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "chip" + (normalizePathKey(currentCwd) === normalizePathKey(r) ? " active" : "");
        chip.title = r;
        const lbl = document.createElement("span");
        lbl.style.overflow = "hidden";
        lbl.style.textOverflow = "ellipsis";
        lbl.textContent = folderBaseName(r);
        chip.append(createM3Icon("folder", 15), lbl);
        chip.addEventListener("click", () => void confirmModalDirectory(r));
        recentRow.appendChild(chip);
      }
      dialog.appendChild(recentRow);
    }

    const pathRow = document.createElement("div");
    pathRow.className = "row";
    const pathWrap = document.createElement("div");
    pathWrap.className = "input-wrap";
    pathWrap.appendChild(createM3Icon("folder", 17));
    const pathInp = document.createElement("input");
    pathInp.className = "input";
    pathInp.type = "text";
    pathInp.placeholder = "输入本地目录路径…";
    pathInp.value = modalState.pathInput;
    pathInp.addEventListener("input", e => { modalState.pathInput = e.target.value; });
    pathInp.addEventListener("keydown", e => {
      e.stopPropagation();
      if (e.key === "Enter") void loadModalBrowse(modalState.pathInput);
    });
    pathWrap.appendChild(pathInp);
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "btn";
    openBtn.textContent = "打开";
    openBtn.addEventListener("click", () => void loadModalBrowse(modalState.pathInput));
    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "btn primary";
    confirmBtn.textContent = primaryActionText;
    confirmBtn.addEventListener("click", () => {
      const chosen = (modalState.pathInput || (modalState.browse && modalState.browse.path) || "").trim();
      if (chosen) void confirmModalDirectory(chosen);
    });
    pathRow.append(pathWrap, openBtn, confirmBtn);
    dialog.appendChild(pathRow);

    if (modalState.browse && Array.isArray(modalState.browse.roots)) {
      const navRow = document.createElement("div");
      navRow.className = "row";
      for (const rootP of modalState.browse.roots) {
        const rb = document.createElement("button");
        rb.type = "button";
        rb.className = "chip";
        rb.textContent = rootP;
        rb.addEventListener("click", () => void loadModalBrowse(rootP));
        navRow.appendChild(rb);
      }
      if (modalState.browse.parent) {
        const up = document.createElement("button");
        up.type = "button";
        up.className = "chip";
        const upTxt = document.createElement("span");
        upTxt.textContent = "上级";
        up.append(createM3Icon("arrow_upward", 14), upTxt);
        up.addEventListener("click", () => void loadModalBrowse(modalState.browse.parent));
        navRow.appendChild(up);
      }
      const filterWrap = document.createElement("div");
      filterWrap.className = "input-wrap compact";
      filterWrap.style.marginLeft = "auto";
      filterWrap.appendChild(createM3Icon("search", 15));
      const filterInp = document.createElement("input");
      filterInp.className = "input";
      filterInp.placeholder = "筛选文件夹";
      filterInp.value = modalState.filterQuery;
      filterInp.addEventListener("input", e => {
        modalState.filterQuery = e.target.value;
        renderFolderList();
      });
      filterWrap.appendChild(filterInp);
      navRow.appendChild(filterWrap);
      dialog.appendChild(navRow);
    }

    if (modalState.browseError) {
      const err = document.createElement("div");
      err.className = "err";
      err.textContent = modalState.browseError;
      dialog.appendChild(err);
    }

    const listEl = document.createElement("div");
    listEl.className = "list";
    function renderFolderList() {
      listEl.innerHTML = "";
      if (modalState.browseLoading) {
        const ld = document.createElement("div");
        ld.className = "sub";
        ld.style.padding = "10px 12px";
        ld.textContent = "正在加载…";
        listEl.appendChild(ld);
        return;
      }
      const dirs = (modalState.browse && Array.isArray(modalState.browse.directories)) ? modalState.browse.directories : [];
      const q = (modalState.filterQuery || "").trim().toLowerCase();
      const filtered = q ? dirs.filter(d => d.name.toLowerCase().includes(q)) : dirs;
      if (filtered.length === 0) {
        const emp = document.createElement("div");
        emp.className = "sub";
        emp.style.padding = "10px 12px";
        emp.textContent = q ? "没有匹配的文件夹" : "当前目录下没有子文件夹";
        listEl.appendChild(emp);
        return;
      }
      for (const dir of filtered) {
        const row = document.createElement("div");
        row.className = "dir-row";
        row.title = dir.path;
        const ic = document.createElement("span");
        ic.className = "dir-icon";
        ic.appendChild(createM3Icon("folder", 18));
        const nm = document.createElement("span");
        nm.className = "dir-name";
        nm.textContent = dir.name;
        const pick = document.createElement("button");
        pick.type = "button";
        pick.className = "pick-btn";
        pick.textContent = "选择";
        pick.addEventListener("click", e => {
          e.stopPropagation();
          void confirmModalDirectory(dir.path);
        });
        row.addEventListener("click", () => void loadModalBrowse(dir.path));
        row.append(ic, nm, pick);
        listEl.appendChild(row);
      }
    }
    renderFolderList();
    dialog.appendChild(listEl);
    backdrop.appendChild(dialog);
    modalShadow.appendChild(backdrop);
  }

  function collectAllKnownMcps(ctx) {
    const allMcps = [];
    const seenMcp = new Set();
    for (const item of [...(ctx && ctx.availableMcps || []), ...Array.from(discoveredMcps)]) {
      const k = normalizeMcpName(item);
      if (!item || !k || seenMcp.has(k)) continue;
      seenMcp.add(k);
      allMcps.push(item);
    }
    return allMcps;
  }

  function renderMcpMenuPortal() {
    ensureMenuMounted();
    if (!menuHost || !menuShadow || disposed) return;
    if (!barState.mcpMenuOpen) {
      menuHost.style.display = "none";
      menuShadow.innerHTML = "";
      return;
    }
    const rect = mcpTriggerRectGetter ? mcpTriggerRectGetter() : null;
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      closeMcpMenu();
      return;
    }
    menuHost.style.display = "block";
    const dark = isDarkPage();
    const fontStack = barState.sampledFont || sampleNativeFontFamily(document.body);
    const ctx = barState.context;
    const resolvedList = ctx && Array.isArray(ctx.resolvedMcps) ? ctx.resolvedMcps : [];
    const resolvedSet = new Set(resolvedList.map(normalizeMcpName));
    const allMcps = collectAllKnownMcps(ctx);

    const menuWidth = 288;
    const clampedLeft = Math.max(12, Math.min(Math.round(rect.left), window.innerWidth - menuWidth - 12));
    const openUpward = rect.top > 280;
    const posCss = openUpward
      ? ("bottom:" + Math.max(12, Math.round(window.innerHeight - rect.top + 8)) + "px;")
      : ("top:" + Math.round(rect.bottom + 8) + "px;");

    menuShadow.innerHTML = "";
    const style = document.createElement("style");
    style.textContent = [
      ":host { all: initial; font-family: " + fontStack + "; }",
      ".menu { position: fixed; left: " + clampedLeft + "px; " + posCss + " width: " + menuWidth + "px; pointer-events: auto; display: flex; flex-direction: column; gap: 4px; padding: 8px; border-radius: 16px; background: " + (dark ? "#282a2c" : "#f0f4f9") + "; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; box-shadow: " + (dark ? "0 8px 28px rgba(0,0,0,0.48), 0 1px 3px rgba(0,0,0,0.3)" : "0 4px 16px rgba(0,0,0,0.14), 0 1px 3px rgba(0,0,0,0.08)") + "; box-sizing: border-box; }",
      ".hdr { display: flex; align-items: center; justify-content: space-between; padding: 4px 6px 2px 10px; font-size: 12px; font-weight: 500; color: " + (dark ? "#c4c7c5" : "#444746") + "; }",
      ".icon-btn { width: 28px; height: 28px; border-radius: 50%; border: 0; background: transparent; color: inherit; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }",
      ".icon-btn:hover { background: " + (dark ? "rgba(255,255,255,0.08)" : "rgba(68,71,70,0.08)") + "; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; }",
      ".presets { display: flex; gap: 4px; padding: 2px 6px 6px 6px; }",
      ".seg { flex: 1; height: 28px; border-radius: 999px; border: 0; background: " + (dark ? "rgba(255,255,255,0.06)" : "rgba(68,71,70,0.07)") + "; color: " + (dark ? "#c4c7c5" : "#444746") + "; cursor: pointer; font: 500 12px " + fontStack + "; transition: background 0.12s, color 0.12s; }",
      ".seg:hover { background: " + (dark ? "rgba(255,255,255,0.12)" : "rgba(68,71,70,0.12)") + "; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; }",
      ".seg.on { background: " + (dark ? "#004a77" : "#d3e3fd") + "; color: " + (dark ? "#c2e7ff" : "#041e49") + "; }",
      ".item { display: flex; align-items: center; gap: 10px; height: 36px; padding: 0 10px; border-radius: 12px; cursor: pointer; font-size: 13.5px; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; user-select: none; }",
      ".item:hover { background: " + (dark ? "rgba(255,255,255,0.07)" : "rgba(68,71,70,0.07)") + "; }",
      ".item-ic { color: " + (dark ? "#c4c7c5" : "#444746") + "; display: inline-flex; }",
      ".item.on .item-ic { color: " + (dark ? "#a8c7fa" : "#0b57d0") + "; }",
      ".item-lbl { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
      ".item-chk { color: " + (dark ? "#a8c7fa" : "#0b57d0") + "; display: inline-flex; width: 18px; justify-content: center; }",
      ".div { height: 1px; background: " + (dark ? "rgba(255,255,255,0.08)" : "rgba(68,71,70,0.10)") + "; margin: 2px 6px; }",
      ".toggle-row { display: flex; align-items: center; justify-content: space-between; height: 34px; padding: 0 10px; border-radius: 12px; cursor: pointer; font-size: 12.5px; color: " + (dark ? "#c4c7c5" : "#444746") + "; user-select: none; }",
      ".toggle-row:hover { background: " + (dark ? "rgba(255,255,255,0.06)" : "rgba(68,71,70,0.06)") + "; }",
      ".sw { width: 32px; height: 18px; border-radius: 999px; background: " + (dark ? "#444746" : "#c4c7c5") + "; position: relative; transition: background 0.14s; flex-shrink: 0; }",
      ".sw.on { background: " + (dark ? "#a8c7fa" : "#0b57d0") + "; }",
      ".sw::after { content: ''; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: " + (dark ? "#131314" : "#ffffff") + "; transition: transform 0.14s; }",
      ".sw.on::after { transform: translateX(14px); }",
      ".empty { font-size: 12.5px; color: " + (dark ? "#8e918f" : "#5f6368") + "; padding: 8px 10px; line-height: 1.45; }",
    ].join("\n");
    menuShadow.appendChild(style);

    const menu = document.createElement("div");
    menu.className = "menu";
    menu.setAttribute("role", "menu");
    menu.addEventListener("click", e => e.stopPropagation());

    const hdr = document.createElement("div");
    hdr.className = "hdr";
    const hTxt = document.createElement("span");
    hTxt.textContent = barState.refreshingMcps ? "正在同步已连接应用…" : "已连接设备 (MCP)";
    const refBtn = document.createElement("button");
    refBtn.type = "button";
    refBtn.className = "icon-btn";
    refBtn.title = "刷新已连接应用列表";
    refBtn.appendChild(createM3Icon("refresh", 16));
    refBtn.addEventListener("click", async () => {
      if (barState.refreshingMcps) return;
      barState.refreshingMcps = true;
      renderOrbisBar();
      renderMcpMenuPortal();
      const res = await chrome.runtime.sendMessage({ type: "REFRESH_ORBIS_MCPS" }).catch(() => null);
      barState.refreshingMcps = false;
      if (res && res.ok && Array.isArray(res.availableMcps)) {
        for (const m of res.availableMcps) discoveredMcps.add(m);
      }
      await refreshOrbisBarContext(true);
    });
    hdr.append(hTxt, refBtn);
    menu.appendChild(hdr);

    const curSetting = (ctx && ctx.mcpAttachment) || "";
    const presets = document.createElement("div");
    presets.className = "presets";
    const makePreset = (label, val, active) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "seg" + (active ? " on" : "");
      b.textContent = label;
      b.addEventListener("click", () => void applyContextUpdate({ mcpAttachment: val }));
      return b;
    };
    presets.appendChild(makePreset("当前设备", "current", curSetting === "current"));
    if (allMcps.length >= 2) {
      presets.appendChild(makePreset("全部 (" + allMcps.length + ")", "all", curSetting === "all" || (allMcps.length >= 2 && resolvedSet.size === allMcps.length)));
    }
    presets.appendChild(makePreset("不附带", "none", curSetting === "none" || resolvedSet.size === 0));
    menu.appendChild(presets);

    if (allMcps.length === 0) {
      const emp = document.createElement("div");
      emp.className = "empty";
      emp.textContent = "暂未发现自定义设备应用，点击右上角刷新同步。";
      menu.appendChild(emp);
    } else {
      for (const handle of allMcps) {
        const checked = resolvedSet.has(normalizeMcpName(handle));
        const item = document.createElement("div");
        item.className = "item" + (checked ? " on" : "");
        item.setAttribute("role", "menuitemcheckbox");
        item.setAttribute("aria-checked", checked ? "true" : "false");
        const ic = document.createElement("span");
        ic.className = "item-ic";
        ic.appendChild(createM3Icon("computer", 17));
        const lbl = document.createElement("span");
        lbl.className = "item-lbl";
        lbl.textContent = handle;
        const chk = document.createElement("span");
        chk.className = "item-chk";
        if (checked) chk.appendChild(createM3Icon("check", 17));
        item.append(ic, lbl, chk);
        item.addEventListener("click", () => void toggleMcpFromBar(handle));
        menu.appendChild(item);
      }
    }

    const divider = document.createElement("div");
    divider.className = "div";
    menu.appendChild(divider);

    const toggleRow = document.createElement("div");
    toggleRow.className = "toggle-row";
    toggleRow.title = "直接在网页输入框发送消息时，自动附带当前工作目录与所选设备 MCP";
    const tLbl = document.createElement("span");
    tLbl.textContent = "网页发送自动附带";
    const sw = document.createElement("span");
    sw.className = "sw" + (barState.autoAttachWebSend ? " on" : "");
    toggleRow.append(tLbl, sw);
    toggleRow.addEventListener("click", () => {
      barState.autoAttachWebSend = !barState.autoAttachWebSend;
      renderMcpMenuPortal();
    });
    menu.appendChild(toggleRow);

    menuShadow.appendChild(menu);
  }

  function renderOrbisBar() {
    if (!barShadow || disposed) return;
    const dark = isDarkPage();
    const ctx = barState.context;
    const boundCwd = ctx && ctx.cwd ? ctx.cwd : "";
    const resolvedList = ctx && Array.isArray(ctx.resolvedMcps) ? ctx.resolvedMcps : [];
    const fontStack = barState.sampledFont || sampleNativeFontFamily(document.body);
    const btnH = Math.max(32, Math.min(38, barState.sampledBtnHeight || 36));
    const restColor = barState.sampledColor || (dark ? "#c4c7c5" : "#444746");

    barShadow.innerHTML = "";
    const style = document.createElement("style");
    style.textContent = [
      ":host { all: initial; display: inline-flex; align-items: center; font-family: " + fontStack + "; }",
      ".toolbar { display: inline-flex; align-items: center; gap: 2px; height: " + btnH + "px; min-width: 0; max-width: 100%; box-sizing: border-box; }",
      ".action-btn { display: inline-flex; align-items: center; gap: 6px; height: " + btnH + "px; padding: 0 11px; border-radius: 999px; border: 0; background: transparent; color: " + restColor + "; cursor: pointer; font: 500 13.5px " + fontStack + "; letter-spacing: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 0 1 auto; min-width: 0; transition: background 0.14s, color 0.14s; user-select: none; }",
      ".action-btn:hover { background: " + (dark ? "rgba(196,199,197,0.09)" : "rgba(68,71,70,0.08)") + "; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; }",
      ".action-btn.selected { background: " + (dark ? "rgba(0,74,119,0.46)" : "#e8f0fe") + "; color: " + (dark ? "#c2e7ff" : "#0b57d0") + "; }",
      ".action-btn.selected:hover { background: " + (dark ? "rgba(0,74,119,0.66)" : "#d3e3fd") + "; color: " + (dark ? "#d8f0ff" : "#041e49") + "; }",
      ".action-btn.update { background: " + (dark ? "rgba(122,79,10,0.48)" : "#fef3c7") + "; color: " + (dark ? "#fcd34d" : "#92400e") + "; }",
      ".action-btn.update:hover { background: " + (dark ? "rgba(146,96,14,0.68)" : "#fde68a") + "; color: " + (dark ? "#fef08a" : "#78350f") + "; }",
      ".action-btn.open { background: " + (dark ? "rgba(196,199,197,0.14)" : "rgba(68,71,70,0.12)") + "; }",
      ".lbl { max-width: clamp(56px, 12vw, 140px); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
      ".caret { opacity: 0.72; display: inline-flex; margin-left: -2px; }",
    ].join("\n");
    barShadow.appendChild(style);

    const toolbar = document.createElement("div");
    toolbar.className = "toolbar";

    const cwdBtn = document.createElement("button");
    cwdBtn.type = "button";
    cwdBtn.setAttribute("data-orbis-action", "cwd");
    cwdBtn.className = "action-btn" + (boundCwd ? " selected" : "");
    cwdBtn.title = boundCwd ? ("工作目录: " + boundCwd) : "选择工作目录";
    cwdBtn.setAttribute("aria-label", cwdBtn.title);
    const cwdLbl = document.createElement("span");
    cwdLbl.className = "lbl";
    cwdLbl.textContent = boundCwd ? folderBaseName(boundCwd) : "目录";
    cwdBtn.append(createM3Icon("folder", 18), cwdLbl);
    cwdBtn.addEventListener("click", e => {
      e.stopPropagation();
      openDirectoryModal({ intent: "bind-current", initialPath: boundCwd || (ctx && ctx.defaultCwd) || "" });
    });
    toolbar.appendChild(cwdBtn);

    let mcpText = "MCP";
    if (barState.statusHint) {
      mcpText = barState.statusHint;
    } else if (barState.injectingDirectSend) {
      mcpText = "挂载中…";
    } else if (resolvedList.length === 1) {
      mcpText = resolvedList[0];
    } else if (resolvedList.length > 1) {
      mcpText = "MCP · " + resolvedList.length;
    } else if (barState.refreshingMcps) {
      mcpText = "同步中…";
    }
    const mcpBtn = document.createElement("button");
    mcpBtn.type = "button";
    mcpBtn.setAttribute("data-orbis-action", "mcp");
    mcpBtn.className = "action-btn" + (resolvedList.length > 0 ? " selected" : "") + (barState.mcpMenuOpen ? " open" : "");
    mcpBtn.title = resolvedList.length > 0
      ? ("已附带设备: " + resolvedList.join(", "))
      : "选择要附带的设备 MCP";
    mcpBtn.setAttribute("aria-label", mcpBtn.title);
    mcpBtn.setAttribute("aria-haspopup", "menu");
    mcpBtn.setAttribute("aria-expanded", barState.mcpMenuOpen ? "true" : "false");
    const mcpLbl = document.createElement("span");
    mcpLbl.className = "lbl";
    mcpLbl.textContent = mcpText;
    const caret = document.createElement("span");
    caret.className = "caret";
    caret.appendChild(createM3Icon("chevron_down", 16));
    mcpBtn.append(createM3Icon("apps", 17), mcpLbl, caret);
    mcpTriggerRectGetter = () => mcpBtn.getBoundingClientRect();
    mcpBtn.addEventListener("click", e => {
      e.stopPropagation();
      barState.mcpMenuOpen = !barState.mcpMenuOpen;
      renderOrbisBar();
      renderMcpMenuPortal();
    });
    toolbar.appendChild(mcpBtn);

    const hasNativeModeControl = Boolean(findNativeChatTaskButtons() || document.querySelector('a[href*="/agent"]'));
    if (!hasNativeModeControl) {
      const pageMode = detectCurrentPageMode();
      const modeBtn = document.createElement("button");
      modeBtn.type = "button";
      modeBtn.setAttribute("data-orbis-action", "mode");
      modeBtn.className = "action-btn" + (pageMode === "task" ? " selected" : "");
      const mLbl = document.createElement("span");
      mLbl.className = "lbl";
      mLbl.textContent = pageMode === "task" ? "任务" : "对话";
      modeBtn.append(createM3Icon(pageMode === "task" ? "bolt" : "chat", 17), mLbl);
      modeBtn.addEventListener("click", async () => {
        const nextMode = pageMode === "task" ? "chat" : "task";
        await applyContextUpdate({ mode: nextMode });
        await chrome.runtime.sendMessage({ type: "NAVIGATE_GEMINI_MODE", mode: nextMode }).catch(() => {});
      });
      toolbar.appendChild(modeBtn);
    }

    if (barState.handoffNotice && barState.handoffNotice.sessionId) {
      const notice = barState.handoffNotice;
      const handoffBtn = document.createElement("button");
      handoffBtn.type = "button";
      handoffBtn.setAttribute("data-orbis-action", "handoff");
      handoffBtn.className = "action-btn selected";
      handoffBtn.title = "该会话属于账号 " + notice.expectedAccount + "，点击在当前账号新开对话并携带历史上下文续聊";
      handoffBtn.setAttribute("aria-label", handoffBtn.title);
      const hLbl = document.createElement("span");
      hLbl.className = "lbl";
      hLbl.textContent = "换号接力";
      handoffBtn.append(createM3Icon("bolt", 16), hLbl);
      handoffBtn.addEventListener("click", async e => {
        e.stopPropagation();
        barState.handoffNotice = null;
        const res = await chrome.runtime.sendMessage({
          type: "SET_ORBIS_CONTEXT",
          update: { handoffSessionId: notice.sessionId },
        }).catch(() => null);
        if (res && res.ok && res.context) {
          barState.online = true;
          barState.context = res.context;
          renderOrbisBar();
          renderOrbisSidebar();
        }
        await chrome.runtime.sendMessage({ type: "NAVIGATE_GEMINI_MODE", mode: notice.mode || "chat" }).catch(() => {});
      });
      toolbar.appendChild(handoffBtn);
    } else if (ctx && ctx.pendingHandoff) {
      const pendingBtn = document.createElement("button");
      pendingBtn.type = "button";
      pendingBtn.setAttribute("data-orbis-action", "handoff-pending");
      pendingBtn.className = "action-btn selected";
      pendingBtn.title = "已就绪：发送下一条消息将自动携带本会话历史上下文在当前账号续聊";
      pendingBtn.setAttribute("aria-label", pendingBtn.title);
      const pLbl = document.createElement("span");
      pLbl.className = "lbl";
      pLbl.textContent = "待接力";
      pendingBtn.append(createM3Icon("bolt", 16), pLbl);
      toolbar.appendChild(pendingBtn);
    }

    barShadow.appendChild(toolbar);
    const expectedExtVer = ctx && typeof ctx.expectedExtensionVersion === "string" ? ctx.expectedExtensionVersion.trim() : "";
    if (expectedExtVer && isExtensionVersionOlder(EXTENSION_VERSION, expectedExtVer)) {
      const updBtn = document.createElement("button");
      updBtn.type = "button";
      updBtn.setAttribute("data-orbis-action", "update-extension");
      updBtn.className = "action-btn update";
      updBtn.title = "检测到新版本扩展（当前 v" + EXTENSION_VERSION + " → 最新 v" + expectedExtVer + "），点击立即更新并刷新";
      updBtn.setAttribute("aria-label", updBtn.title);
      const uLbl = document.createElement("span");
      uLbl.className = "lbl";
      uLbl.textContent = "可更新 v" + expectedExtVer;
      updBtn.append(createM3Icon("refresh", 16), uLbl);
      updBtn.addEventListener("click", e => {
        e.stopPropagation();
        uLbl.textContent = "正在更新…";
        void chrome.runtime.sendMessage({ type: "RELOAD_ORBIS_EXTENSION" }).catch(() => {});
        setTimeout(() => { try { location.reload(); } catch (_) {} }, 450);
      });
      toolbar.appendChild(updBtn);
    }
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
    const listRoots = Array.from(document.querySelectorAll("conversations-list, .conversations-list, mat-sidenav, bard-sidenav, nav, aside"));
    const anchors = [];
    const seenEl = new Set();
    for (const root of listRoots) {
      if (!root.querySelectorAll) continue;
      for (const a of root.querySelectorAll('a[href*="/app/"], a[href*="/agent/"]')) {
        if (seenEl.has(a) || a.closest(ORBIS_OWNED_SELECTOR)) continue;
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

  function isPrecedingChatsHeaderNode(el) {
    if (!el || el.id === "orbis-gemini-web-sidebar-host") return false;
    if (el.matches?.('a[href]')) return false;
    if (el.querySelector?.('a[href*="/library"], a[href*="/notebooks"], a[href*="/gems"], a[href*="/scheduled"], a[href*="/customize"], a[href*="/image"], a[href="/app"], a[href="/agent"]')) {
      return false;
    }
    const r = el.getBoundingClientRect();
    if (r.height > 54) return false;
    const raw = ((el.innerText || el.textContent || "") + " " + (el.getAttribute?.("aria-label") || "")).replace(/\s+/g, " ").trim();
    if (!raw) return r.height <= 36 && Boolean(el.querySelector?.('button, [role="button"]'));
    return /^(?:all|chats?|recent(?:\s+chats)?|toggle\s+all|filter|对话|近期对话|最近|全部)(?:\s+(?:all|chats?|filter|筛选))?$/iu.test(raw) ||
      el.classList?.contains("recent-header");
  }

  function findSidebarMountTarget() {
    const convList = document.querySelector("conversations-list, .conversations-list, #recent-chats-list");
    if (convList && convList.parentElement) {
      const drawer = convList.closest("mat-sidenav, bard-sidenav, aside, nav") || convList.parentElement;
      const rect = drawer.getBoundingClientRect();
      let branch = convList;
      while (branch.parentElement && branch.parentElement !== drawer) {
        const p = branch.parentElement;
        const hasTopNav = Boolean(p.querySelector?.('a[href*="/library"], a[href*="/notebooks"], a[href*="/gems"], a[href*="/customize"], a.nav-action'));
        if (hasTopNav) break;
        if (p.children.length === 1 || (p.children.length === 2 && p.querySelector("#orbis-gemini-web-sidebar-host"))) {
          branch = p;
          continue;
        }
        break;
      }
      const parent = branch.parentElement || convList.parentElement;
      let before = branch;
      for (let step = 0; step < 3; step++) {
        let prev = before.previousElementSibling;
        if (prev && prev.id === "orbis-gemini-web-sidebar-host") prev = prev.previousElementSibling;
        if (prev && isPrecedingChatsHeaderNode(prev)) {
          before = prev;
          continue;
        }
        break;
      }
      return { parent, before, drawer, expanded: visible(drawer) && rect.width >= 175 };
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
      sidebarHost.style.cssText = "display:block;width:100%;box-sizing:border-box;padding:4px 0 6px 0;z-index:10;";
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

  async function createNewChatInDirectory(cwdPath) {
    const mode = detectCurrentPageMode();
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
    const newBtn = first(SELECTORS.newChatButton);
    if (newBtn && mode === "chat") {
      realisticClick(newBtn);
      return;
    }
    await chrome.runtime.sendMessage({ type: "NAVIGATE_GEMINI_MODE", mode }).catch(() => {});
  }

  async function openSidebarSession(item) {
    barState.handoffNotice = null;
    const res = await chrome.runtime.sendMessage({
      type: "SET_ORBIS_CONTEXT",
      update: { sessionId: item.sessionId, chatUrl: item.chatUrl || "", account: getAccount() || "" },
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
        await chrome.runtime.sendMessage({
          type: "NAVIGATE_GEMINI_URL",
          url: item.chatUrl,
          checkDeletedOnRedirect: true,
          expectedAccount: item.account || "",
          sessionId: item.sessionId || "",
          sessionTitle: item.displayTitle || item.title || "",
          sessionMode: item.mode || "chat",
        }).catch(() => {});
      }
      return;
    }
    const seg = findNativeChatTaskButtons();
    if (seg) {
      const btn = item.mode === "task" ? seg.taskBtn : seg.chatBtn;
      if (btn) {
        realisticClick(btn);
        return;
      }
    }
    await chrome.runtime.sendMessage({ type: "NAVIGATE_GEMINI_MODE", mode: item.mode || "chat" }).catch(() => {});
  }

  async function assignSessionOrChatToDirectory(target, cwdPath) {
    const update = target.sessionId
      ? { sessionId: target.sessionId, cwd: cwdPath, ...(target.title ? { title: target.title } : {}), chatUrl: target.chatUrl || "" }
      : { chatUrl: target.url, cwd: cwdPath, title: target.title, mode: target.chatId && target.chatId.startsWith("agent:") ? "task" : "chat" };
    const res = await chrome.runtime.sendMessage({ type: "SET_ORBIS_CONTEXT", update }).catch(() => null);
    if (res && res.ok && res.context) {
      barState.online = true;
      barState.context = res.context;
      renderOrbisBar();
      renderOrbisSidebar();
      decorateNativeSidebarChats();
    }
  }

  const reportedDeletedChatIds = new Set();
  let sidebarOrderBaseline = [];
  let sidebarBaselineAccount = "";
  const pendingSidebarMissing = new Map();
  let lastNativeMenuTarget = null;
  let pendingNativeDelete = null;

  async function reportDeletedChatsToHost(rawIds) {
    if (disposed || isBridgeSuperseded() || !Array.isArray(rawIds)) return false;
    const ids = [];
    for (const raw of rawIds) {
      const clean = String(raw || "").trim();
      if (!clean || clean === "agent" || reportedDeletedChatIds.has(clean)) continue;
      reportedDeletedChatIds.add(clean);
      ids.push(clean);
    }
    if (ids.length === 0) return false;
    for (const id of ids) {
      pendingSidebarMissing.delete(id);
    }
    sidebarOrderBaseline = sidebarOrderBaseline.filter(id => !ids.includes(id));
    const url = currentChatUrl() || location.href.split("#")[0];
    const res = await chrome.runtime.sendMessage({
      type: "REPORT_DELETED_CHATS",
      chatIds: ids,
      chatUrl: url,
      account: getAccount() || "",
    }).catch(() => null);
    if (disposed || isBridgeSuperseded()) return false;
    if (res && res.ok && res.context) {
      barState.online = true;
      barState.context = res.context;
      renderOrbisBar();
      if (barState.mcpMenuOpen) renderMcpMenuPortal();
      renderOrbisSidebar();
      decorateNativeSidebarChats();
      return true;
    }
    for (const id of ids) reportedDeletedChatIds.delete(id);
    return false;
  }

  function resolveNativeChatRow(anchor) {
    if (!anchor) return null;
    const stopSel = "conversations-list, .conversations-list, #recent-chats-list, mat-sidenav, bard-sidenav, nav, aside, ul, ol, body";
    const listClassRe = /\b(?:conversations-container|chat-history-list|recent-chats|history-container|scroll-container)\b/i;
    const rowClassRe = /\b(?:conversation-items-container|conversation-row|chat-item)\b/i;
    const anchorRect = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { width: 0, height: 0 };
    let best = anchor;
    let cur = anchor.parentElement;
    for (let depth = 0; cur && depth < 3; depth++, cur = cur.parentElement) {
      if (cur.matches && cur.matches(stopSel)) break;
      const cls = typeof cur.className === "string" ? cur.className : "";
      if (cls && listClassRe.test(cls)) break;
      if (!cur.querySelectorAll) break;
      const links = cur.querySelectorAll('a[href*="/app/"], a[href*="/agent/"]');
      if (links.length !== 1) break;
      let disp = "block";
      try { disp = getComputedStyle(cur).display || "block"; } catch (_) {}
      if (disp === "none") break;
      if (disp === "inline" || disp === "contents") continue;
      const r = cur.getBoundingClientRect ? cur.getBoundingClientRect() : { width: 0, height: 0 };
      if (r.height > 72) break;
      if (anchorRect.width > 40 && r.width < anchorRect.width * 0.8) continue;
      best = cur;
      if ((cls && rowClassRe.test(cls)) || findNativeRowActionsButtons(cur, anchor, null).length > 0) {
        break;
      }
    }
    return best;
  }

  function findNativeRowActionsButtons(rowEl, anchor, ownBtn) {
    if (!rowEl || !rowEl.querySelectorAll) return [];
    const roots = [rowEl];
    if (rowEl === anchor && anchor.nextElementSibling && anchor.nextElementSibling.querySelectorAll) {
      const sib = anchor.nextElementSibling;
      if (!sib.matches || !sib.matches('a[href*="/app/"], a[href*="/agent/"]')) {
        const ar = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
        const sr = sib.getBoundingClientRect ? sib.getBoundingClientRect() : null;
        if (!ar || !sr || sr.width === 0 || Math.abs(sr.top - ar.top) <= 18) {
          roots.push(sib);
        }
      }
    }
    const candidates = [];
    for (const root of roots) {
      for (const el of root.querySelectorAll('button, [role="button"], .conversation-actions-container mat-icon, .actions-container mat-icon, .pin-icon, [data-test-id*="pin"]')) {
        if (el === anchor || el === ownBtn) continue;
        if (ownBtn && ownBtn.contains && ownBtn.contains(el)) continue;
        if (anchor && anchor.contains && anchor.contains(el) && !(el.matches && el.matches('button, [role="button"]'))) continue;
        if (el.contains && el.contains(anchor)) continue;
        if (el.getAttribute && el.getAttribute("data-orbis-tag") === "1") continue;
        if (el.closest && el.closest(ORBIS_OWNED_SELECTOR)) continue;
        candidates.push(el);
      }
    }
    return candidates;
  }

  function syncNativeFolderBtnOffset(rowEl, anchor, btn) {
    if (!rowEl || !btn) return 44;
    const rowRect = rowEl.getBoundingClientRect ? rowEl.getBoundingClientRect() : { left: 0, right: 0, width: 0 };
    const nativeBtns = findNativeRowActionsButtons(rowEl, anchor, btn);
    let rightPx = 44;
    if (nativeBtns.length > 0 && rowRect.width > 80) {
      let leftmost = Infinity;
      for (const nb of nativeBtns) {
        if (!nb.getBoundingClientRect) continue;
        try {
          if (getComputedStyle(nb).display === "none") continue;
        } catch (_) {}
        const mr = nb.getBoundingClientRect();
        if (mr.width >= 12 && mr.width <= 76 && mr.right <= rowRect.right + 12 && mr.left >= rowRect.left + rowRect.width * 0.5) {
          if (mr.left < leftmost) leftmost = mr.left;
        }
      }
      if (Number.isFinite(leftmost)) {
        rightPx = Math.max(40, Math.min(132, Math.round(rowRect.right - leftmost + 4)));
      }
    }
    btn.style.right = rightPx + "px";
    if (rowEl.style && rowEl.style.setProperty) {
      rowEl.style.setProperty("--orbis-conv-pad-right", (rightPx + 30) + "px");
    }
    return rightPx;
  }

  function reconcileSidebarDeletions(nativeChats, minConfirmAgeMs = 800) {
    const ctx = barState.context;
    if (!ctx || isCustomizeRoute() || isGuestPage() || blocked()) return [];
    const now = Date.now();
    const acct = getAccount() || "";
    if (acct && sidebarBaselineAccount && acct !== sidebarBaselineAccount) {
      sidebarOrderBaseline = [];
      pendingSidebarMissing.clear();
    }
    if (acct) sidebarBaselineAccount = acct;
    if (!Array.isArray(nativeChats) || nativeChats.length === 0) {
      pendingSidebarMissing.clear();
      return [];
    }
    const currIds = nativeChats.map(c => c.chatId).filter(id => id && id !== "agent");
    if (currIds.length === 0) {
      pendingSidebarMissing.clear();
      return [];
    }
    const currIndexById = new Map();
    currIds.forEach((id, idx) => {
      if (!currIndexById.has(id)) currIndexById.set(id, idx);
    });

    for (const [trackedId] of Array.from(pendingSidebarMissing.entries())) {
      if (currIndexById.has(trackedId)) {
        pendingSidebarMissing.delete(trackedId);
      }
    }

    const knownSet = new Set();
    for (const id of (ctx.knownChatIds || [])) {
      if (id && id !== "agent" && !reportedDeletedChatIds.has(id)) knownSet.add(id);
    }
    for (const s of (ctx.sidebarSessions || [])) {
      if (s && s.geminiChatId && s.geminiChatId !== "agent" && !reportedDeletedChatIds.has(s.geminiChatId)) {
        knownSet.add(s.geminiChatId);
      }
    }

    const confirmedDeleted = [];
    for (const chatId of knownSet) {
      if (currIndexById.has(chatId)) {
        pendingSidebarMissing.delete(chatId);
        continue;
      }
      const existingPending = pendingSidebarMissing.get(chatId);
      if (existingPending) {
        const stillBoundedBelow = existingPending.olderIds.some(olderId => {
          const idx = currIndexById.get(olderId);
          return idx !== undefined && idx >= existingPending.prevIdx;
        });
        if (stillBoundedBelow) {
          if (now - existingPending.firstMissingAt >= minConfirmAgeMs) {
            existingPending.hits += 1;
            if (existingPending.hits >= 2) {
              pendingSidebarMissing.delete(chatId);
              confirmedDeleted.push(chatId);
            }
          }
        } else {
          pendingSidebarMissing.delete(chatId);
        }
        continue;
      }
      const prevIdx = sidebarOrderBaseline.indexOf(chatId);
      if (prevIdx < 0) continue;
      const olderIds = sidebarOrderBaseline.slice(prevIdx + 1);
      const boundedBelow = olderIds.some(olderId => {
        const idx = currIndexById.get(olderId);
        return idx !== undefined && idx >= prevIdx;
      });
      if (boundedBelow) {
        pendingSidebarMissing.set(chatId, { prevIdx, olderIds, firstMissingAt: now, hits: 1 });
      }
    }

    sidebarOrderBaseline = currIds;
    if (confirmedDeleted.length > 0) {
      void reportDeletedChatsToHost(confirmedDeleted);
    }
    return confirmedDeleted;
  }

  function cleanActionItemLabel(el) {
    if (!el) return "";
    const clone = el.cloneNode(true);
    if (clone.querySelectorAll) {
      for (const ic of clone.querySelectorAll("mat-icon, .mat-icon, .google-symbols, .material-icons, svg, [aria-hidden='true']")) {
        ic.remove();
      }
    }
    const txt = (clone.innerText || clone.textContent || "").replace(/\s+/g, " ").trim();
    if (txt) return txt;
    return ((el.getAttribute && el.getAttribute("aria-label")) || "").replace(/\s+/g, " ").trim();
  }

  function isDeleteMenuItem(el) {
    if (!el || !el.getAttribute) return false;
    const tid = (el.getAttribute("data-test-id") || "").toLowerCase();
    if (/\bdelete\b/.test(tid)) return true;
    if (el.querySelectorAll) {
      for (const ic of el.querySelectorAll("mat-icon, .mat-icon, .google-symbols, .material-icons")) {
        const iconName = (ic.textContent || "").trim().toLowerCase();
        if (iconName === "delete" || iconName === "delete_outline" || iconName === "delete_forever") return true;
      }
    }
    const lbl = cleanActionItemLabel(el);
    return /^(?:delete|delete\s+chat|delete\s+conversation|remove|删除|删除对话|删除聊天|移除)$/iu.test(lbl);
  }

  function isCancelDialogButton(el) {
    if (!el || !el.getAttribute) return false;
    const tid = (el.getAttribute("data-test-id") || "").toLowerCase();
    if (/\bcancel\b|\bclose\b/.test(tid) || el.hasAttribute("mat-dialog-close")) return true;
    const lbl = cleanActionItemLabel(el);
    return /^(?:cancel|close|no|keep|取消|关闭|保留)$/iu.test(lbl);
  }

  function isConfirmDeleteDialogButton(el) {
    if (!el || !el.getAttribute) return false;
    if (isCancelDialogButton(el)) return false;
    const tid = (el.getAttribute("data-test-id") || "").toLowerCase();
    if (tid === "confirm-button" || /\bconfirm\b|\bdelete\b/.test(tid)) return true;
    const lbl = cleanActionItemLabel(el);
    return /^(?:delete|delete\s+chat|confirm|remove|yes|删除|确认删除|删除对话|确定)$/iu.test(lbl);
  }

  async function verifyAndReportNativeDelete(candidate) {
    if (!candidate || !candidate.chatId || candidate.chatId === "agent") return false;
    for (let step = 0; step < 28; step++) {
      await sleep(150);
      if (disposed || isBridgeSuperseded()) return false;
      const chatsNow = scanNativeSidebarChats();
      const removedFromSidebar = candidate.inSidebar && !chatsNow.some(c => c.chatId === candidate.chatId);
      const leftCurrentPage = candidate.wasCurrentUrl && extractChatIdFromHref(location.href) !== candidate.chatId;
      if (removedFromSidebar || leftCurrentPage) {
        return await reportDeletedChatsToHost([candidate.chatId]);
      }
    }
    return false;
  }

  function decorateNativeSidebarChats() {
    if (disposed || isCustomizeRoute()) return;
    const ctx = barState.context;
    if (!ctx) return;
    if (!nativeTagStyleEl) {
      nativeTagStyleEl = document.createElement("style");
      nativeTagStyleEl.id = "orbis-gemini-sidebar-tag-style";
      nativeTagStyleEl.textContent = [
        "[data-orbis-conv-row=\"1\"] { position: relative; }",
        ".orbis-native-folder-btn { position: absolute; top: 50%; right: 44px; transform: translateY(-50%); z-index: 6; display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; padding: 0; margin: 0; border: 0; border-radius: 50%; background: transparent; color: inherit; opacity: 0; pointer-events: none; cursor: pointer; flex-shrink: 0; transition: opacity 0.12s ease, background-color 0.12s ease; }",
        "[data-orbis-conv-row=\"1\"]:hover .orbis-native-folder-btn, [data-orbis-conv-row=\"1\"]:focus-within .orbis-native-folder-btn { opacity: 0.76; pointer-events: auto; }",
        ".orbis-native-folder-btn:hover, .orbis-native-folder-btn:focus-visible { opacity: 1 !important; background: rgba(128,134,139,0.20); }",
        "[data-orbis-conv-row=\"1\"]:hover a[href*=\"/app/\"], [data-orbis-conv-row=\"1\"]:hover a[href*=\"/agent/\"] { padding-right: var(--orbis-conv-pad-right, 74px) !important; box-sizing: border-box; }",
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
    reconcileSidebarDeletions(nativeChats);
    for (const chat of nativeChats) {
      const bound = byChatId.get(chat.chatId);
      const rowEl = resolveNativeChatRow(chat.anchor) || chat.anchor;
      rowEl.setAttribute("data-orbis-conv-row", "1");
      try {
        if (getComputedStyle(rowEl).position === "static") {
          if (!rowEl.hasAttribute("data-orbis-orig-pos")) {
            rowEl.setAttribute("data-orbis-orig-pos", rowEl.style.position || "");
          }
          rowEl.style.position = "relative";
        }
      } catch (_) {}
      if (rowEl !== chat.anchor) {
        for (const staleInAnchor of chat.anchor.querySelectorAll('[data-orbis-tag="1"]')) {
          staleInAnchor.remove();
        }
      }
      let btn = null;
      for (const candidate of rowEl.querySelectorAll('[data-orbis-tag="1"]')) {
        if (candidate.parentElement === rowEl && candidate.classList.contains("orbis-native-folder-btn")) {
          btn = candidate;
        } else {
          candidate.remove();
        }
      }
      if (!btn) {
        const useButtonTag = rowEl !== chat.anchor;
        btn = document.createElement(useButtonTag ? "button" : "span");
        if (useButtonTag) {
          btn.type = "button";
        } else {
          btn.setAttribute("role", "button");
          btn.setAttribute("tabindex", "0");
        }
        btn.setAttribute("data-orbis-tag", "1");
        btn.className = "orbis-native-folder-btn";
        btn.appendChild(createM3Icon("drive_file_move", 15));
        const suppressNav = e => {
          e.stopPropagation();
        };
        btn.addEventListener("pointerdown", suppressNav);
        btn.addEventListener("mousedown", suppressNav);
        rowEl.appendChild(btn);
      }
      try {
        const sampledColor = getComputedStyle(chat.anchor).color;
        if (sampledColor) btn.style.color = sampledColor;
      } catch (_) {}
      syncNativeFolderBtnOffset(rowEl, chat.anchor, btn);
      if (rowEl.getAttribute("data-orbis-row-wired") !== "1") {
        rowEl.setAttribute("data-orbis-row-wired", "1");
        const onRowEnter = () => {
          if (disposed || isBridgeSuperseded()) return;
          const measure = () => {
            if (disposed || isBridgeSuperseded()) return;
            const curBtn = Array.from(rowEl.children || []).find(ch => ch.getAttribute && ch.getAttribute("data-orbis-tag") === "1");
            const curAnchor = rowEl.matches && rowEl.matches('a[href*="/app/"], a[href*="/agent/"]')
              ? rowEl
              : (rowEl.querySelector && rowEl.querySelector('a[href*="/app/"], a[href*="/agent/"]'));
            if (!curBtn || !curAnchor) return;
            syncNativeFolderBtnOffset(rowEl, curAnchor, curBtn);
          };
          measure();
          if (typeof requestAnimationFrame === "function") {
            requestAnimationFrame(measure);
          }
          setTimeout(measure, 36);
        };
        rowEl.addEventListener("pointerenter", onRowEnter);
        rowEl.addEventListener("mouseenter", onRowEnter);
      }
      if (bound && bound.cwd) {
        btn.title = "所在目录: " + folderBaseName(bound.cwd) + "（点击移动）";
        btn.setAttribute("aria-label", btn.title);
        btn.onclick = e => {
          e.preventDefault();
          e.stopPropagation();
          openDirectoryModal({ intent: "move-session", target: bound, initialPath: bound.cwd });
        };
      } else {
        btn.title = "移入工作目录";
        btn.setAttribute("aria-label", btn.title);
        btn.onclick = e => {
          e.preventDefault();
          e.stopPropagation();
          openDirectoryModal({ intent: "move-session", target: chat, initialPath: ctx.cwd || ctx.defaultCwd || "" });
        };
      }
    }
  }

  function isSidebarFolderOpen(groupKey, isCurrentDir, totalFolders) {
    const override = sidebarState.folderOverrides[groupKey];
    if (typeof override === "boolean") return override;
    if (isCurrentDir) return true;
    return totalFolders === 1;
  }

  function renderOrbisSidebar() {
    if (!sidebarShadow || disposed || isCustomizeRoute()) return;
    const dark = isDarkPage();
    const ctx = barState.context;
    const navEl = document.querySelector("bard-sidenav, mat-sidenav, nav, aside");
    const fontStack = sampleNativeFontFamily(navEl || document.body);
    const currentPageChatId = extractChatIdFromHref(location.href);
    const nativeChats = scanNativeSidebarChats();
    const nativeByChatId = new Map(nativeChats.map(c => [c.chatId, c]));

    const groups = new Map();
    const ensureGroup = rawCwd => {
      if (!rawCwd) return null;
      const key = normalizePathKey(rawCwd);
      if (!key) return null;
      if (!groups.has(key)) {
        groups.set(key, { key, cwd: rawCwd, name: folderBaseName(rawCwd), sessions: [], seenSharedTitles: new Set() });
      }
      return groups.get(key);
    };

    if (ctx) {
      if (ctx.cwd) ensureGroup(ctx.cwd);
      for (const s of (ctx.sidebarSessions || [])) {
        const g = ensureGroup(s.cwd);
        if (!g) continue;
        const matchedNative = s.geminiChatId && s.geminiChatId !== "agent" ? nativeByChatId.get(s.geminiChatId) : null;
        const preferNativeTitle = matchedNative && matchedNative.title && (!s.title || s.title === "新会话" || s.title === "你好");
        const displayTitle = preferNativeTitle ? matchedNative.title : (s.title || (matchedNative && matchedNative.title) || "新对话");
        const isBoundCurrent = ctx.boundSessionId && ctx.boundSessionId === s.sessionId;
        if (!isBoundCurrent && (!s.geminiChatId || s.geminiChatId === "agent")) {
          const dedupSig = displayTitle.trim().toLowerCase();
          if (g.seenSharedTitles.has(dedupSig)) continue;
          g.seenSharedTitles.add(dedupSig);
        }
        g.sessions.push({
          ...s,
          displayTitle,
          nativeAnchor: matchedNative ? matchedNative.anchor : null,
        });
      }
      if (groups.size === 0) {
        for (const rw of (ctx.recentWorkspaces || []).slice(0, 3)) ensureGroup(rw);
      }
    }

    if (!barState.online && !ctx) {
      sidebarShadow.innerHTML = "";
      return;
    }

    const nameCounts = new Map();
    for (const g of groups.values()) {
      nameCounts.set(g.name, (nameCounts.get(g.name) || 0) + 1);
    }

    sidebarShadow.innerHTML = "";
    const style = document.createElement("style");
    style.textContent = [
      ":host { all: initial; display: block; font-family: " + fontStack + "; }",
      ".sec { display: flex; flex-direction: column; gap: 1px; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; font-size: 14px; }",
      ".sec-hdr { display: flex; align-items: center; justify-content: space-between; height: 32px; margin: 0 8px; padding: 0 4px 0 8px; color: " + (dark ? "#c4c7c5" : "#444746") + "; user-select: none; }",
      ".sec-toggle { display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 6px 0 4px; border: 0; border-radius: 999px; background: transparent; color: inherit; font: 500 14px " + fontStack + "; cursor: pointer; }",
      ".sec-toggle:hover { background: " + (dark ? "rgba(255,255,255,0.07)" : "rgba(68,71,70,0.07)") + "; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; }",
      ".sec-chev { opacity: 0.75; display: inline-flex; }",
      ".icon-btn { width: 28px; height: 28px; border-radius: 50%; border: 0; background: transparent; color: " + (dark ? "#c4c7c5" : "#444746") + "; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; padding: 0; flex-shrink: 0; transition: background 0.12s, opacity 0.12s; }",
      ".icon-btn:hover { background: " + (dark ? "rgba(255,255,255,0.09)" : "rgba(68,71,70,0.09)") + "; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; }",
      ".folder-row { display: flex; align-items: center; gap: 12px; height: 32px; margin: 0 8px; padding: 0 6px 0 10px; border-radius: 999px; cursor: pointer; user-select: none; font-size: 14px; font-weight: 400; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; transition: background 0.12s; }",
      ".folder-row:hover { background: " + (dark ? "rgba(255,255,255,0.07)" : "rgba(68,71,70,0.07)") + "; }",
      ".folder-ic { color: " + (dark ? "#c4c7c5" : "#444746") + "; display: inline-flex; flex-shrink: 0; }",
      ".folder-row.current { font-weight: 500; }",
      ".folder-row.current .folder-ic { color: " + (dark ? "#a8c7fa" : "#0b57d0") + "; }",
      ".fname { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
      ".fparent { font-size: 12px; color: " + (dark ? "#8e918f" : "#747775") + "; margin-left: 6px; font-weight: 400; }",
      ".cnt { font-size: 12px; color: " + (dark ? "#8e918f" : "#747775") + "; flex-shrink: 0; }",
      ".folder-row:hover .cnt { display: none; }",
      ".f-actions { display: none; align-items: center; gap: 2px; flex-shrink: 0; }",
      ".folder-row:hover .f-actions { display: inline-flex; }",
      ".mini-ic { width: 24px; height: 24px; }",
      ".f-chev { color: " + (dark ? "#8e918f" : "#747775") + "; display: inline-flex; flex-shrink: 0; }",
      ".sess-list { display: flex; flex-direction: column; gap: 1px; margin-bottom: 2px; }",
      ".sess-row { display: flex; align-items: center; gap: 6px; height: 32px; margin: 0 8px; padding: 0 6px 0 40px; border-radius: 999px; cursor: pointer; font-size: 13.5px; color: " + (dark ? "#c4c7c5" : "#444746") + "; transition: background 0.12s, color 0.12s; }",
      ".sess-row:hover { background: " + (dark ? "rgba(255,255,255,0.07)" : "rgba(68,71,70,0.07)") + "; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; }",
      ".sess-row.active { background: " + (dark ? "#004a77" : "#d3e3fd") + "; color: " + (dark ? "#c2e7ff" : "#041e49") + "; font-weight: 500; }",
      ".stitle { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
      ".sess-row .mv { opacity: 0; width: 24px; height: 24px; }",
      ".sess-row:hover .mv { opacity: 0.78; }",
      ".sess-row .mv:hover { opacity: 1; }",
      ".more-btn { display: flex; align-items: center; height: 28px; margin: 0 8px; padding: 0 12px 0 42px; border-radius: 999px; border: 0; background: transparent; color: " + (dark ? "#8e918f" : "#5f6368") + "; cursor: pointer; font: 500 12px " + fontStack + "; text-align: left; }",
      ".more-btn:hover { background: " + (dark ? "rgba(255,255,255,0.06)" : "rgba(68,71,70,0.06)") + "; color: " + (dark ? "#e3e3e3" : "#1f1f1f") + "; }",
    ].join("\n");
    sidebarShadow.appendChild(style);

    const sec = document.createElement("div");
    sec.className = "sec";

    const hdr = document.createElement("div");
    hdr.className = "sec-hdr";
    const secToggle = document.createElement("button");
    secToggle.type = "button";
    secToggle.className = "sec-toggle";
    secToggle.setAttribute("aria-expanded", sidebarState.sectionOpen ? "true" : "false");
    const titleTxt = document.createElement("span");
    titleTxt.textContent = "目录";
    const secChev = document.createElement("span");
    secChev.className = "sec-chev";
    secChev.appendChild(createM3Icon(sidebarState.sectionOpen ? "chevron_down" : "chevron_right", 18));
    secToggle.append(titleTxt, secChev);
    secToggle.addEventListener("click", () => {
      sidebarState.sectionOpen = !sidebarState.sectionOpen;
      saveFolderOverrides();
      renderOrbisSidebar();
    });

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "icon-btn";
    addBtn.title = "选择目录并新建对话";
    addBtn.appendChild(createM3Icon("add", 18));
    addBtn.addEventListener("click", () => {
      openDirectoryModal({ intent: "new-session", initialPath: (ctx && (ctx.cwd || ctx.defaultCwd)) || "" });
    });
    hdr.append(secToggle, addBtn);
    sec.appendChild(hdr);

    if (!sidebarState.sectionOpen || !ctx || groups.size === 0) {
      sidebarShadow.appendChild(sec);
      return;
    }

    const activeCwdKey = normalizePathKey(ctx.cwd || "");
    const totalFolders = groups.size;

    for (const group of groups.values()) {
      const hasActiveChat = group.sessions.some(item =>
        ctx.boundSessionId
          ? ctx.boundSessionId === item.sessionId
          : Boolean(item.geminiChatId && item.geminiChatId !== "agent" && item.geminiChatId === currentPageChatId)
      );
      const isCurrentDir = Boolean((activeCwdKey && activeCwdKey === group.key) || hasActiveChat);
      const open = isSidebarFolderOpen(group.key, isCurrentDir, totalFolders);

      const fRow = document.createElement("div");
      fRow.className = "folder-row" + (isCurrentDir ? " current" : "");
      fRow.title = group.cwd;

      const fIcon = document.createElement("span");
      fIcon.className = "folder-ic";
      fIcon.appendChild(createM3Icon("folder", 18));

      const fName = document.createElement("span");
      fName.className = "fname";
      fName.textContent = group.name;
      if ((nameCounts.get(group.name) || 0) > 1) {
        const parentHint = parentFolderHint(group.cwd);
        if (parentHint) {
          const pSpan = document.createElement("span");
          pSpan.className = "fparent";
          pSpan.textContent = parentHint;
          fName.appendChild(pSpan);
        }
      }

      const cnt = document.createElement("span");
      cnt.className = "cnt";
      cnt.textContent = group.sessions.length > 0 ? String(group.sessions.length) : "";

      const fActions = document.createElement("span");
      fActions.className = "f-actions";
      const quickAdd = document.createElement("button");
      quickAdd.type = "button";
      quickAdd.className = "icon-btn mini-ic";
      quickAdd.title = "在此目录新建对话";
      quickAdd.appendChild(createM3Icon("add", 16));
      quickAdd.addEventListener("click", e => {
        e.stopPropagation();
        sidebarState.folderOverrides[group.key] = true;
        saveFolderOverrides();
        void createNewChatInDirectory(group.cwd);
      });
      fActions.appendChild(quickAdd);

      const fChev = document.createElement("span");
      fChev.className = "f-chev";
      fChev.appendChild(createM3Icon(open ? "chevron_down" : "chevron_right", 16));

      fRow.addEventListener("click", () => {
        sidebarState.folderOverrides[group.key] = !open;
        saveFolderOverrides();
        renderOrbisSidebar();
      });
      fRow.append(fIcon, fName, cnt, fActions, fChev);
      sec.appendChild(fRow);

      if (open && group.sessions.length > 0) {
        const sList = document.createElement("div");
        sList.className = "sess-list";
        const showAll = sidebarState.expandedAllFolders.has(group.key);
        const visibleItems = showAll ? group.sessions : group.sessions.slice(0, 3);
        for (const item of visibleItems) {
          const isCurrent = ctx.boundSessionId
            ? ctx.boundSessionId === item.sessionId
            : Boolean(item.geminiChatId && item.geminiChatId !== "agent" && item.geminiChatId === currentPageChatId);
          const row = document.createElement("div");
          row.className = "sess-row" + (isCurrent ? " active" : "");
          const acctSuffix = item.account && ctx.currentAccount && item.account !== ctx.currentAccount
            ? ("\n所属账号: " + item.account)
            : "";
          row.title = item.displayTitle + "\n" + group.cwd + acctSuffix;

          const sTitle = document.createElement("span");
          sTitle.className = "stitle";
          sTitle.textContent = item.displayTitle;

          const mv = document.createElement("button");
          mv.type = "button";
          mv.className = "icon-btn mv";
          mv.title = "移动到其他目录";
          mv.appendChild(createM3Icon("drive_file_move", 15));
          mv.addEventListener("click", e => {
            e.stopPropagation();
            openDirectoryModal({ intent: "move-session", target: item, initialPath: group.cwd });
          });

          const arch = document.createElement("button");
          arch.type = "button";
          arch.className = "icon-btn mv";
          arch.title = "归档会话（可在手机端「已归档」恢复）";
          arch.appendChild(createM3Icon("archive", 15));
          arch.addEventListener("click", async e => {
            e.stopPropagation();
            const res = await chrome.runtime.sendMessage({
              type: "SET_ORBIS_CONTEXT",
              update: { sessionId: item.sessionId, archived: true, chatUrl: currentChatUrl() },
            }).catch(() => null);
            if (res && res.ok && res.context) {
              barState.online = true;
              barState.context = res.context;
              renderOrbisBar();
              renderOrbisSidebar();
              decorateNativeSidebarChats();
            }
          });

          row.addEventListener("click", () => void openSidebarSession(item));
          row.append(sTitle, mv, arch);
          sList.appendChild(row);
        }
        if (group.sessions.length > 3) {
          const more = document.createElement("button");
          more.type = "button";
          more.className = "more-btn";
          more.textContent = showAll ? "收起" : ("更多 (" + (group.sessions.length - 3) + ")");
          more.addEventListener("click", () => {
            if (showAll) sidebarState.expandedAllFolders.delete(group.key);
            else sidebarState.expandedAllFolders.add(group.key);
            renderOrbisSidebar();
          });
          sList.appendChild(more);
        }
        sec.appendChild(sList);
      }
    }

    sidebarShadow.appendChild(sec);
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
    recordDirectWebSendIntent(rawUserText);

    barState.injectingDirectSend = true;
    barState.statusHint = "";
    renderOrbisBar();
    try {
      const snapBefore = snapshotConversation();
      const beforeUsers = snapBefore.userCount;
      const beforeTurnCount = snapBefore.turns.length;
      const hasExistingChips = Boolean(composer.querySelector && composer.querySelector(MENTION_CHIP_SELECTOR));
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
      let send = null;
      for (let waitAttempt = 0; waitAttempt < 12; waitAttempt++) {
        await sleep(110);
        const liveComposer = findComposer() || composer;
        send = findSendButton(liveComposer);
        if (send) break;
        if ((waitAttempt === 1 || waitAttempt === 5) && liveComposer) {
          placeCaretAtEnd(liveComposer);
          liveComposer.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "" }));
        }
      }
      if (send) {
        realisticClick(send);
      } else {
        const target = findComposer() || composer;
        if (target) {
          placeCaretAtEnd(target);
          target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        }
      }
      await sleep(280);
      const checkSubmitted = () => {
        const afterSnap = snapshotConversation();
        if (isGenerating() || afterSnap.userCount > beforeUsers || afterSnap.turns.length > beforeTurnCount) return true;
        const live = findComposer();
        return Boolean(live && composerText(live).trim().length === 0);
      };
      let submitted = checkSubmitted();
      if (!submitted) {
        await dismissOverlays();
        const retryComposer = findComposer() || composer;
        const retrySend = findSendButton(retryComposer);
        if (retrySend) {
          realisticClick(retrySend);
          await sleep(240);
          submitted = checkSubmitted();
        }
      }
      if (!submitted) {
        const remainComposer = findComposer() || composer;
        if (remainComposer) placeCaretAtEnd(remainComposer);
        barState.statusHint = "请按回车发送";
        renderOrbisBar();
        setTimeout(() => {
          if (barState.statusHint === "请按回车发送") {
            barState.statusHint = "";
            renderOrbisBar();
          }
        }, 2600);
        return false;
      }
      return true;
    } finally {
      renderOrbisBar();
      setTimeout(() => {
        barState.injectingDirectSend = false;
        renderOrbisBar();
      }, 350);
    }
  }

  function isEventInsideOrbisControls(event) {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [event.target];
    return path.some(node => node === barHost || node === menuHost || node === modalHost);
  }

  function onDocumentKeyDownCapture(event) {
    if (isBridgeSuperseded()) return;
    lastUserInteractionAt = Date.now();
    if (event.key === "Escape") {
      pendingNativeDelete = null;
      if (modalState.open) {
        closeDirectoryModal();
        return;
      }
      if (barState.mcpMenuOpen) {
        closeMcpMenu();
        renderOrbisBar();
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && !event.isComposing) {
      if (pendingNativeDelete && Date.now() - pendingNativeDelete.at < 60000) {
        const openDialog = document.querySelector('.cdk-overlay-container [role="dialog"], .cdk-overlay-container mat-dialog-container, [role="dialog"], mat-dialog-container');
        if (openDialog) {
          const focusedBtn = (event.target && event.target.closest && event.target.closest('button, [role="button"]'))
            || (document.activeElement && document.activeElement.closest && document.activeElement.closest('button, [role="button"]'));
          if (focusedBtn && isCancelDialogButton(focusedBtn)) {
            pendingNativeDelete = null;
          } else {
            const confirmedTarget = pendingNativeDelete;
            pendingNativeDelete = null;
            void verifyAndReportNativeDelete(confirmedTarget);
          }
          return;
        }
      }
    }
    if (activeTask || barState.injectingDirectSend || isCustomizeRoute() || isGuestPage()) return;
    if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return;
    const composer = findComposer();
    if (!composer || (event.target !== composer && !(composer.contains && composer.contains(event.target)))) return;
    if (document.querySelector('.cdk-overlay-container [role="option"], .cdk-overlay-container [role="menuitem"], [role="menu"] [role="menuitem"]')) return;
    const rawTyped = composerText(composer).trim();
    if (rawTyped) recordDirectWebSendIntent(rawTyped);
    if (!barState.autoAttachWebSend || !computeMissingDirectSendAttachments(composer, barState.context)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void augmentDirectWebSendIfNeeded("enter");
  }

  function trackNativeConversationDeleteInteraction(rawTarget) {
    const target = (rawTarget && rawTarget.nodeType === 3) ? rawTarget.parentElement : rawTarget;
    if (!target || !target.closest || isCustomizeRoute() || isGuestPage()) return;
    if (target.closest(ORBIS_OWNED_SELECTOR) || target.closest('[data-orbis-tag="1"]')) return;

    const dialogEl = target.closest('.cdk-overlay-container [role="dialog"], .cdk-overlay-container mat-dialog-container, [role="dialog"], mat-dialog-container');
    if (dialogEl && pendingNativeDelete && Date.now() - pendingNativeDelete.at < 60000) {
      const dialogBtn = target.closest('button, [role="button"]');
      if (dialogBtn) {
        if (isCancelDialogButton(dialogBtn)) {
          pendingNativeDelete = null;
          return;
        }
        if (isConfirmDeleteDialogButton(dialogBtn)) {
          const confirmedTarget = pendingNativeDelete;
          pendingNativeDelete = null;
          void verifyAndReportNativeDelete(confirmedTarget);
          return;
        }
      }
    }

    const menuEl = target.closest('.cdk-overlay-container [role="menu"], [role="menu"]');
    if (menuEl) {
      const menuItem = target.closest('[role="menuitem"], .mat-mdc-menu-item, button');
      if (menuItem && isDeleteMenuItem(menuItem)) {
        const curId = extractChatIdFromHref(location.href);
        const fallbackTarget = (curId && curId !== "agent")
          ? {
              chatId: curId,
              chatUrl: currentChatUrl(),
              inSidebar: scanNativeSidebarChats().some(c => c.chatId === curId),
              at: Date.now(),
            }
          : null;
        const candidate = (lastNativeMenuTarget && Date.now() - lastNativeMenuTarget.at < 30000)
          ? lastNativeMenuTarget
          : fallbackTarget;
        if (candidate && candidate.chatId && candidate.chatId !== "agent") {
          pendingNativeDelete = {
            ...candidate,
            wasCurrentUrl: extractChatIdFromHref(location.href) === candidate.chatId,
            at: Date.now(),
          };
        }
      }
      return;
    }

    const clickedBtn = target.closest('button, [role="button"]');
    if (!clickedBtn) return;

    const convRow = clickedBtn.closest('[data-orbis-conv-row="1"]') || (() => {
      const inNav = clickedBtn.closest("conversations-list, .conversations-list, #recent-chats-list, mat-sidenav, bard-sidenav, nav, aside");
      if (!inNav) return null;
      let cur = clickedBtn.parentElement;
      for (let d = 0; cur && cur !== inNav && d < 4; d++, cur = cur.parentElement) {
        const links = cur.querySelectorAll ? cur.querySelectorAll('a[href*="/app/"], a[href*="/agent/"]') : [];
        if (links.length === 1) return cur;
        if (links.length > 1) break;
      }
      return null;
    })();

    if (convRow) {
      const anchor = convRow.matches && convRow.matches('a[href*="/app/"], a[href*="/agent/"]')
        ? convRow
        : (convRow.querySelector && convRow.querySelector('a[href*="/app/"], a[href*="/agent/"]'));
      if (anchor && clickedBtn !== anchor) {
        const rawHref = anchor.href || (anchor.getAttribute && anchor.getAttribute("href")) || "";
        let fullUrl = "";
        try { fullUrl = new URL(rawHref, location.origin).toString().split("#")[0]; } catch (_) {}
        const chatId = extractChatIdFromHref(fullUrl);
        if (chatId && chatId !== "agent") {
          lastNativeMenuTarget = { chatId, chatUrl: fullUrl, inSidebar: true, at: Date.now() };
          return;
        }
      }
    }

    if (!isSidebarOrChatHistoryNode(clickedBtn) && !clickedBtn.closest("user-query, model-response, message-content, model-thoughts, rich-textarea")) {
      const curId = extractChatIdFromHref(location.href);
      if (curId && curId !== "agent") {
        lastNativeMenuTarget = {
          chatId: curId,
          chatUrl: currentChatUrl(),
          inSidebar: scanNativeSidebarChats().some(c => c.chatId === curId),
          at: Date.now(),
        };
      }
    }
  }

  function trackLocalMcpApprovalClick(targetNode) {
    if (!targetNode || !targetNode.closest) return;
    const btn = targetNode.closest('button, [role="button"]');
    if (!btn || btn.disabled || btn.getAttribute("aria-disabled") === "true") return;
    const lbl = cleanButtonShortLabel(btn);
    if (!lbl || !ALLOW_PATTERNS.some(re => re.test(lbl))) return;
    const snap = snapshotConversation();
    const lastUserNode = snap.userNodes.at(-1) || null;
    const trailingResp = findTrailingResponseAfterUser(lastUserNode, snap);
    const detected = inspectTurnInteractiveRequest(trailingResp, lastUserNode, { expandDetails: false });
    if (!detected || detected.interaction.subkind !== "mcp_tool") return;
    const isAllowTarget = detected.confirmButton === btn || Boolean(
      detected.optionTargets && Array.from(detected.optionTargets.values()).some(t => t && t.isAllow && t.element === btn)
    );
    if (isAllowTarget) {
      pendingApprovedMcpHint = {
        ...(detected.interaction.toolName ? { toolName: detected.interaction.toolName } : {}),
        ...(detected.interaction.argumentSummary ? { argumentSummary: detected.interaction.argumentSummary } : {}),
      };
      postInteractionGraceUntil = Math.max(postInteractionGraceUntil, Date.now() + 5500);
    }
  }

  function onDocumentClickCapture(event) {
    if (isBridgeSuperseded()) return;
    lastUserInteractionAt = Date.now();
    trackNativeConversationDeleteInteraction(event.target);
    try { trackLocalMcpApprovalClick(event.target); } catch (_) {}
    if (barState.mcpMenuOpen && !isEventInsideOrbisControls(event)) {
      closeMcpMenu();
      renderOrbisBar();
    }
    if (!activeTask && !isCustomizeRoute()) {
      if (event.target && event.target.closest && event.target.closest('.cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="option"]')) {
        setTimeout(() => {
          syncPageModelToHostIfNeeded();
          postPageStatus(false);
        }, 180);
      }
      const seg = findNativeChatTaskButtons();
      if (seg) {
        if (event.target === seg.chatBtn || (seg.chatBtn.contains && seg.chatBtn.contains(event.target))) {
          setTimeout(() => { ensureOrbisBarMounted(); void applyContextUpdate({ mode: "chat" }); }, 200);
        } else if (event.target === seg.taskBtn || (seg.taskBtn.contains && seg.taskBtn.contains(event.target))) {
          setTimeout(() => { ensureOrbisBarMounted(); void applyContextUpdate({ mode: "task" }); }, 200);
        }
      }
    }
    if (activeTask || barState.injectingDirectSend || isCustomizeRoute() || isGuestPage()) return;
    const composer = findComposer();
    const send = findSendButton(composer);
    if (!send || (event.target !== send && !(send.contains && send.contains(event.target)))) return;
    const rawTyped = composer ? composerText(composer).trim() : "";
    if (rawTyped) recordDirectWebSendIntent(rawTyped);
    if (!barState.autoAttachWebSend || !computeMissingDirectSendAttachments(composer, barState.context)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void augmentDirectWebSendIfNeeded("click");
  }

  function onRuntimeMessage(message, _sender, sendResponse) {
    if (isBridgeSuperseded()) return false;
    if (message && message.type === "PING_TASK") {
      sendResponse({ ok: true, activeTask, version: EXTENSION_VERSION, account: getAccount() });
      return false;
    }
    if (message && message.type === "ACCOUNT_MISMATCH_REDIRECT") {
      barState.handoffNotice = {
        sessionId: String(message.sessionId || ""),
        expectedAccount: String(message.expectedAccount || ""),
        currentAccount: String(message.currentAccount || ""),
        title: String(message.title || ""),
        mode: message.mode === "task" ? "task" : "chat",
      };
      renderOrbisBar();
      sendResponse({ ok: true });
      return false;
    }
    if (message && message.type === "REFRESH_ORBIS_BAR") {
      void refreshOrbisBarContext(true).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
      return true;
    }
    if (message && message.type === "APPLY_WEB_CONTROLS") {
      void applyWebControls(message.controls).then(res => sendResponse(res)).catch(err => sendResponse({ ok: false, error: String(err && err.message || err) }));
      return true;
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
    if (message && message.type === "RESOLVE_INTERACTION") {
      void applyInteractionActionInDom(message.action)
        .then(res => sendResponse(res))
        .catch(err => sendResponse({ ok: false, error: String(err && err.message || err) }));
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

  syncPassiveBaselineToCurrentDom(currentChatUrl());
  const initModel = detectCurrentPageModel();
  if (initModel) {
    lastObservedPageModel = initModel.value;
  }
  passiveTimer = setInterval(() => {
    if (isBridgeSuperseded()) return;
    observePassive();
  }, 300);
  uiTimer = setInterval(() => {
    if (isBridgeSuperseded() || isCustomizeRoute()) return;
    ensureOrbisBarMounted();
    ensureOrbisSidebarMounted();
    void refreshOrbisBarContext(false);
  }, 1200);
  ensureOrbisBarMounted();
  ensureOrbisSidebarMounted();
  void refreshOrbisBarContext(true);

  window.__orbisGeminiWebBridge = {
    version: EXTENSION_VERSION,
    extractMarkdown: markdown,
    extractThoughts: thoughts,
    extractUserQuery: userQueryText,
    stopGeneration: stopGenerationWithConfirmation,
    detectCurrentPageModel,
    parseModelChoiceFromText,
    recordOverlayModels,
    applyWebControls,
    observePassive,
    inspectTurnInteractiveRequest,
    inspectTurnConfirmationCard,
    applyInteractionActionInDom,
    decorateNativeSidebarChats,
    resolveNativeChatRow,
    syncNativeFolderBtnOffset,
    reconcileSidebarDeletions,
    trackNativeConversationDeleteInteraction,
    dispose(supersededOnly = false) {
      disposed = true;
      if (passiveTimer !== null) { clearInterval(passiveTimer); passiveTimer = null; }
      if (uiTimer !== null) { clearInterval(uiTimer); uiTimer = null; }
      try { chrome.runtime.onMessage.removeListener(onRuntimeMessage); } catch (_) {}
      document.removeEventListener("keydown", onDocumentKeyDownCapture, true);
      document.removeEventListener("click", onDocumentClickCapture, true);
      if (barHost && barHost.parentElement) barHost.parentElement.removeChild(barHost);
      barHost = null;
      barShadow = null;
      restoreMutatedSlotStyle();
      if (menuHost && menuHost.parentElement) menuHost.parentElement.removeChild(menuHost);
      menuHost = null;
      menuShadow = null;
      if (sidebarHost && sidebarHost.parentElement) sidebarHost.parentElement.removeChild(sidebarHost);
      sidebarHost = null;
      sidebarShadow = null;
      if (modalHost && modalHost.parentElement) modalHost.parentElement.removeChild(modalHost);
      modalHost = null;
      modalShadow = null;
      if (nativeTagStyleEl && nativeTagStyleEl.parentElement) nativeTagStyleEl.parentElement.removeChild(nativeTagStyleEl);
      nativeTagStyleEl = null;
      if (!supersededOnly) {
        for (const tag of document.querySelectorAll('[data-orbis-tag="1"]')) tag.remove();
        for (const row of document.querySelectorAll('[data-orbis-conv-row="1"]')) {
          if (row.hasAttribute("data-orbis-orig-pos")) {
            row.style.position = row.getAttribute("data-orbis-orig-pos") || "";
            row.removeAttribute("data-orbis-orig-pos");
          }
          row.removeAttribute("data-orbis-conv-row");
          row.removeAttribute("data-orbis-row-wired");
          if (row.style && row.style.removeProperty) {
            row.style.removeProperty("--orbis-conv-pad-right");
          }
        }
      }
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
