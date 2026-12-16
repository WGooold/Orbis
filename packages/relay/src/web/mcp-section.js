/* Interactive dedicated Gemini MCP section controller.
 * Isolated local demonstration grounded in real Orbis Workstation MCP capabilities and design tokens. */

(function () {
  const mount = document.getElementById("mcp-stage");
  if (!mount) return;

  const esc = value => String(value).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
  const shieldSvg = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 4.5 6.5v5.5c0 4.6 3.2 8.2 7.5 9.5 4.3-1.3 7.5-4.9 7.5-9.5V6.5Z"/><path d="m9 12 2 2 4-4"/></svg>';

  const tools = [
    { name: "read_file", desc: "按行读取本地文件，支持返回 SHA-256 指纹校验。" },
    { name: "edit_file", desc: "按上下文精准替换代码片段，内置冲突检测与原子写入。" },
    { name: "write_file", desc: "原子创建或覆盖本地文件，自动补齐父级目录。" },
    { name: "search_files", desc: "按文件名与正则内容检索仓库，自动跳过构建与缓存目录。" },
    { name: "list_directory", desc: "浏览电脑任意目录结构，返回文件类型与大小。" },
    { name: "run_command", desc: "在电脑执行本地命令，短命令直接返回，长任务转入后台。" },
    { name: "command_job", desc: "增量轮询、等待或取消后台长任务的输出流。" },
    { name: "system_info", desc: "返回系统平台、架构、主机名与当前权限模式。" },
  ];

  const scenarios = {
    code: {
      label: "检索并修改代码",
      prompt: "检查我的官网源码，补充 Gemini MCP 独立版面后跑一次单元测试。",
      steps: [
        { tool: "search_files", detail: "定位官网入口与静态资源清单", output: "packages/relay/src/web/index.html\npackages/relay/src/web.ts" },
        { tool: "edit_file", detail: "按 SHA-256 校验原子写入改动", output: "applied 2 edits (sha256 verified)" },
        { tool: "run_command", detail: "运行单元测试验证页面与资源注册", output: "npx vitest run packages/relay/src/site-content.test.ts -> 4 passed" },
      ],
    },
    build: {
      label: "后台长任务轮询",
      prompt: "启动完整项目编译，并在后台持续查看进度。",
      steps: [
        { tool: "run_command", detail: "执行构建命令，超时前自动转后台返回任务 ID", output: "status: running, jobId: job_build_0419" },
        { tool: "command_job", detail: "增量拉取构建日志直到完成", output: "exitCode: 0, built 6 workspace packages in 18.4s" },
      ],
    },
    inspect: {
      label: "排查本机环境",
      prompt: "查看这台电脑的系统环境与当前服务状态。",
      steps: [
        { tool: "system_info", detail: "读取操作系统、芯片架构与当前权限级别", output: "darwin arm64, elevated: false" },
        { tool: "list_directory", detail: "核对项目工作目录与配置清单", output: "packages/, deploy/, shared/, docs/" },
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
      { id: "gemini-web", name: "Gemini Web", scope: "文件读写与命令执行", lastSeen: "刚刚活跃", revoked: false },
      { id: "gemini-app", name: "Gemini App", scope: "代码检索与日志查看", lastSeen: "6 分钟前", revoked: false },
    ],
  };

  function renderLeftPane() {
    if (state.mode === "tools") {
      const current = scenarios[state.scenario] || scenarios.code;
      return `<div class="mcp-pane">
        <div class="mcp-pane-head">
          <h3>本地工具直连调用</h3>
          <small>点击切换真实场景</small>
        </div>
        <div class="mcp-scenario-tabs" role="group" aria-label="选择 Gemini MCP 演示场景">
          ${Object.entries(scenarios).map(([id, item]) => `<button type="button" class="mcp-scenario-btn" data-mcp-scenario="${esc(id)}" aria-pressed="${state.scenario === id}">${esc(item.label)}</button>`).join("")}
        </div>
        <div class="mcp-prompt-bubble">${esc(current.prompt)}</div>
        <div class="mcp-trace-list">
          ${current.steps.map(step => `<div class="mcp-trace-card">
            <div class="mcp-trace-top">
              <code>${esc(step.tool)}</code>
              <span class="mcp-trace-status">已完成</span>
            </div>
            <p>${esc(step.detail)}</p>
            <pre class="mcp-trace-output">${esc(step.output)}</pre>
          </div>`).join("")}
        </div>
      </div>`;
    }

    if (state.mode === "clients") {
      const activeCount = state.clients.filter(c => !c.revoked).length;
      return `<div class="mcp-pane">
        <div class="mcp-pane-head">
          <h3>OAuth 授权与按设备撤销</h3>
          <small>已授权 ${activeCount} 台客户端</small>
        </div>
        <div class="mcp-pairing-card">
          <div class="mcp-pairing-meta">
            <span>一次性配对码</span>
            <code class="mcp-pairing-code">${esc(pairingCodes[state.codeIndex])}</code>
          </div>
          <button type="button" class="mcp-action-btn" data-mcp-refresh-code="1">刷新配对码</button>
        </div>
        <div class="mcp-client-list">
          ${state.clients.map(client => `<div class="mcp-client-card">
            <div class="mcp-client-body">
              <div class="mcp-client-title">
                <strong>${esc(client.name)}</strong>
                <span class="mcp-client-state ${client.revoked ? "is-revoked" : ""}">${client.revoked ? "已撤销" : "已连接"}</span>
              </div>
              <small>${client.revoked ? "令牌已失效，重新接入需再次配对" : `${esc(client.scope)}，${esc(client.lastSeen)}`}</small>
            </div>
            <button type="button" class="mcp-action-btn ${client.revoked ? "is-active" : "is-danger"}" data-mcp-client="${esc(client.id)}">${client.revoked ? "恢复授权" : "撤销"}</button>
          </div>`).join("")}
        </div>
      </div>`;
    }

    return `<div class="mcp-pane">
      <div class="mcp-pane-head">
        <h3>按会话管理员权限</h3>
        <small>${state.adminMode ? "已开启提权" : "默认普通权限"}</small>
      </div>
      <div class="mcp-admin-card">
        <button type="button" class="mcp-admin-switch-row" role="switch" aria-checked="${state.adminMode}" data-mcp-toggle-admin="1">
          <span class="mcp-admin-switch-text">
            <strong>本会话管理员权限</strong>
            <small>${state.adminMode ? "允许执行系统服务与管理员级命令，关闭后立即回收" : "默认以当前用户权限运行，避免越权改动系统目录"}</small>
          </span>
          <span class="mcp-switch-track" aria-hidden="true"><span class="mcp-switch-thumb"></span></span>
        </button>
        <div class="mcp-admin-note" role="status">
          ${state.adminMode
            ? "当前状态：已通过本机系统授权启动独立提权进程，仅对本次连接生效，随时可一键关闭。"
            : "当前状态：普通用户权限，可读写工作区文件并运行常规开发命令，系统级操作保持拦截。"}
        </div>
      </div>
    </div>`;
  }

  function renderRightPane() {
    const activeTool = tools.find(t => t.name === state.selectedTool) || tools[0];
    return `<div class="mcp-pane">
      <div class="mcp-pane-head">
        <h3>零公网暴露安全链路</h3>
        <small>端到端 TLS</small>
      </div>
      <div class="mcp-topology-tray" aria-label="Gemini MCP 安全链路">
        <ol class="mcp-topo-steps">
          <li class="mcp-topo-node">
            <span class="mcp-topo-num">1</span>
            <div class="mcp-topo-text"><strong>Gemini 发起工具调用</strong><small>经独立 OAuth 令牌鉴权，按客户端隔离</small></div>
          </li>
          <li class="mcp-topo-node">
            <span class="mcp-topo-num">2</span>
            <div class="mcp-topo-text"><strong>四层 TLS 穿透中继</strong><small>证书私钥仅保存在电脑本机，中继不解密正文</small></div>
          </li>
          <li class="mcp-topo-node ${state.adminMode ? "is-warning" : ""}">
            <span class="mcp-topo-num">3</span>
            <div class="mcp-topo-text"><strong>电脑本机执行并返回</strong><small>${state.adminMode ? "管理员权限运行中，会话结束自动回收" : "普通用户权限运行，自动校验文件指纹"}</small></div>
          </li>
        </ol>
      </div>
      <div class="mcp-spec-list">
        <div class="mcp-spec-row"><span>传输协议</span><code>Streamable HTTP + TLS SNI</code></div>
        <div class="mcp-spec-row"><span>权限模式</span><strong>${state.adminMode ? "本会话管理员" : "普通用户权限"}</strong></div>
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
              <span class="${state.adminMode ? "mcp-badge-warning" : "mcp-badge-accent"}">${state.adminMode ? "管理员会话" : "MCP 服务"}</span>
            </div>
            <div class="mcp-identity-meta">
              <span class="mcp-status-dot ${activeClients === 0 ? "is-danger" : state.adminMode ? "is-warning" : ""}" aria-hidden="true"></span>
              <span>${activeClients === 0 ? "已暂停接入" : "已连接"}</span>
              <span>已授权 ${activeClients} 台客户端</span>
            </div>
          </div>
        </div>
        <div class="mcp-mode-tabs" role="tablist" aria-label="Gemini MCP 核心能力">
          <button type="button" class="mcp-mode-btn" role="tab" data-mcp-mode="tools" aria-selected="${state.mode === "tools"}">工具执行</button>
          <button type="button" class="mcp-mode-btn" role="tab" data-mcp-mode="clients" aria-selected="${state.mode === "clients"}">授权与撤销</button>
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
