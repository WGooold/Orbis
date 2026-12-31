function isSiteEn() {
  return typeof document !== "undefined" && document.documentElement?.lang === "en";
}

function siteTr(zh, en) {
  return isSiteEn() ? en : zh;
}

const hostPlatforms = {
  windows: {
    label: () => siteTr("Windows 版", "for Windows"),
    chipLabel: () => "Windows",
    requirement: () => "Windows 10 / 11 (x64)",
    pattern: /^OrbisHost-(\d+\.\d+\.\d+)-windows-x64-setup\.exe$/,
    files: data => data.windows,
  },
  "macos-arm64": {
    label: () => siteTr("macOS 版", "for macOS"),
    chipLabel: () => siteTr("macOS，Apple Silicon", "macOS, Apple Silicon"),
    requirement: () => "macOS (Apple Silicon)",
    pattern: /^OrbisHost-(\d+\.\d+\.\d+)-macos-arm64\.dmg$/,
    files: data => data.macos,
  },
  "macos-x64": {
    label: () => siteTr("macOS 版", "for macOS"),
    chipLabel: () => siteTr("macOS，Intel", "macOS, Intel"),
    requirement: () => "macOS (Intel)",
    pattern: /^OrbisHost-(\d+\.\d+\.\d+)-macos-x64\.dmg$/,
    files: data => data.macos,
  },
  "linux-x64": {
    label: () => siteTr("Linux CLI（x64）", "Linux CLI (x64)"),
    chipLabel: () => siteTr("Linux CLI（x64）", "Linux CLI, x64"),
    requirement: () => siteTr("Ubuntu 22.04+（x64），无需图形桌面", "Ubuntu 22.04+ (x64), headless CLI"),
    pattern: /^OrbisHost-(\d+\.\d+\.\d+)-linux-x64-cli\.tar\.gz$/,
    files: data => data.linux,
  },
  "linux-arm64": {
    label: () => siteTr("Linux CLI（ARM64）", "Linux CLI (ARM64)"),
    chipLabel: () => siteTr("Linux CLI（ARM64）", "Linux CLI, ARM64"),
    requirement: () => siteTr("Ubuntu 22.04+（ARM64），无需图形桌面", "Ubuntu 22.04+ (ARM64), headless CLI"),
    pattern: /^OrbisHost-(\d+\.\d+\.\d+)-linux-arm64-cli\.tar\.gz$/,
    files: data => data.linux,
  },
};
const appPlatforms = {
  android: {
    requirement: () => siteTr("Android 手机（APK）", "Android phone (APK)"),
  },
  ios: {
    requirement: () => siteTr("iPhone（iOS）", "iPhone & iPad (iOS)"),
  },
};
let siteData;
let deviceRecommendation;

function formatRecLabel(product, detail) {
  return siteTr(`${product}（${detail}）`, `${product} (${detail})`);
}

function detectDeviceRecommendation(nav = navigator, architecture = "") {
  const ua = typeof nav?.userAgent === "string" ? nav.userAgent : "";
  const platform = typeof nav?.platform === "string" ? nav.platform : "";
  const touchPoints = Number(nav?.maxTouchPoints ?? 0);
  const arch = typeof architecture === "string" ? architecture.toLowerCase() : "";
  // iPadOS may identify as desktop Safari; touch-capable Macs here are iPads.
  if (/iPad|iPhone|iPod/i.test(ua) || (platform === "MacIntel" && touchPoints > 1)) {
    return { card: "app", platform: "ios", label: formatRecLabel("Orbis App", "iOS"), matches: value => value === "ios" };
  }
  if (/Android/i.test(ua)) {
    return { card: "app", platform: "android", label: formatRecLabel("Orbis App", "Android"), matches: value => value === "android" };
  }
  if (/Windows/i.test(ua) || /Win/i.test(platform)) {
    return { card: "host", platform: "windows", label: formatRecLabel("Orbis Host", "Windows"), matches: value => value === "windows" };
  }
  if (/Macintosh|Mac OS X/i.test(ua) || /Mac/i.test(platform)) {
    if (arch === "arm" || /arm64|aarch64/i.test(ua)) {
      return { card: "host", platform: "macos-arm64", label: formatRecLabel("Orbis Host", hostPlatforms["macos-arm64"].chipLabel()), matches: value => value === "macos-arm64" };
    }
    if (arch === "x86") {
      return { card: "host", platform: "macos-x64", label: formatRecLabel("Orbis Host", hostPlatforms["macos-x64"].chipLabel()), matches: value => value === "macos-x64" };
    }
    return {
      card: "host",
      platform: "macos-arm64",
      label: formatRecLabel("Orbis Host", "macOS"),
      hint: siteTr("按芯片选择 Apple Silicon 或 Intel", "choose Apple Silicon or Intel"),
      matches: value => value === "macos-arm64" || value === "macos-x64",
    };
  }
  if (/Linux/i.test(`${ua} ${platform}`)) {
    const target = /aarch64|arm64/i.test(`${ua} ${platform}`) ? "linux-arm64"
      : /x86_64|amd64/i.test(`${ua} ${platform}`) ? "linux-x64" : undefined;
    if (target) {
      return {
        card: "host",
        platform: target,
        label: siteTr(`Orbis Host（${hostPlatforms[target].label()}）`, `Orbis Host (${hostPlatforms[target].label()})`),
        matches: value => value === target,
      };
    }
  }
  return undefined;
}

function compareVersions(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  return b[0] - a[0] || b[1] - a[1] || b[2] - a[2];
}

function hostReleases(platform) {
  const spec = hostPlatforms[platform];
  const files = siteData && Array.isArray(spec.files(siteData)) ? spec.files(siteData) : [];
  return files.flatMap(file => {
    const match = typeof file?.name === "string" ? file.name.match(spec.pattern) : null;
    return match && typeof file.url === "string"
      ? [{ ...file, version: match[1] }] : [];
  }).sort((a, b) => compareVersions(a.version, b.version));
}

function renderRecommendation(hostPlatform, appPlatform) {
  const banner = document.getElementById("device-recommendation");
  const hostCard = document.getElementById("host-card");
  const appCard = document.getElementById("app-card");
  const hostTag = document.getElementById("host-recommend");
  const appTag = document.getElementById("app-recommend");
  if (!banner) return;
  const linuxNotPublished = deviceRecommendation?.platform.startsWith("linux-") &&
    (!siteData || hostReleases(deviceRecommendation.platform).length === 0);
  if (!deviceRecommendation || linuxNotPublished) {
    banner.hidden = true;
    hostCard?.classList.remove("is-recommended");
    appCard?.classList.remove("is-recommended");
    if (hostTag) hostTag.hidden = true;
    if (appTag) appTag.hidden = true;
    return;
  }
  const badge = document.createElement("span");
  badge.className = "recommend-badge";
  badge.textContent = siteTr("当前设备推荐", "Recommended");
  const text = document.createElement("span");
  const strong = document.createElement("strong");
  strong.textContent = deviceRecommendation.label;
  text.append(siteTr("下载 ", "Get "), strong);
  if (deviceRecommendation.hint) text.append(siteTr(`（${deviceRecommendation.hint}）`, ` (${deviceRecommendation.hint})`));
  banner.replaceChildren(badge, text);
  banner.hidden = false;

  const hostMatched = deviceRecommendation.card === "host" && deviceRecommendation.matches(hostPlatform);
  const appMatched = deviceRecommendation.card === "app" && deviceRecommendation.matches(appPlatform);
  hostCard?.classList.toggle("is-recommended", hostMatched);
  appCard?.classList.toggle("is-recommended", appMatched);
  if (hostTag) hostTag.hidden = !hostMatched;
  if (appTag) appTag.hidden = !appMatched;
}

function renderHost(platform, loaded = true) {
  const spec = hostPlatforms[platform] || hostPlatforms.windows;
  const version = document.getElementById("host-version");
  const container = document.getElementById("host-downloads");
  document.getElementById("host-requirement").textContent = spec.requirement();
  container.replaceChildren();
  if (!loaded) {
    container.setAttribute("aria-busy", "true");
    version.textContent = siteTr("正在读取版本…", "Checking version…");
    container.textContent = siteTr("正在读取下载信息…", "Loading download options…");
    return;
  }
  container.setAttribute("aria-busy", "false");
  if (!siteData) {
    version.textContent = siteTr("版本信息暂不可用", "Version unavailable");
    container.textContent = siteTr(
      "暂时无法读取下载信息，请刷新重试或前往 GitHub 版本页。",
      "Unable to load release info. Refresh or grab builds from GitHub Releases.",
    );
    return;
  }
  const releases = hostReleases(platform);
  const latest = releases[0];
  version.textContent = latest ? siteTr(`预览版 ${latest.version}`, `Preview ${latest.version}`) : siteTr("预览包准备中", "Coming soon");
  if (!latest) {
    container.textContent = siteTr(
      "该平台的预览包正在准备，发布后即可在这里下载。",
      "Preview builds for this platform are on the way.",
    );
    return;
  }
  const link = document.createElement("a");
  link.className = "button primary";
  // Linux CLI archives are served by the site, not the desktop download mirror.
  link.href = platform.startsWith("linux-") ? `./downloads/${latest.name}` : latest.url;
  const mb = Number.isFinite(latest.bytes) && latest.bytes > 0 ? (latest.bytes / 1048576).toFixed(0) : "";
  const size = mb ? siteTr(`（${mb} MB）`, ` (${mb} MB)`) : "";
  link.textContent = siteTr(`下载 ${spec.label()}${size}`, `Download ${spec.label()}${size}`);
  container.append(link);
}

function renderApp(platform, loaded = true) {
  const spec = appPlatforms[platform] || appPlatforms.android;
  const version = document.getElementById("app-version");
  const container = document.getElementById("app-downloads");
  document.getElementById("app-requirement").textContent = spec.requirement();
  container.replaceChildren();
  if (!loaded) {
    container.setAttribute("aria-busy", "true");
    version.textContent = siteTr("正在读取版本…", "Checking version…");
    container.textContent = siteTr("正在读取下载信息…", "Loading download options…");
    return;
  }
  container.setAttribute("aria-busy", "false");
  if (!siteData) {
    version.textContent = siteTr("版本信息暂不可用", "Version unavailable");
    container.textContent = siteTr(
      "暂时无法读取下载信息，请刷新重试或前往 GitHub 版本页。",
      "Unable to load release info. Refresh or grab builds from GitHub Releases.",
    );
    return;
  }
  if (platform === "ios") {
    const url = typeof siteData.ios === "string" && /^https:\/\//.test(siteData.ios) ? siteData.ios : undefined;
    const testFlight = url?.startsWith("https://testflight.apple.com/join/");
    version.textContent = url
      ? testFlight ? siteTr("TestFlight 测试版", "TestFlight Beta") : siteTr("iOS 安装入口", "iOS App")
      : siteTr("安装入口暂未提供", "Unavailable");
    if (!url) {
      container.textContent = siteTr("当前发布信息未提供 iOS 安装链接，请留意版本页。", "iOS link unavailable right now. Check GitHub Releases.");
      return;
    }
    const link = document.createElement("a");
    link.className = "button primary";
    link.href = url;
    link.textContent = testFlight ? siteTr("加入 iOS 测试", "Join iOS TestFlight") : siteTr("获取 iOS 版", "Get for iOS");
    container.append(link);
    return;
  }
  if (typeof siteData.android !== "string" || !/^https:\/\//.test(siteData.android)) {
    version.textContent = siteTr("安装入口暂未提供", "Unavailable");
    container.textContent = siteTr("当前发布信息未提供 Android 安装链接。", "Android APK link unavailable right now.");
    return;
  }
  version.textContent = typeof siteData.androidVersion === "string"
    ? siteTr(`预览版 ${siteData.androidVersion}`, `Preview ${siteData.androidVersion}`)
    : siteTr("预览版", "Preview");
  const url = siteData.android;
  const link = document.createElement("a");
  link.className = "button primary";
  link.href = url;
  link.textContent = siteTr("下载 Android 版", "Download Android APK");
  container.append(link);
  if (typeof siteData.androidUniversal === "string" && /^https:\/\//.test(siteData.androidUniversal)) {
    const compat = document.createElement("a");
    compat.className = "button";
    compat.href = siteData.androidUniversal;
    compat.textContent = siteTr("通用兼容版（其他架构）", "Universal APK (other ABIs)");
    container.append(compat);
  }
}

function getPrimaryPlatformMeta(platform) {
  const table = {
    windows: {
      label: siteTr("下载 Windows 版", "Download for Windows"),
      others: siteTr("也支持 macOS / Linux CLI / Android / iOS", "Also on macOS · Linux CLI · Android · iOS"),
    },
    "macos-arm64": {
      label: siteTr("下载 macOS 版", "Download for macOS"),
      others: siteTr("也支持 Intel / Windows / Linux CLI / Android / iOS", "Also on Intel Mac · Windows · Linux CLI · Android · iOS"),
    },
    "macos-x64": {
      label: siteTr("下载 macOS（Intel）", "Download for macOS (Intel)"),
      others: siteTr("也支持 Apple Silicon / Windows / Linux CLI / Android / iOS", "Also on Apple Silicon · Windows · Linux CLI · Android · iOS"),
    },
    "linux-x64": {
      label: siteTr("下载 Linux CLI（x64）", "Download Linux CLI (x64)"),
      others: siteTr("也支持 Linux ARM64 / Windows / macOS / Android / iOS", "Also on Linux ARM64 · Windows · macOS · Android · iOS"),
    },
    "linux-arm64": {
      label: siteTr("下载 Linux CLI（ARM64）", "Download Linux CLI (ARM64)"),
      others: siteTr("也支持 Linux x64 / Windows / macOS / Android / iOS", "Also on Linux x64 · Windows · macOS · Android · iOS"),
    },
    android: {
      label: siteTr("下载 Android 版", "Download for Android"),
      others: siteTr("也支持 Windows / macOS / Linux CLI / iOS", "Also on Windows · macOS · Linux CLI · iOS"),
    },
    ios: {
      label: siteTr("加入 iOS 测试", "Join iOS TestFlight"),
      others: siteTr("也支持 Windows / macOS / Linux CLI / Android", "Also on Windows · macOS · Linux CLI · Android"),
    },
  };
  return table[platform];
}
const releasesFallbackUrl = "https://github.com/WGooold/Orbis/releases";

function resolvePrimaryDownload(hostPlatform) {
  const recommended = deviceRecommendation;
  const fallbackOthers = siteTr("也支持 Windows / macOS / Linux CLI / Android / iOS", "Also on Windows · macOS · Linux CLI · Android · iOS");
  if (!siteData) {
    const meta = recommended ? getPrimaryPlatformMeta(recommended.platform) : undefined;
    return {
      href: releasesFallbackUrl,
      label: meta ? meta.label : siteTr("前往 GitHub 下载", "Download on GitHub"),
      others: meta ? meta.others : fallbackOthers,
      external: true,
    };
  }
  if (recommended?.card === "app") {
    const iosMeta = getPrimaryPlatformMeta("ios");
    if (recommended.platform === "ios") {
      const url = typeof siteData.ios === "string" && /^https:\/\//.test(siteData.ios) ? siteData.ios : undefined;
      if (url) {
        const testFlight = url.startsWith("https://testflight.apple.com/join/");
        return {
          href: url,
          label: testFlight ? siteTr("加入 iOS 测试", "Join iOS TestFlight") : siteTr("获取 iOS 版", "Get for iOS"),
          others: iosMeta.others,
          external: true,
        };
      }
      return {
        href: "#download-drawer",
        label: siteTr("iOS 安装入口暂未提供", "iOS build unavailable"),
        others: iosMeta.others,
        expandDrawer: true,
      };
    }
    const androidMeta = getPrimaryPlatformMeta("android");
    if (typeof siteData.android === "string" && /^https:\/\//.test(siteData.android)) {
      return {
        href: siteData.android,
        label: androidMeta.label,
        others: androidMeta.others,
        external: false,
      };
    }
    return {
      href: "#download-drawer",
      label: siteTr("Android 安装入口暂未提供", "Android APK unavailable"),
      others: androidMeta.others,
      expandDrawer: true,
    };
  }
  const targetPlatform = recommended?.card === "host" ? recommended.platform : hostPlatform;
  const targetRelease = hostReleases(targetPlatform)[0];
  if (targetRelease) {
    const meta = getPrimaryPlatformMeta(targetPlatform);
    return {
      href: targetPlatform.startsWith("linux-") ? `./downloads/${targetRelease.name}` : targetRelease.url,
      label: meta ? meta.label : siteTr(`下载 ${hostPlatforms[targetPlatform].label()}`, `Download ${hostPlatforms[targetPlatform].label()}`),
      others: meta ? meta.others : fallbackOthers,
      external: false,
    };
  }
  if (recommended?.platform.startsWith("linux-")) {
    return {
      href: "#download-drawer",
      label: siteTr("Linux CLI 预览包准备中", "Linux CLI coming soon"),
      others: siteTr("查看全部平台：Windows / macOS / Android / iOS", "All platforms: Windows · macOS · Android · iOS"),
      expandDrawer: true,
    };
  }
  const fallbackRelease = hostReleases(hostPlatform)[0];
  if (fallbackRelease) {
    const meta = getPrimaryPlatformMeta(hostPlatform);
    return {
      href: hostPlatform.startsWith("linux-") ? `./downloads/${fallbackRelease.name}` : fallbackRelease.url,
      label: meta ? meta.label : siteTr(`下载 ${hostPlatforms[hostPlatform].label()}`, `Download ${hostPlatforms[hostPlatform].label()}`),
      others: meta ? meta.others : fallbackOthers,
      external: false,
    };
  }
  return {
    href: releasesFallbackUrl,
    label: siteTr("前往 GitHub 下载", "Download on GitHub"),
    others: fallbackOthers,
    external: true,
  };
}

function renderPrimaryDownload(hostPlatform, loaded = true) {
  const button = document.getElementById("primary-download");
  const label = document.getElementById("primary-download-label");
  const moreText = document.getElementById("download-more-text");
  if (!button || !label) return;
  const spec = resolvePrimaryDownload(hostPlatform);
  button.href = spec.href;
  button.setAttribute("aria-busy", loaded ? "false" : "true");
  button.setAttribute("data-expand-drawer", spec.expandDrawer ? "true" : "false");
  if (spec.external) {
    button.setAttribute("target", "_blank");
    button.setAttribute("rel", "noopener noreferrer");
  } else if (typeof button.removeAttribute === "function") {
    button.removeAttribute("target");
    button.removeAttribute("rel");
  }
  label.textContent = loaded ? spec.label : (deviceRecommendation ? spec.label : siteTr("正在读取下载…", "Checking builds…"));
  if (moreText) moreText.textContent = spec.others;
}

async function loadDownloads() {
  const hostSelect = document.getElementById("host-platform");
  const appSelect = document.getElementById("app-platform");
  if (!hostSelect || !appSelect) return;
  const moreToggle = document.getElementById("download-more-toggle");
  const drawer = document.getElementById("download-drawer");
  const primaryButton = document.getElementById("primary-download");
  function setDrawerOpen(open) {
    if (!drawer || !moreToggle) return;
    drawer.hidden = !open;
    moreToggle.setAttribute("aria-expanded", String(open));
  }
  moreToggle?.addEventListener("click", () => {
    setDrawerOpen(Boolean(drawer?.hidden));
  });
  primaryButton?.addEventListener("click", event => {
    if (primaryButton.getAttribute?.("data-expand-drawer") === "true") {
      event?.preventDefault?.();
      setDrawerOpen(true);
    }
  });

  let hostTouched = false;
  let appTouched = false;
  let resolvedArch = "";
  let loaded = false;
  deviceRecommendation = detectDeviceRecommendation();

  function syncRecommendedSelection() {
    if (!deviceRecommendation) return;
    if (deviceRecommendation.card === "app" && !appTouched) {
      appSelect.value = deviceRecommendation.platform;
    }
    if (deviceRecommendation.card === "host" && !hostTouched &&
        (deviceRecommendation.platform.startsWith("linux-") || !siteData || hostReleases(deviceRecommendation.platform).length > 0)) {
      if (siteData) hostSelect.value = deviceRecommendation.platform;
    }
  }

  function refreshAll() {
    deviceRecommendation = detectDeviceRecommendation(navigator, resolvedArch);
    renderHost(hostSelect.value, loaded);
    renderApp(appSelect.value, loaded);
    renderRecommendation(hostSelect.value, appSelect.value);
    renderPrimaryDownload(hostSelect.value, loaded);
  }

  if (typeof window !== "undefined") window.orbisLang?.subscribe(refreshAll);

  if (deviceRecommendation?.card === "app") appSelect.value = deviceRecommendation.platform;
  renderHost(hostSelect.value, false);
  renderApp(appSelect.value, false);
  renderRecommendation(hostSelect.value, appSelect.value);
  renderPrimaryDownload(hostSelect.value, false);

  hostSelect.addEventListener("change", () => {
    hostTouched = true;
    renderHost(hostSelect.value, loaded);
    renderRecommendation(hostSelect.value, appSelect.value);
  });
  appSelect.addEventListener("change", () => {
    appTouched = true;
    renderApp(appSelect.value, loaded);
    renderRecommendation(hostSelect.value, appSelect.value);
  });

  const archPromise = navigator.userAgentData?.getHighEntropyValues?.(["architecture"])
    .then(values => values?.architecture || "")
    .catch(() => "");

  try {
    const response = await fetch("v1/site", { cache: "no-store" });
    if (!response.ok) throw new Error("unavailable");
    siteData = await response.json();
  } catch {
    siteData = undefined;
  }

  resolvedArch = await Promise.resolve(archPromise);
  loaded = true;
  deviceRecommendation = detectDeviceRecommendation(navigator, resolvedArch);
  syncRecommendedSelection();
  renderHost(hostSelect.value);
  renderApp(appSelect.value);
  renderRecommendation(hostSelect.value, appSelect.value);
  renderPrimaryDownload(hostSelect.value, true);
}

let registrationState;
function renderRegistration() {
  const notice = document.getElementById("registration-status");
  if (!notice) return;
  if (!registrationState) {
    notice.textContent = siteTr("正在读取激活状态…", "Checking activation status…");
    return;
  }
  if (!registrationState.ok) {
    notice.textContent = siteTr("暂时无法确认是否可以注册，请稍后重试。", "Activation status unavailable. Please try again shortly.");
    return;
  }
  const data = registrationState.data;
  notice.textContent = data.enabled
    ? data.qqEmailVerificationRequired
      ? siteTr("激活已开放，在电脑端使用 QQ 邮箱接收验证码。", "Activation is open in Orbis Host (QQ Mail verification required).")
      : siteTr("激活已开放，在电脑端按提示开始。", "Activation is open — follow the prompt in Orbis Host.")
    : siteTr("新用户激活暂未开放，请稍后再试。", "New host activation is temporarily paused. Please check back later.");
  notice.classList.toggle("positive", data.enabled);
}

async function loadRegistration() {
  renderRegistration();
  if (typeof window !== "undefined") window.orbisLang?.subscribe(renderRegistration);
  try {
    const response = await fetch("v1/registration/status", { cache: "no-store" });
    if (!response.ok) throw new Error("unavailable");
    registrationState = { ok: true, data: await response.json() };
  } catch {
    registrationState = { ok: false };
  }
  renderRegistration();
}

void loadDownloads();
void loadRegistration();

function initWechatGroup() {
  const fab = document.getElementById("wechat-fab");
  if (!fab) return;
  const trigger = fab.querySelector("summary");
  const close = document.getElementById("wechat-close");
  function dismiss() {
    if (!fab.open) return;
    fab.open = false;
    trigger?.focus();
  }
  close?.addEventListener("click", dismiss);
  fab.addEventListener("keydown", event => {
    if (event.key === "Escape") { event.stopPropagation(); dismiss(); }
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && fab.open) dismiss();
  });
  document.addEventListener("pointerdown", event => {
    if (fab.open && !fab.contains(event.target)) fab.open = false;
  });
}

initWechatGroup();

// Preferences are local to this device; the system scheme remains live while selected.
function initAppearance() {
  const root = document.documentElement;
  const menu = document.getElementById("appearance-menu");
  if (!menu) return;
  const system = window.matchMedia("(prefers-color-scheme: dark)");
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const follow = document.getElementById("appearance-follow");
  const listeners = new Set();
  let preference = { material: "mist", mode: "system" };
  try {
    const stored = JSON.parse(window.localStorage.getItem("orbis.appearance") || "null");
    if (stored && ["mist", "sage"].includes(stored.material) && ["system", "light", "dark"].includes(stored.mode)) preference = stored;
  } catch { /* A storage-disabled browser still supports appearance for this visit. */ }
  // A preview URL overrides only this visit, without saving a new preference.
  const theme = new URLSearchParams(window.location.search).get("theme");
  if (theme === "light" || theme === "dark") preference.mode = theme;
  function apply() {
    const dark = preference.mode === "dark" || preference.mode === "system" && system.matches;
    const en = root?.lang === "en";
    root.dataset.ob = `${preference.material === "sage" ? "sage-" : ""}${dark ? "dark" : "light"}`;
    follow.checked = preference.mode === "system";
    for (const button of menu.querySelectorAll("button[data-mode]")) {
      button.setAttribute("aria-pressed", String(button.dataset.mode === (dark ? "dark" : "light")));
      button.querySelector(".theme-preview").dataset.ob = `${preference.material === "sage" ? "sage-" : ""}${button.dataset.mode}`;
    }
    for (const button of menu.querySelectorAll("button[data-material]")) {
      button.setAttribute("aria-pressed", String(button.dataset.material === preference.material));
      button.querySelector(".theme-preview").dataset.ob = `${button.dataset.material === "sage" ? "sage-" : ""}${dark ? "dark" : "light"}`;
    }
    document.getElementById("appearance-system").textContent = dark ? (en ? "Dark" : "深色") : (en ? "Light" : "浅色");
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = window.getComputedStyle(root).getPropertyValue("--surface-base").trim();
    for (const listener of listeners) listener();
  }
  function update(patch) {
    preference = { ...preference, ...patch };
    try { window.localStorage.setItem("orbis.appearance", JSON.stringify(preference)); } catch { /* Session preference is sufficient without storage. */ }
    if (!reduced.matches && document.startViewTransition) document.startViewTransition(apply);
    else apply();
  }
  window.orbisAppearance = { current: () => ({ ...preference, dark: preference.mode === "dark" || preference.mode === "system" && system.matches }), update, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
  window.orbisLang?.subscribe?.(apply);
  menu.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (button?.dataset.mode) update({ mode: button.dataset.mode });
    if (button?.dataset.material) update({ material: button.dataset.material });
  });
  follow.addEventListener("change", () => update({ mode: follow.checked ? "system" : system.matches ? "dark" : "light" }));
  system.addEventListener("change", () => { if (preference.mode === "system") apply(); });
  menu.addEventListener("keydown", event => {
    if (event.key === "Escape") { menu.open = false; menu.querySelector("summary").focus(); }
  });
  document.addEventListener("pointerdown", event => { if (!menu.contains(event.target)) menu.open = false; });
  apply();
}

initAppearance();
