/* Interactive dedicated Orbis Bot section controller.
 * Isolated local demonstration using real Orbis Bot catalog metadata and design tokens. */

(function () {
  const mount = document.getElementById("bot-stage");
  if (!mount) return;

  const esc = value => String(value).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

  const engines = [
    { id: "claude", name: "Claude Code", icon: "assets/promo/agents/lobe-claudecode-color.svg", cls: "is-claude" },
    { id: "codex", name: "Codex", icon: "assets/promo/agents/lobe-codex-color.svg", cls: "is-codex" },
    { id: "agy", name: "Antigravity", icon: "assets/promo/agents/antigravity.svg", cls: "is-agy" },
    { id: "pi", name: "Pi", icon: "assets/promo/agents/pi.svg", cls: "is-pi" },
  ];

  const bots = [
    { id: "mochi", name: "米洛", file: "mochi.png", engine: "claude", dir: "/Projects/orbis", role: "发版与全栈主管", memory: "SOUL.md，发版清单与回归基线", skills: ["/skill:release-check", "/skill:skill-creator"] },
    { id: "pixel", name: "诺克", file: "pixel.png", engine: "codex", dir: "/Projects/orbis/packages/host", role: "底层运行时主管", memory: "SOUL.md，Windows 退出链路记录", skills: ["/skill:win-diagnostics", "/skill:test-matrix"] },
    { id: "rocket", name: "奥利", file: "rocket.png", engine: "agy", dir: "/Projects/mobile-app", role: "移动端交互主管", memory: "SOUL.md，Compose 与 SwiftUI 规范", skills: ["/skill:ui-audit", "/skill:motion-check"] },
    { id: "loupe", name: "露娜", file: "loupe.png", engine: "pi", dir: "/Projects/docs-site", role: "审阅与文档主管", memory: "SOUL.md，设计规范与术语表", skills: ["/skill:copy-lint", "/skill:skill-installer"] },
    { id: "boba", name: "琪琪", file: "boba.png", engine: "claude", dir: "/Projects/design-system", role: "设计系统主管", memory: "SOUL.md，四主题对比度基线", skills: ["/skill:token-sync", "/skill:a11y-audit"] },
    { id: "cloud", name: "悠米", file: "cloud.png", engine: "codex", dir: "/Projects/relay-infra", role: "中继与运维主管", memory: "SOUL.md，节点健康与监控", skills: ["/skill:health-watch", "/skill:log-triage"] },
    { id: "pebble", name: "托比", file: "pebble.png", engine: "agy", dir: "/Projects/data-lab", role: "实验与分析主管", memory: "SOUL.md，数据集与脚本约定", skills: ["/skill:benchmark", "/skill:plot-export"] },
    { id: "sprout", name: "奥托", file: "sprout.png", engine: "pi", dir: "/Projects/sandbox", role: "自动化巡检主管", memory: "SOUL.md，夜间任务与省电策略", skills: ["/skill:nightly-tidy", "/skill:skill-creator"] },
  ];

  const state = {
    mode: "dispatch", // dispatch | decision | roster
    botId: "mochi",
    engineOverride: null,
    decisionChoice: null,
    workers: [
      { id: "w1", engine: "claude", name: "Claude Code", task: "定位 Windows 更新退出死锁并提交修复", path: "packages/windows-host/src/app.cpp", status: "运行中", done: false },
      { id: "w2", engine: "codex", name: "Codex", task: "补充受损运行时回归测试并跑通校验", path: "packages/host/src/update.test.ts", status: "运行中", done: false },
    ],
  };

  function currentBot() {
    return bots.find(b => b.id === state.botId) || bots[0];
  }

  function currentEngine() {
    const bot = currentBot();
    const id = state.engineOverride || bot.engine;
    return engines.find(e => e.id === id) || engines[0];
  }

  function renderLeftPane(bot, eng) {
    if (state.mode === "dispatch") {
      const allDone = state.workers.every(w => w.done);
      return `<div class="bot-pane">
        <div class="bot-pane-head">
          <h3>并行派工与结果复验</h3>
          <small>${allDone ? "已完成复验" : "2 个并发任务"}</small>
        </div>
        <div class="bot-user-bubble">修复 Windows 软件更新失败，补齐回归测试后汇总结果。</div>
        <div class="bot-reply">
          <div class="bot-reply-meta">
            <span>${esc(bot.name)}</span>
            <span>${allDone ? "已完成" : "已拆解并派工"}</span>
          </div>
          <p>${allDone ? "两个并行任务已通过测试与构建复验，可直接打包发布。" : "已将排查与回归测试拆为两条并行分支，完成后自动复验汇总。"}</p>
        </div>
        <div class="bot-workers">
          ${state.workers.map(w => {
            const wEng = engines.find(e => e.id === w.engine) || engines[0];
            return `<div class="bot-worker-card">
              <span class="bot-worker-icon"><img src="${wEng.icon}" alt=""></span>
              <div class="bot-worker-body">
                <div class="bot-worker-top">
                  <strong class="bot-engine-tag ${wEng.cls}">${esc(w.name)}</strong>
                  <small>${w.done ? "已完成" : esc(w.status)}</small>
                </div>
                <p>${esc(w.task)}</p>
                <code>${esc(w.path)}</code>
              </div>
              <button type="button" class="bot-worker-action ${w.done ? "is-done" : ""}" data-bot-worker="${esc(w.id)}">${w.done ? "已复验" : "模拟完成"}</button>
            </div>`;
          }).join("")}
        </div>
      </div>`;
    }

    if (state.mode === "decision") {
      const resolved = Boolean(state.decisionChoice);
      const outcomeMap = {
        release: "已确认发布：正在生成安装包校验和并同步更新说明，其他并行任务未中断。",
        build: "已切换为仅构建：跳过线上发布步骤，产物将保存在电脑本地目录。",
        hold: "已暂缓操作：保留当前工作树状态，等待你的下一次指令。",
      };
      return `<div class="bot-pane">
        <div class="bot-pane-head">
          <h3>非阻塞异步决策卡</h3>
          <small>${resolved ? "已处理" : "等待审批"}</small>
        </div>
        <div class="bot-decision-card">
          <div class="bot-decision-head">
            <span class="bot-decision-badge ${resolved ? "is-resolved" : ""}">
              <span class="bot-status-dot ${resolved ? "" : "is-warning"}"></span>
              ${resolved ? "决策已下发" : "等待你的确认"}
            </span>
            <small>不阻塞其他任务</small>
          </div>
          <h4>安装包校验已通过，是否继续发布 0.1.34？</h4>
          <p>Windows 安装包、macOS 镜像与 Linux CLI 均通过签名与校验。你可以直接点选下一步，无需切回电脑。</p>
          <div class="bot-decision-options" role="group" aria-label="决策选项">
            <button type="button" class="bot-decision-btn is-primary" data-bot-decision="release" aria-pressed="${state.decisionChoice === "release"}">确认发布</button>
            <button type="button" class="bot-decision-btn" data-bot-decision="build" aria-pressed="${state.decisionChoice === "build"}">仅保留安装包</button>
            <button type="button" class="bot-decision-btn" data-bot-decision="hold" aria-pressed="${state.decisionChoice === "hold"}">暂缓</button>
          </div>
          ${resolved ? `<div class="bot-decision-result" role="status">${esc(outcomeMap[state.decisionChoice])}</div>` : ""}
        </div>
      </div>`;
    }

    return `<div class="bot-pane">
      <div class="bot-pane-head">
        <h3>项目级多 Bot 分身</h3>
        <small>点击切换形象与目录</small>
      </div>
      <div class="bot-roster" role="group" aria-label="选择 Orbis Bot 形象">
        ${bots.map(b => `<button type="button" class="bot-roster-btn" data-bot-select="${esc(b.id)}" aria-pressed="${b.id === bot.id}">
          <img src="assets/promo/bots/${b.file}" width="36" height="36" alt="">
          <span>${esc(b.name)}</span>
        </button>`).join("")}
      </div>
      <div class="bot-reply">
        <div class="bot-reply-meta">
          <span>${esc(bot.name)}，${esc(bot.role)}</span>
          <span class="bot-engine-tag ${eng.cls}">${esc(eng.name)}</span>
        </div>
        <p>工作目录与记忆文件按项目独立隔离，不会串扰其他仓库的上下文与技能。</p>
      </div>
    </div>`;
  }

  function renderRightPane(bot, eng) {
    const allDone = state.workers.every(w => w.done);
    const step3Done = state.mode === "dispatch" ? allDone : state.mode === "decision" ? Boolean(state.decisionChoice) : true;

    return `<div class="bot-pane">
      <div class="bot-pane-head">
        <h3>实时拓扑与配置</h3>
        <small>独立工作区</small>
      </div>
      <div class="bot-topology-tray" aria-label="执行拓扑">
        <ol class="bot-topo-steps">
          <li class="bot-topo-node is-done">
            <span class="bot-topo-step-num">1</span>
            <div class="bot-topo-text"><strong>手机发出目标</strong><small>离线也可先查看记录与队列</small></div>
          </li>
          <li class="bot-topo-node is-active">
            <span class="bot-topo-step-num">2</span>
            <div class="bot-topo-text"><strong>${esc(bot.name)} 拆解与派工</strong><small>底层引擎 ${esc(eng.name)}，按目录边界调度</small></div>
          </li>
          <li class="bot-topo-node ${step3Done ? "is-done" : "is-active"}">
            <span class="bot-topo-step-num">3</span>
            <div class="bot-topo-text"><strong>${step3Done ? "复验完成并汇报" : "多引擎并行执行中"}</strong><small>${step3Done ? "已通过校验，结果同步到手机" : "遇关键节点推异步决策卡"}</small></div>
          </li>
        </ol>
      </div>
      <div class="bot-inspector">
        <div class="bot-spec-list">
          <div class="bot-spec-row"><span>工作目录</span><code>${esc(bot.dir)}</code></div>
          <div class="bot-spec-row"><span>记忆文件</span><strong>${esc(bot.memory)}</strong></div>
        </div>
        <div class="bot-engine-picker" role="group" aria-label="切换 Bot 底层引擎">
          ${engines.map(item => `<button type="button" class="bot-engine-btn" data-bot-engine="${esc(item.id)}" aria-pressed="${item.id === eng.id}">
            <img src="${item.icon}" width="18" height="18" alt="">
            <span>${esc(item.name)}</span>
          </button>`).join("")}
        </div>
        <div class="bot-skill-tags" aria-label="专属技能">
          ${bot.skills.map(skill => `<span class="bot-skill-tag">${esc(skill)}</span>`).join("")}
        </div>
      </div>
    </div>`;
  }

  function render() {
    const bot = currentBot();
    const eng = currentEngine();
    const waitingDecision = state.mode === "decision" && !state.decisionChoice;

    mount.innerHTML = `<div class="bot-toolbar">
        <div class="bot-identity">
          <div class="bot-avatar-well"><img src="assets/promo/bots/${bot.file}" width="40" height="40" alt=""></div>
          <div class="bot-identity-text">
            <div class="bot-identity-title">
              <strong>${esc(bot.name)}</strong>
              <span class="bot-engine-tag ${eng.cls}">${esc(eng.name)}</span>
            </div>
            <div class="bot-identity-meta">
              <span class="bot-status-dot ${waitingDecision ? "is-warning" : ""}" aria-hidden="true"></span>
              <span>${waitingDecision ? "等待审批" : "运行中"}</span>
              <span>${esc(bot.role)}</span>
            </div>
          </div>
        </div>
        <div class="bot-mode-tabs" role="tablist" aria-label="Orbis Bot 能力演示">
          <button type="button" class="bot-mode-btn" role="tab" data-bot-mode="dispatch" aria-selected="${state.mode === "dispatch"}">并行派工</button>
          <button type="button" class="bot-mode-btn" role="tab" data-bot-mode="decision" aria-selected="${state.mode === "decision"}">异步决策卡</button>
          <button type="button" class="bot-mode-btn" role="tab" data-bot-mode="roster" aria-selected="${state.mode === "roster"}">多 Bot 分身</button>
        </div>
      </div>
      <div class="bot-grid">
        ${renderLeftPane(bot, eng)}
        ${renderRightPane(bot, eng)}
      </div>`;
  }

  mount.addEventListener("click", event => {
    const modeBtn = event.target.closest("[data-bot-mode]");
    if (modeBtn) { state.mode = modeBtn.dataset.botMode; render(); return; }
    const workerBtn = event.target.closest("[data-bot-worker]");
    if (workerBtn) {
      const worker = state.workers.find(w => w.id === workerBtn.dataset.botWorker);
      if (worker) { worker.done = !worker.done; render(); }
      return;
    }
    const decisionBtn = event.target.closest("[data-bot-decision]");
    if (decisionBtn) { state.decisionChoice = decisionBtn.dataset.botDecision; render(); return; }
    const selectBtn = event.target.closest("[data-bot-select]");
    if (selectBtn) { state.botId = selectBtn.dataset.botSelect; state.engineOverride = null; render(); return; }
    const engineBtn = event.target.closest("[data-bot-engine]");
    if (engineBtn) { state.engineOverride = engineBtn.dataset.botEngine; render(); }
  });

  render();
})();
