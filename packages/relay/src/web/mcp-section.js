/* Interactive dedicated Gemini MCP section controller.
 * Isolated local demonstration grounded in real Orbis Workstation MCP capabilities and design tokens. */

(function () {
  const mount = document.getElementById("mcp-stage");
  if (!mount) return;

  const esc = value => String(value).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
  const shieldSvg = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 4.5 6.5v5.5c0 4.6 3.2 8.2 7.5 9.5 4.3-1.3 7.5-4.9 7.5-9.5V6.5Z"/><path d="m9 12 2 2 4-4"/></svg>';

  const tools = [
    { name: "read_file", desc: "按行读取与指纹校验" },
    { name: "edit_file", desc: "上下文精准替换与原子写入" },
    { name: "write_file", desc: "创建或覆盖本地文件" },
    { name: "search_files", desc: "文件名与正文检索" },
    { name: "list_directory", desc: "浏览本地目录结构" },
    { name: "run_command", desc: "执行命令，长任务自动转后台" },
    { name: "command_job", desc: "轮询、等待或取消后台任务" },
    { name: "system_info", desc: "查看系统平台与权限模式" },
  ];

  const scenarios = {
    code: {
      label: "改代码",
      prompt: "更新官网并跑单元测试。",
      steps: [
        { tool: "search_files", output: "packages/relay/src/web/index.html" },
        { tool: "edit_file", output: "applied 2 edits (sha256 ok)" },
        { tool: "run_command", output: "vitest: 23 files, 178 passed" },
      ],
    },
    build: {
      label: "后台构建",
      prompt: "编译项目并持续看进度。",
      steps: [
        { tool: "run_command", output: "running, jobId: job_build_0419" },
        { tool: "command_job", output: "exit 0, 6 packages built (18.4s)" },
      ],
    },
    inspect: {
      label: "查环境",
      prompt: "查看系统信息与项目目录。",
      steps: [
        { tool: "system_info", output: "darwin arm64, elevated: false" },
        { tool: "list_directory", output: "packages/, deploy/, shared/, docs/" },
      ],
    },
  };

  const pairingCodes = ["482 917", "739 204", "615 842", "294 561"];

  const state = {
    mode: "tools", // tools | clients | admin
    scenario: "code",
    selectedTool: "run_command",
    adminMode: false,
    codeIndex: 0,
    clients: [
      { id: "gemini-web", name: "Gemini Web", scope: "读写与命令", lastSeen: "刚刚", revoked: false },
      { id: "gemini-app", name: "Gemini App", scope: "检索与日志", lastSeen: "6 分钟前", revoked: false },
    ],
  };

  function renderLeftPane() {
    if (state.mode === "tools") {
      const current = scenarios[state.scenario] || scenarios.code;
      return `<div class="mcp-pane">
        <div class="mcp-pane-head">
          <h3>本地工具</h3>
          <small>${current.steps.length} 步调用</small>
        </div>
        <div class="mcp-scenario-tabs" role="group" aria-label="选择演示场景">
          ${Object.entries(scenarios).map(([id, item]) => `<button type="button" class="mcp-scenario-btn" data-mcp-scenario="${esc(id)}" aria-pressed="${state.scenario === id}">${esc(item.label)}</button>`).join("")}
        </div>
        <div class="mcp-prompt-bubble">${esc(current.prompt)}</div>
        <div class="mcp-trace-list">
          ${current.steps.map(step => `<div class="mcp-trace-card">
            <div class="mcp-trace-top">
              <code>${esc(step.tool)}</code>
              <span class="mcp-trace-status">已完成</span>
            </div>
            <pre class="mcp-trace-output">${esc(step.output)}</pre>
          </div>`).join("")}
        </div>
      </div>`;
    }

    if (state.mode === "clients") {
      const activeCount = state.clients.filter(c => !c.revoked).length;
      return `<div class="mcp-pane">
        <div class="mcp-pane-head">
          <h3>授权设备</h3>
          <small>${activeCount} 台在线</small>
        </div>
        <div class="mcp-pairing-card">
          <div class="mcp-pairing-meta">
            <span>配对码</span>
            <code class="mcp-pairing-code">${esc(pairingCodes[state.codeIndex])}</code>
          </div>
          <button type="button" class="mcp-action-btn" data-mcp-refresh-code="1">刷新</button>
        </div>
        <div class="mcp-client-list">
          ${state.clients.map(client => `<div class="mcp-client-card">
            <div class="mcp-client-body">
              <div class="mcp-client-title">
                <strong>${esc(client.name)}</strong>
                <span class="mcp-client-state ${client.revoked ? "is-revoked" : ""}">${client.revoked ? "已撤销" : "已连接"}</span>
              </div>
              <small>${client.revoked ? "需重新配对" : `${esc(client.scope)}，${esc(client.lastSeen)}`}</small>
            </div>
            <button type="button" class="mcp-action-btn ${client.revoked ? "is-active" : "is-danger"}" data-mcp-client="${esc(client.id)}">${client.revoked ? "恢复" : "撤销"}</button>
          </div>`).join("")}
        </div>
      </div>`;
    }

    return `<div class="mcp-pane">
      <div class="mcp-pane-head">
        <h3>权限模式</h3>
        <small>${state.adminMode ? "管理员" : "普通权限"}</small>
      </div>
      <div class="mcp-admin-card">
        <button type="button" class="mcp-admin-switch-row" role="switch" aria-checked="${state.adminMode}" data-mcp-toggle-admin="1">
          <span class="mcp-admin-switch-text">
            <strong>本会话管理员权限</strong>
            <small>${state.adminMode ? "仅本次会话有效" : "默认普通用户权限"}</small>
          </span>
          <span class="mcp-switch-track" aria-hidden="true"><span class="mcp-switch-thumb"></span></span>
        </button>
        <div class="mcp-admin-note" role="status">
          ${state.adminMode ? "已开启，关闭或结束会话后自动回收。" : "未开启，系统级操作保持拦截。"}
        </div>
      </div>
    </div>`;
  }

  function renderRightPane() {
    const activeTool = tools.find(t => t.name === state.selectedTool) || tools[0];
    return `<div class="mcp-pane">
      <div class="mcp-pane-head">
        <h3>安全链路</h3>
        <small>TLS 直通</small>
      </div>
      <div class="mcp-topology-tray" aria-label="Gemini MCP 安全链路">
        <ol class="mcp-topo-steps">
          <li class="mcp-topo-node">
            <span class="mcp-topo-num">1</span>
            <div class="mcp-topo-text"><strong>Gemini 发起调用</strong><small>OAuth 独立鉴权</small></div>
          </li>
          <li class="mcp-topo-node">
            <span class="mcp-topo-num">2</span>
            <div class="mcp-topo-text"><strong>四层 TLS 中继</strong><small>只透传密文，私钥留本机</small></div>
          </li>
          <li class="mcp-topo-node ${state.adminMode ? "is-warning" : ""}">
            <span class="mcp-topo-num">3</span>
            <div class="mcp-topo-text"><strong>电脑本机执行</strong><small>${state.adminMode ? "管理员权限（仅本会话）" : "普通用户权限"}</small></div>
          </li>
        </ol>
      </div>
      <div class="mcp-tool-grid" role="group" aria-label="原生工具列表">
        ${tools.map(t => `<button type="button" class="mcp-tool-chip" data-mcp-tool="${esc(t.name)}" aria-pressed="${t.name === activeTool.name}">${esc(t.name)}</button>`).join("")}
      </div>
      <div class="mcp-tool-detail">${esc(activeTool.desc)}</div>
    </div>`;
  }

  function render() {
    const activeClients = state.clients.filter(c => !c.revoked).length;
    mount.innerHTML = `<div class="mcp-toolbar">
        <div class="mcp-identity">
          <div class="mcp-icon-well">${shieldSvg}</div>
          <div class="mcp-identity-text">
            <div class="mcp-identity-title">
              <strong>Orbis Workstation</strong>
              <span class="${state.adminMode ? "mcp-badge-warning" : "mcp-badge-accent"}">${state.adminMode ? "管理员" : "MCP"}</span>
            </div>
            <div class="mcp-identity-meta">
              <span class="mcp-status-dot ${activeClients === 0 ? "is-danger" : state.adminMode ? "is-warning" : ""}" aria-hidden="true"></span>
              <span>${activeClients === 0 ? "已暂停" : "已连接"}</span>
              <span>${activeClients} 台客户端</span>
            </div>
          </div>
        </div>
        <div class="mcp-mode-tabs" role="tablist" aria-label="Gemini MCP 能力">
          <button type="button" class="mcp-mode-btn" role="tab" data-mcp-mode="tools" aria-selected="${state.mode === "tools"}">工具执行</button>
          <button type="button" class="mcp-mode-btn" role="tab" data-mcp-mode="clients" aria-selected="${state.mode === "clients"}">授权撤销</button>
          <button type="button" class="mcp-mode-btn" role="tab" data-mcp-mode="admin" aria-selected="${state.mode === "admin"}">权限控制</button>
        </div>
      </div>
      <div class="mcp-grid">
        ${renderLeftPane()}
        ${renderRightPane()}
      </div>`;
  }

  mount.addEventListener("click", event => {
    const modeBtn = event.target.closest("[data-mcp-mode]");
    if (modeBtn) { state.mode = modeBtn.dataset.mcpMode; render(); return; }
    const scenarioBtn = event.target.closest("[data-mcp-scenario]");
    if (scenarioBtn) { state.scenario = scenarioBtn.dataset.mcpScenario; render(); return; }
    const toolBtn = event.target.closest("[data-mcp-tool]");
    if (toolBtn) { state.selectedTool = toolBtn.dataset.mcpTool; render(); return; }
    const refreshBtn = event.target.closest("[data-mcp-refresh-code]");
    if (refreshBtn) { state.codeIndex = (state.codeIndex + 1) % pairingCodes.length; render(); return; }
    const clientBtn = event.target.closest("[data-mcp-client]");
    if (clientBtn) {
      const target = state.clients.find(c => c.id === clientBtn.dataset.mcpClient);
      if (target) { target.revoked = !target.revoked; render(); }
      return;
    }
    const adminBtn = event.target.closest("[data-mcp-toggle-admin]");
    if (adminBtn) { state.adminMode = !state.adminMode; render(); }
  });

  render();
})();
