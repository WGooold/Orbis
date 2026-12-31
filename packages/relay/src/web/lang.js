(function initOrbisLang() {
  const STORAGE_KEY = "orbis.lang";

  function normalizeTag(value) {
    if (typeof value !== "string") return undefined;
    const tag = value.trim();
    if (!tag) return undefined;
    if (/^en(?:-|$)/i.test(tag)) return "en";
    if (/^zh(?:-|$)/i.test(tag)) return "zh-CN";
    return undefined;
  }

  function resolveSiteLang(options = {}) {
    const { search = "", storage, nav, fallback = "zh-CN" } = options;
    try {
      const queryLang = normalizeTag(new URLSearchParams(search).get("lang"));
      if (queryLang) return queryLang;
    } catch { /* Malformed search string falls back cleanly. */ }

    try {
      const saved = normalizeTag(storage?.getItem?.(STORAGE_KEY));
      if (saved) return saved;
    } catch { /* Private or storage-restricted browsing continues without persistence. */ }

    const candidates = Array.isArray(nav?.languages) && nav.languages.length > 0
      ? nav.languages
      : typeof nav?.language === "string" ? [nav.language] : [];
    for (const entry of candidates) {
      if (typeof entry !== "string" || !entry.trim()) continue;
      return /^zh(?:-|$)/i.test(entry.trim()) ? "zh-CN" : "en";
    }

    return fallback === "en" ? "en" : "zh-CN";
  }

  const root = document.documentElement;
  let current = resolveSiteLang({
    search: window.location?.search || "",
    storage: (() => { try { return window.localStorage; } catch { return undefined; } })(),
    nav: window.navigator,
    fallback: root?.lang || "zh-CN",
  });
  if (root) root.lang = current;

  const listeners = new Set();
  const tr = (zh, en) => (current === "en" ? en : zh);

  function setLeadingText(element, value) {
    if (!element) return;
    const first = element.firstChild;
    if (first && first.nodeType === 3) first.nodeValue = value;
    else element.insertBefore(document.createTextNode(value), first || null);
  }

  function setTrailingText(element, value) {
    if (!element) return;
    const last = element.lastChild;
    if (last && last.nodeType === 3) last.nodeValue = value;
    else element.appendChild(document.createTextNode(value));
  }

  function applyStaticDom() {
    if (root) root.lang = current;
    document.title = tr("Orbis — 其实，你只缺一个远控", "Orbis — Nothing But the Remote");
    const desc = document.querySelector('meta[name="description"]');
    if (desc) {
      desc.setAttribute(
        "content",
        tr("电脑上的 Agent，在手机上继续。", "Use desktop apps one window at a time and chat with your coding agents from your phone."),
      );
    }

    const skip = document.querySelector(".skip-link");
    if (skip) skip.textContent = tr("跳到内容", "Skip to content");

    const brand = document.querySelector(".site-header .brand");
    if (brand) brand.setAttribute("aria-label", tr("Orbis 首页", "Orbis home"));

    const nav = document.querySelector(".site-header nav");
    if (nav) {
      nav.setAttribute("aria-label", tr("主导航", "Primary"));
      const stageLink = nav.querySelector('a[href="#stage"]');
      const agentsLink = nav.querySelector('a[href="#agents"]');
      if (stageLink) stageLink.textContent = tr("原生桌面", "Native Mode");
      if (agentsLink) agentsLink.textContent = tr("多端 Agent", "Agents");
    }

    const headerDownload = document.querySelector('.site-header .button.small[href="#download"]');
    setLeadingText(headerDownload, tr("下载 ", "Download "));

    const appearanceMenu = document.getElementById("appearance-menu");
    if (appearanceMenu) {
      const summary = appearanceMenu.querySelector("summary");
      const popover = appearanceMenu.querySelector(".appearance-popover");
      const heading = appearanceMenu.querySelector(".appearance-popover h2");
      const lightLabel = appearanceMenu.querySelector('button[data-mode="light"] span:last-child');
      const darkLabel = appearanceMenu.querySelector('button[data-mode="dark"] span:last-child');
      const followSpans = appearanceMenu.querySelectorAll(".appearance-follow > span");
      const materials = appearanceMenu.querySelector(".appearance-materials");
      const mistLabel = appearanceMenu.querySelector('button[data-material="mist"] span');
      const sageLabel = appearanceMenu.querySelector('button[data-material="sage"] span');
      if (summary) summary.setAttribute("aria-label", tr("外观", "Appearance"));
      if (popover) popover.setAttribute("aria-label", tr("外观设置", "Appearance"));
      if (heading) heading.textContent = tr("外观", "Appearance");
      if (lightLabel) lightLabel.textContent = tr("浅色", "Light");
      if (darkLabel) darkLabel.textContent = tr("深色", "Dark");
      if (followSpans[1]) followSpans[1].textContent = tr("跟随系统", "Match system");
      if (materials) materials.setAttribute("aria-label", tr("材质", "Finish"));
      if (mistLabel) mistLabel.textContent = tr("雾蓝", "Mist");
      if (sageLabel) sageLabel.textContent = tr("灰绿", "Sage");
    }

    const downloadSection = document.getElementById("download");
    if (downloadSection) {
      downloadSection.setAttribute("aria-label", tr("下载 Orbis", "Download Orbis"));
      const githubSpan = downloadSection.querySelector(".hero-github-link span");
      if (githubSpan) githubSpan.textContent = tr("查看 GitHub 仓库", "View on GitHub");
      setLeadingText(document.querySelector("#host-card .download-kind"), tr("在电脑上 ", "On computer "));
      setLeadingText(document.querySelector("#app-card .download-kind"), tr("在手机上 ", "On phone "));
      const hostRec = document.getElementById("host-recommend");
      const appRec = document.getElementById("app-recommend");
      if (hostRec) hostRec.textContent = tr("当前设备推荐", "Recommended");
      if (appRec) appRec.textContent = tr("当前设备推荐", "Recommended");
      for (const label of downloadSection.querySelectorAll(".platform-select > span")) {
        label.textContent = tr("平台", "Platform");
      }
      const hostSelect = document.getElementById("host-platform");
      if (hostSelect) {
        const optionLabels = {
          windows: "Windows",
          "macos-arm64": tr("macOS（Apple Silicon）", "macOS (Apple Silicon)"),
          "macos-x64": tr("macOS（Intel）", "macOS (Intel)"),
          "linux-x64": tr("Linux CLI（x64）", "Linux CLI (x64)"),
          "linux-arm64": tr("Linux CLI（ARM64）", "Linux CLI (ARM64)"),
        };
        for (const option of hostSelect.options) {
          if (optionLabels[option.value]) option.textContent = optionLabels[option.value];
        }
      }
      setLeadingText(downloadSection.querySelector(".release-link"), tr("所有版本 ", "All releases "));
    }

    const agentsSection = document.getElementById("agents");
    if (agentsSection) {
      const title = document.getElementById("agents-title");
      const intro = agentsSection.querySelector(".intro-text");
      const handset = agentsSection.querySelector(".handset");
      const connected = agentsSection.querySelector(".connected");
      const viewSwitch = agentsSection.querySelector(".view-switch");
      const previewBtn = agentsSection.querySelector('[data-view="preview"]');
      const diffBtn = agentsSection.querySelector('[data-view="diff"]');
      const termBtn = agentsSection.querySelector('[data-view="terminal"]');
      const switchTitle = agentsSection.querySelector(".control-title h3");
      const sessions = document.getElementById("sessions");
      if (title) title.innerHTML = tr("电脑上写的代码，<span>手机上接着改</span>", "Your desktop agents, <span>now in your hand.</span>");
      if (intro) intro.textContent = tr("切换 Agent 会话，审阅代码变更。预览满意了，直接让它跑测试。", "Switch live sessions, inspect diffs, and drag to compare visual changes—then run tests with a tap.");
      if (handset) handset.setAttribute("aria-label", tr("手机会话演示", "Mobile session demo"));
      if (connected) connected.textContent = tr("P2P 直连", "Direct P2P");
      if (viewSwitch) viewSwitch.setAttribute("aria-label", tr("查看会话内容", "Inspect session output"));
      if (previewBtn) previewBtn.textContent = tr("文件预览", "Preview");
      if (diffBtn) diffBtn.textContent = tr("代码变更", "Diff");
      if (termBtn) termBtn.textContent = tr("终端", "Terminal");
      if (switchTitle) switchTitle.textContent = tr("切换会话", "Switch session");
      if (sessions) sessions.setAttribute("aria-label", tr("切换 Agent 会话", "Switch agent session"));
    }

    const botSection = document.getElementById("bot");
    if (botSection) {
      const title = document.getElementById("bot-title");
      const intro = botSection.querySelector(".intro-text");
      const handset = botSection.querySelector(".handset");
      const reset = document.getElementById("bot-reset");
      const request = botSection.querySelector(".conversation > .request");
      const workers = document.getElementById("workers");
      const sheetClose = botSection.querySelector(".sheet-close");
      const progressTitle = botSection.querySelector(".control-title h3");
      const pipeline = document.getElementById("pipeline");
      if (title) title.innerHTML = tr("分头做，<span>关键一步你来定</span>", "Split across agents. <span>You make the call.</span>");
      if (intro) intro.textContent = tr("多个 Agent 在电脑上并行开发，再由另一个模型复核。需要你拍板时，手机会收到决策卡。", "Multiple agents build in isolated worktrees while another model cross-reviews. When a trade-off needs your call, a decision card lands on your phone.");
      if (handset) handset.setAttribute("aria-label", tr("手机派工与决策演示", "Parallel dispatch and decision demo"));
      setTrailingText(reset, tr("重新派工", "Replay"));
      if (request) request.textContent = tr("给相册加个导出功能，再找人复核。", "Add album export and have another model review it.");
      if (workers) workers.setAttribute("aria-label", tr("查看子任务变更", "Inspect worker diffs"));
      setTrailingText(sheetClose, tr("收起变更", "Hide diff"));
      if (progressTitle) progressTitle.textContent = tr("任务进度", "Pipeline");
      if (pipeline) pipeline.setAttribute("aria-label", tr("选择工人查看变更", "Select a worker to inspect its diff"));
    }

    const mcpSection = document.getElementById("mcp");
    if (mcpSection) {
      const title = document.getElementById("mcp-title");
      const intro = mcpSection.querySelector(".intro-text");
      const workbench = mcpSection.querySelector(".workbench");
      const filmStrip = mcpSection.querySelector(".film-strip");
      const returnGallery = mcpSection.querySelector(".return-gallery");
      const demoTag = mcpSection.querySelector(".chat .control-title > span");
      const prompts = document.getElementById("prompts");
      if (title) title.innerHTML = tr("问 Gemini，<span>让电脑动起来</span>", "Ask Gemini. <span>Run it locally.</span>");
      if (intro) intro.textContent = tr("Gemini 通过端到端 TLS 直连电脑。读写代码、跑命令、操作桌面，权限由你掌握。", "Gemini connects straight to your machine over end-to-end TLS to read code, run tests, and drive the desktop—under permissions you control.");
      if (workbench) workbench.setAttribute("aria-label", tr("本地电脑操作演示", "Local computer control demo"));
      if (filmStrip) filmStrip.setAttribute("aria-label", tr("切换照片", "Switch photo"));
      if (returnGallery) returnGallery.textContent = tr("返回相册", "Back to gallery");
      if (demoTag) demoTag.textContent = tr("本地演示", "Live demo");
      if (prompts) prompts.setAttribute("aria-label", tr("发送演示指令", "Try a demo prompt"));
    }

    const footerNotices = document.querySelector('.site-footer a[href="assets/promo/agents/NOTICES.txt"]');
    if (footerNotices) footerNotices.textContent = tr("图标许可", "Icon notices");
    const footerLang = document.getElementById("footer-lang");
    if (footerLang) {
      footerLang.textContent = tr("English", "简体中文");
      footerLang.setAttribute("aria-label", tr("Switch to English", "切换为简体中文"));
    }

    const wechatFab = document.getElementById("wechat-fab");
    if (wechatFab) {
      const trigger = wechatFab.querySelector(".wechat-trigger");
      const triggerLabel = wechatFab.querySelector(".wechat-trigger span");
      const popover = wechatFab.querySelector(".wechat-popover");
      const heading = wechatFab.querySelector(".wechat-popover-head h2");
      const close = document.getElementById("wechat-close");
      const qrImg = wechatFab.querySelector(".wechat-qr-frame img");
      const caption = wechatFab.querySelector(".wechat-caption");
      if (trigger) trigger.setAttribute("aria-label", tr("加入 Orbis 微信交流群", "Join the Orbis WeChat group"));
      if (triggerLabel) triggerLabel.textContent = tr("微信群", "WeChat");
      if (popover) popover.setAttribute("aria-label", tr("Orbis 微信交流群二维码", "Orbis WeChat group QR code"));
      if (heading) heading.textContent = tr("Orbis 交流群", "WeChat Group");
      if (close) close.setAttribute("aria-label", tr("关闭微信群二维码", "Close WeChat QR code"));
      if (qrImg) qrImg.setAttribute("alt", tr("Orbis 微信交流群二维码", "Orbis WeChat group QR code"));
      if (caption) caption.textContent = tr("微信扫码加入交流群", "Scan in WeChat to join (Chinese)");
    }
  }

  function set(next, persist = true) {
    const normalized = next === "en" ? "en" : "zh-CN";
    current = normalized;
    if (root) root.lang = current;
    if (persist) {
      try { window.localStorage?.setItem(STORAGE_KEY, current); } catch { /* Ignore storage denial. */ }
      try {
        const url = new URL(window.location.href);
        if (url.searchParams.has("lang")) {
          url.searchParams.set("lang", current === "en" ? "en" : "zh");
          window.history?.replaceState?.(null, "", `${url.pathname}${url.search}${url.hash}`);
        }
      } catch { /* Relative/test environments without full URL support stay working. */ }
    }
    applyStaticDom();
    for (const listener of listeners) listener(current);
  }

  window.orbisLang = {
    resolve: resolveSiteLang,
    current: () => current,
    isEn: () => current === "en",
    tr,
    set,
    toggle: () => set(current === "en" ? "zh-CN" : "en", true),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  function bindControls() {
    applyStaticDom();
    document.getElementById("footer-lang")?.addEventListener("click", () => window.orbisLang.toggle());
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindControls, { once: true });
  } else {
    bindControls();
  }
})();
