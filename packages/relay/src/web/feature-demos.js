/* Interactive phone demos for new-version Orbis features:
 * - Shared Workspace (host.workspace.v1)
 * - Gemini MCP (L4 TLS SNI relay, per-client revocation, per-session admin mode)
 * - Token Usage & Multi-Account Switching
 * - Extensions (Skills & MCP) & Host Resource Manager
 */

(function () {
  const esc = value => String(value).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
  const icon = name => `<i class="ico i-${name}" aria-hidden="true"></i>`;
  const svg = (path, size = 18) => `<svg class="demo-svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  const getChrome = screen => [...screen.querySelectorAll("#s4-home > .ui-time,#s4-home > .ui-sys")].map(el => el.outerHTML).join("");

  function mountShell(screen, className) {
    const root = document.createElement("div");
    root.className = `design-demo ${className}`;
    root.id = "design-demo";
    screen.append(root);
    return root;
  }

  /* 1. Shared Workspace Demo */
  window.createOrbisWorkspaceDemo = function ({ screen, reduced, onPlayback, onPage }) {
    const root = mountShell(screen, "workspace-demo");
    const chrome = getChrome(screen);

    const tree = {
      "/Projects/orbis": [
        { name: "packages", kind: "dir", meta: "6 个目录", target: "/Projects/orbis/packages" },
        { name: "docs", kind: "dir", meta: "设计规范与架构", target: "/Projects/orbis/docs" },
        { name: "README.md", kind: "file", meta: "4.2 KB", preview: "# Orbis\n\n电脑上的 Agent，在手机上继续。\n支持共享工作区、Orbis Bot 与 Gemini MCP。" },
        { name: "package.json", kind: "file", meta: "2.8 KB", preview: "{\n  \"name\": \"orbis\",\n  \"workspaces\": [\"packages/*\"],\n  \"scripts\": { \"build\": \"tsc -b\" }\n}" },
      ],
      "/Projects/orbis/packages": [
        { name: "host", kind: "dir", meta: "本机服务", target: "/Projects/orbis/packages" },
        { name: "relay", kind: "dir", meta: "中继与官网", target: "/Projects/orbis/packages" },
        { name: "bot-topology.ts", kind: "file", meta: "6.4 KB", preview: "export function projectTopology(workers) {\n  return workers.map(w => ({ id: w.id, state: w.status }));\n}" },
      ],
      "/Projects/orbis/docs": [
        { name: "orbis-design-system.md", kind: "file", meta: "132 KB", preview: "# Orbis 设计规范\n\n1. 一块底板 surface-base\n2. 深度有含义 raised / inset\n3. 彩色只上墨" },
        { name: "release-notes-0.1.34.md", kind: "file", meta: "3.1 KB", preview: "## 0.1.34 修复说明\n\n修复 Windows 受损运行时退出死锁，支持受损安装一键修复。" },
      ],
    };

    const favorites = [
      { label: "orbis", path: "/Projects/orbis" },
      { label: "packages", path: "/Projects/orbis/packages" },
      { label: "docs", path: "/Projects/orbis/docs" },
    ];

    let cwd = "/Projects/orbis";
    let activeFile = "README.md";
    const cached = new Set(["README.md"]);
    let timers = [], playing = false, disposed = false;

    const clearTimers = () => { timers.forEach(t => window.clearTimeout(t)); timers = []; };
    const stop = () => { clearTimers(); if (playing) { playing = false; onPlayback(false); } };

    function render() {
      const items = tree[cwd] || tree["/Projects/orbis"];
      const previewItem = items.find(i => i.kind === "file" && i.name === activeFile) || items.find(i => i.kind === "file");
      const parts = cwd.split("/").filter(Boolean);
      const crumbs = parts.map((part, idx) => {
        const full = "/" + parts.slice(0, idx + 1).join("/");
        const valid = Boolean(tree[full]);
        return `${idx ? '<span class="ws-sep">/</span>' : ""}<button type="button" class="ws-crumb ${idx === parts.length - 1 ? "is-current" : ""}" ${valid ? `data-ws-path="${esc(full)}"` : "disabled"}>${esc(part)}</button>`;
      }).join("");

      root.innerHTML = `${chrome}<div class="demo-content">
        <header class="demo-topbar">
          <h2>共享工作区</h2>
          <span class="fd-pill is-success"><i class="demo-dot"></i>实时同步</span>
        </header>
        <div class="fd-scroll">
          <div class="fd-chips" role="group" aria-label="收藏目录">
            ${favorites.map(fav => `<button type="button" class="fd-chip" data-ws-path="${esc(fav.path)}" aria-pressed="${cwd === fav.path}">${icon("folder")}<span>${esc(fav.label)}</span></button>`).join("")}
          </div>
          <nav class="ws-breadcrumb" aria-label="当前路径">${crumbs}</nav>
          <div class="ws-list">
            ${items.map(item => {
              const isDir = item.kind === "dir";
              const isCached = cached.has(item.name);
              const isSelected = !isDir && previewItem?.name === item.name;
              return `<div class="ws-row ${isSelected ? "is-active" : ""}">
                <button type="button" class="ws-row-main" ${isDir ? `data-ws-path="${esc(item.target)}"` : `data-ws-file="${esc(item.name)}"`}>
                  <span class="ws-ico-slot ${isDir ? "is-folder" : ""}">${icon(isDir ? "folder" : "doc")}</span>
                  <span class="ws-row-text"><strong>${esc(item.name)}</strong><small>${esc(item.meta)}${isCached ? "，已离线缓存" : ""}</small></span>
                </button>
                ${isDir ? "" : `<button type="button" class="ws-dl-btn ${isCached ? "is-cached" : ""}" data-ws-cache="${esc(item.name)}" aria-label="${isCached ? "已离线缓存" : "离线缓存"}">${icon(isCached ? "check" : "download")}</button>`}
              </div>`;
            }).join("")}
          </div>
          ${previewItem ? `<section class="fd-card" aria-label="文件预览">
            <div class="ws-preview-head">
              <strong>${esc(previewItem.name)}</strong>
              <span class="fd-pill ${cached.has(previewItem.name) ? "is-success" : ""}">${cached.has(previewItem.name) ? "已离线可用" : "即时预览"}</span>
            </div>
            <pre class="ws-preview-code">${esc(previewItem.preview)}</pre>
          </section>` : ""}
        </div>
      </div>`;
      onPage("workspace");
    }

    root.addEventListener("click", event => {
      const pathBtn = event.target.closest("[data-ws-path]");
      if (pathBtn) { stop(); cwd = pathBtn.dataset.wsPath; activeFile = ""; render(); return; }
      const fileBtn = event.target.closest("[data-ws-file]");
      if (fileBtn) { stop(); activeFile = fileBtn.dataset.wsFile; render(); return; }
      const cacheBtn = event.target.closest("[data-ws-cache]");
      if (cacheBtn) {
        stop();
        const name = cacheBtn.dataset.wsCache;
        if (cached.has(name)) cached.delete(name); else cached.add(name);
        render();
      }
    });

    function togglePlayback() {
      if (playing) { stop(); return; }
      playing = true; onPlayback(true);
      if (reduced()) { cwd = "/Projects/orbis/docs"; activeFile = "orbis-design-system.md"; cached.add("orbis-design-system.md"); render(); stop(); return; }
      const steps = [
        [200, () => { cwd = "/Projects/orbis"; activeFile = "package.json"; render(); }],
        [1500, () => { cwd = "/Projects/orbis/packages"; activeFile = "bot-topology.ts"; render(); }],
        [2900, () => { cwd = "/Projects/orbis/docs"; activeFile = "orbis-design-system.md"; render(); }],
        [4200, () => { cached.add("orbis-design-system.md"); render(); }],
        [5600, () => { stop(); }],
      ];
      timers = steps.map(([at, fn]) => window.setTimeout(() => { if (!disposed) fn(); }, at));
    }

    render();
    return { togglePlayback, destroy() { disposed = true; stop(); root.remove(); } };
  };

  /* 2. Gemini MCP Demo */
  window.createOrbisMcpDemo = function ({ screen, reduced, onPlayback, onPage }) {
    const root = mountShell(screen, "mcp-demo");
    const chrome = getChrome(screen);
    const shieldSvg = svg('<path d="M12 3 4.5 6.5v5.5c0 4.6 3.2 8.2 7.5 9.5 4.3-1.3 7.5-4.9 7.5-9.5V6.5Z"/><path d="m9 12 2 2 4-4"/>', 20);

    let adminMode = false;
    const clients = [
      { id: "gemini-web", name: "Gemini Web", scope: "读写工作区，运行命令", lastSeen: "刚刚活跃", revoked: false },
      { id: "gemini-mobile", name: "Gemini App", scope: "只读检索，查看日志", lastSeen: "8 分钟前", revoked: false },
    ];
    let logs = [
      { tool: "search_files", target: "packages/relay/src/web", status: "已完成" },
      { tool: "run_command", target: "npm run build", status: "已完成" },
    ];
    let timers = [], playing = false, disposed = false;

    const clearTimers = () => { timers.forEach(t => window.clearTimeout(t)); timers = []; };
    const stop = () => { clearTimers(); if (playing) { playing = false; onPlayback(false); } };

    function render() {
      root.innerHTML = `${chrome}<div class="demo-content">
        <header class="demo-topbar">
          <h2>Gemini MCP</h2>
          <span class="fd-pill is-success"><i class="demo-dot"></i>已连接</span>
        </header>
        <div class="fd-scroll">
          <section class="fd-card">
            <div class="mcp-endpoint">
              <span class="mcp-endpoint-icon">${shieldSvg}</span>
              <div class="mcp-endpoint-text">
                <strong>Orbis Workstation</strong>
                <code>TLS 直通中继，OAuth 独立配对</code>
              </div>
            </div>
            <button type="button" class="mcp-toggle-row" role="switch" aria-checked="${adminMode}" data-mcp-action="toggle-admin">
              <span class="mcp-toggle-text">
                <strong>本会话管理员权限</strong>
                <small>${adminMode ? "已授权系统级命令与服务管理" : "默认普通用户权限，按需单次开启"}</small>
              </span>
              <span class="mcp-switch" aria-hidden="true"><i></i></span>
            </button>
          </section>

          <span class="fd-section-label">已授权客户端</span>
          <section class="fd-card">
            ${clients.map(c => `<div class="mcp-client-row">
              <div class="mcp-client-info">
                <strong>${esc(c.name)}</strong>
                <small>${c.revoked ? "已撤销授权，需重新配对" : `${esc(c.scope)}，${esc(c.lastSeen)}`}</small>
              </div>
              <button type="button" class="mcp-client-action ${c.revoked ? "is-restore" : ""}" data-mcp-client="${esc(c.id)}">${c.revoked ? "恢复" : "撤销"}</button>
            </div>`).join("")}
          </section>

          <span class="fd-section-label">最近工具调用</span>
          <section class="fd-tray">
            ${logs.map(log => `<div class="mcp-log-row"><strong>${esc(log.tool)}</strong><code>${esc(log.target)}</code><span>${esc(log.status)}</span></div>`).join("")}
          </section>
        </div>
      </div>`;
      onPage("mcp");
    }

    root.addEventListener("click", event => {
      const adminBtn = event.target.closest("[data-mcp-action='toggle-admin']");
      if (adminBtn) {
        stop();
        adminMode = !adminMode;
        if (adminMode) logs = [{ tool: "run_command", target: "elevated service restart", status: "已授权" }, ...logs.slice(0, 2)];
        render();
        return;
      }
      const clientBtn = event.target.closest("[data-mcp-client]");
      if (clientBtn) {
        stop();
        const client = clients.find(c => c.id === clientBtn.dataset.mcpClient);
        if (client) { client.revoked = !client.revoked; render(); }
      }
    });

    function togglePlayback() {
      if (playing) { stop(); return; }
      playing = true; onPlayback(true);
      if (reduced()) { adminMode = true; render(); stop(); return; }
      const steps = [
        [200, () => { adminMode = false; clients[1].revoked = false; render(); }],
        [1400, () => { adminMode = true; logs = [{ tool: "run_command", target: "systemctl status orbis", status: "已授权" }, ...logs.slice(0, 2)]; render(); }],
        [2900, () => { clients[1].revoked = true; render(); }],
        [4300, () => { clients[1].revoked = false; adminMode = false; render(); }],
        [5200, () => { stop(); }],
      ];
      timers = steps.map(([at, fn]) => window.setTimeout(() => { if (!disposed) fn(); }, at));
    }

    render();
    return { togglePlayback, destroy() { disposed = true; stop(); root.remove(); } };
  };

  /* 3. Token Usage & Multi-Account Demo */
  window.createOrbisUsageDemo = function ({ screen, reduced, onPlayback, onPage }) {
    const root = mountShell(screen, "usage-demo");
    const chrome = getChrome(screen);

    const ranges = {
      today: { total: "2.4M", cache: "74%", claude: 48, codex: 34, agy: 18 },
      week: { total: "14.8M", cache: "79%", claude: 52, codex: 31, agy: 17 },
      month: { total: "61.2M", cache: "81%", claude: 46, codex: 36, agy: 18 },
    };

    const accounts = [
      { id: "codex-work", agent: "Codex", label: "工作订阅账号", quota: "5 小时余 86%", warn: false, active: true },
      { id: "codex-alt", agent: "Codex", label: "备用订阅账号", quota: "5 小时余 100%", warn: false, active: false },
      { id: "claude-pro", agent: "Claude Code", label: "主账号", quota: "5 小时余 64%", warn: false, active: true },
      { id: "agy-google", agent: "Antigravity", label: "Google 订阅", quota: "余量 28%", warn: true, active: true },
    ];

    let range = "week";
    let timers = [], playing = false, disposed = false;

    const clearTimers = () => { timers.forEach(t => window.clearTimeout(t)); timers = []; };
    const stop = () => { clearTimers(); if (playing) { playing = false; onPlayback(false); } };

    function render() {
      const data = ranges[range];
      root.innerHTML = `${chrome}<div class="demo-content">
        <header class="demo-topbar">
          <h2>用量与账号</h2>
          <span class="fd-pill">本地缓存</span>
        </header>
        <div class="fd-scroll">
          <div class="fd-seg" role="group" aria-label="统计周期">
            <button type="button" data-usage-range="today" aria-pressed="${range === "today"}">今日</button>
            <button type="button" data-usage-range="week" aria-pressed="${range === "week"}">7 天</button>
            <button type="button" data-usage-range="month" aria-pressed="${range === "month"}">30 天</button>
          </div>

          <section class="fd-card">
            <div class="usage-hero">
              <span class="usage-num">${data.total}<small>Tokens</small></span>
              <span class="fd-pill is-success">缓存命中 ${data.cache}</span>
            </div>
            <div class="usage-bars">
              <div class="usage-bar-row">
                <div class="usage-bar-meta"><strong class="agent-claude">Claude Code</strong><span>${data.claude}%</span></div>
                <div class="usage-track is-claude"><i style="width:${data.claude}%"></i></div>
              </div>
              <div class="usage-bar-row">
                <div class="usage-bar-meta"><strong class="agent-codex">Codex</strong><span>${data.codex}%</span></div>
                <div class="usage-track is-codex"><i style="width:${data.codex}%"></i></div>
              </div>
              <div class="usage-bar-row">
                <div class="usage-bar-meta"><strong class="agent-agy">Antigravity</strong><span>${data.agy}%</span></div>
                <div class="usage-track is-agy"><i style="width:${data.agy}%"></i></div>
              </div>
            </div>
          </section>

          <span class="fd-section-label">多账号切换与配额</span>
          <section class="fd-card">
            ${accounts.map(acct => `<button type="button" class="acct-row" data-acct-id="${esc(acct.id)}" aria-pressed="${acct.active}">
              <span class="acct-info"><strong>${esc(acct.agent)} ${esc(acct.label)}</strong><small>${acct.active ? "当前正在使用" : "点按切换到此账号"}</small></span>
              <span class="acct-quota ${acct.warn ? "is-warn" : ""}">${esc(acct.quota)}</span>
            </button>`).join("")}
          </section>
        </div>
      </div>`;
      onPage("usage");
    }

    root.addEventListener("click", event => {
      const rangeBtn = event.target.closest("[data-usage-range]");
      if (rangeBtn) { stop(); range = rangeBtn.dataset.usageRange; render(); return; }
      const acctBtn = event.target.closest("[data-acct-id]");
      if (acctBtn) {
        stop();
        const target = accounts.find(a => a.id === acctBtn.dataset.acctId);
        if (target && target.agent === "Codex") {
          accounts.filter(a => a.agent === "Codex").forEach(a => { a.active = a.id === target.id; });
          render();
        }
      }
    });

    function togglePlayback() {
      if (playing) { stop(); return; }
      playing = true; onPlayback(true);
      if (reduced()) { range = "month"; render(); stop(); return; }
      const steps = [
        [200, () => { range = "today"; render(); }],
        [1500, () => { range = "month"; render(); }],
        [2900, () => { accounts[0].active = false; accounts[1].active = true; render(); }],
        [4300, () => { range = "week"; accounts[0].active = true; accounts[1].active = false; render(); }],
        [5200, () => { stop(); }],
      ];
      timers = steps.map(([at, fn]) => window.setTimeout(() => { if (!disposed) fn(); }, at));
    }

    render();
    return { togglePlayback, destroy() { disposed = true; stop(); root.remove(); } };
  };

  /* 4. Extensions (Skills & MCP) & Resource Manager Demo */
  window.createOrbisExtensionsDemo = function ({ screen, reduced, onPlayback, onPage }) {
    const root = mountShell(screen, "extensions-demo");
    const chrome = getChrome(screen);

    let tab = "skills"; // skills | resources
    const skills = [
      { id: "skill-creator", name: "skill-creator", kind: "内置技能", agents: { claude: true, codex: true, bot: true } },
      { id: "code-review", name: "code-review", kind: "工作区技能", agents: { claude: true, codex: false, bot: true } },
      { id: "github-mcp", name: "github-mcp", kind: "MCP 服务", agents: { claude: true, codex: true, bot: false } },
      { id: "sqlite-mcp", name: "sqlite-mcp", kind: "MCP 服务", agents: { claude: false, codex: true, bot: true } },
    ];
    const procs = [
      { id: "vite", agent: "Claude Code", color: "agent-claude", cmd: "vite dev --port 5173", stat: "CPU 3.2%，内存 184 MB", stopped: false },
      { id: "vitest", agent: "Codex", color: "agent-codex", cmd: "vitest --watch", stat: "CPU 1.4%，内存 242 MB", stopped: false },
      { id: "agy-srv", agent: "Antigravity", color: "agent-agy", cmd: "antigravity-acp", stat: "CPU 0.8%，内存 116 MB", stopped: false },
    ];
    let timers = [], playing = false, disposed = false;

    const clearTimers = () => { timers.forEach(t => window.clearTimeout(t)); timers = []; };
    const stop = () => { clearTimers(); if (playing) { playing = false; onPlayback(false); } };

    function render() {
      root.innerHTML = `${chrome}<div class="demo-content">
        <header class="demo-topbar">
          <h2>扩展与资源</h2>
          <span class="fd-pill">电脑端同步</span>
        </header>
        <div class="fd-scroll">
          <div class="fd-seg" role="group" aria-label="视图切换">
            <button type="button" data-ext-tab="skills" aria-pressed="${tab === "skills"}">技能与 MCP</button>
            <button type="button" data-ext-tab="resources" aria-pressed="${tab === "resources"}">本机资源</button>
          </div>
          ${tab === "skills" ? `<section class="fd-card">
            ${skills.map(s => `<div class="ext-row">
              <div class="ext-meta"><strong>${esc(s.name)}</strong><small>${esc(s.kind)}</small></div>
              <div class="ext-toggles" role="group" aria-label="${esc(s.name)} 启用范围">
                <button type="button" class="ext-agent-btn" style="--ext-color:var(--agent-claude)" data-ext-toggle="${esc(s.id)}:claude" aria-pressed="${s.agents.claude}">CC</button>
                <button type="button" class="ext-agent-btn" style="--ext-color:var(--agent-codex)" data-ext-toggle="${esc(s.id)}:codex" aria-pressed="${s.agents.codex}">CX</button>
                <button type="button" class="ext-agent-btn" style="--ext-color:var(--accent)" data-ext-toggle="${esc(s.id)}:bot" aria-pressed="${s.agents.bot}">Bot</button>
              </div>
            </div>`).join("")}
          </section>` : `<section class="fd-card">
            ${procs.map(p => `<div class="fd-subcard">
              <div class="res-group-head">
                <strong class="${p.color}">${esc(p.agent)}</strong>
                <small>${p.stopped ? "已结束" : esc(p.stat)}</small>
              </div>
              <div class="res-proc-row">
                <div class="res-proc-meta"><code>${esc(p.cmd)}</code><small>${p.stopped ? "内存已释放" : "后台运行中"}</small></div>
                <button type="button" class="res-stop-btn ${p.stopped ? "is-stopped" : ""}" data-proc-id="${esc(p.id)}">${p.stopped ? "恢复" : "结束"}</button>
              </div>
            </div>`).join("")}
          </section>`}
        </div>
      </div>`;
      onPage("extensions");
    }

    root.addEventListener("click", event => {
      const tabBtn = event.target.closest("[data-ext-tab]");
      if (tabBtn) { stop(); tab = tabBtn.dataset.extTab; render(); return; }
      const toggleBtn = event.target.closest("[data-ext-toggle]");
      if (toggleBtn) {
        stop();
        const [id, key] = toggleBtn.dataset.extToggle.split(":");
        const item = skills.find(s => s.id === id);
        if (item) { item.agents[key] = !item.agents[key]; render(); }
        return;
      }
      const procBtn = event.target.closest("[data-proc-id]");
      if (procBtn) {
        stop();
        const proc = procs.find(p => p.id === procBtn.dataset.procId);
        if (proc) { proc.stopped = !proc.stopped; render(); }
      }
    });

    function togglePlayback() {
      if (playing) { stop(); return; }
      playing = true; onPlayback(true);
      if (reduced()) { tab = "resources"; procs[1].stopped = true; render(); stop(); return; }
      const steps = [
        [200, () => { tab = "skills"; skills[1].agents.codex = true; render(); }],
        [1600, () => { tab = "resources"; render(); }],
        [3000, () => { procs[1].stopped = true; render(); }],
        [4500, () => { procs[1].stopped = false; tab = "skills"; render(); }],
        [5200, () => { stop(); }],
      ];
      timers = steps.map(([at, fn]) => window.setTimeout(() => { if (!disposed) fn(); }, at));
    }

    render();
    return { togglePlayback, destroy() { disposed = true; stop(); root.remove(); } };
  };
})();
