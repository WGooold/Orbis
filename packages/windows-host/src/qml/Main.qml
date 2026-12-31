import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Orbis.Host
import "AgentCatalog.js" as AgentCatalog
import "ProviderFlow.js" as ProviderFlow
import "Motion.js" as Motion
import "BotWorkbench.js" as Workbench

ApplicationWindow {
    id: window
    visible: true
    width: 1180; height: 820
    minimumWidth: 1020; minimumHeight: 700
    title: "Orbis Host"
    color: Theme.surfaceBase
        font.pixelSize: Theme.body
    palette.windowText: Theme.ink
    palette.text: Theme.ink
    palette.buttonText: Theme.ink
    palette.base: Theme.surfaceBase
    palette.highlight: Theme.accentSoft
    palette.highlightedText: Theme.ink
    readonly property bool motionEnabled: typeof orbisMotionEnabled === "undefined" || orbisMotionEnabled
    onMotionEnabledChanged: if (!motionEnabled) { pageArrival.stop(); pageContent.entryProgress = 1; themeFade.stop(); themeOverlay.visible = false; themeSnapshot = null }
    readonly property string appearanceThemeId: Theme.themeId
    property var themeSnapshot
    function applyAppearance(material, mode) {
        if (!motionEnabled || !window.visible) { Theme.preferences.material = material; Theme.preferences.mode = mode; return }
        themeFade.stop(); themeOverlay.visible = false
        mainLayout.grabToImage(function(result) {
            themeSnapshot = result; themeOverlay.source = result.url
            themeOverlay.opacity = 1; themeOverlay.visible = true
            Theme.preferences.material = material; Theme.preferences.mode = mode
            themeFade.restart()
        })
    }
    property int page: 0
    property var pageNames: ["概览", "设备", "Agent", "设置", "诊断", "资源", "扩展", "Bot", "用量", "Gemini MCP"]
    // 资源监控已融入概览页，page 5 保留作为「进程明细」与托盘菜单的二级页入口；
    // 设置（3）收在侧边栏底栏图标，诊断（4）收在设置页二级入口；
    // 扩展（Skill 与 MCP）与用量统计收归 Agent 二级页，page 6 / page 8 保留由 Agent 页入口进入；
    // Gemini MCP（9）作为一级导航入口与概览、设备、Agent 同级展示。
    property var sidebarPageOrder: [0, 1, 2, 9]
    readonly property int sidebarActivePage: (window.page === 6 || window.page === 8) ? 2 : window.page === 5 ? 0 : window.page
    Shortcut { sequence: StandardKey.Preferences; onActivated: window.selectPage(3) }
    property var expandedOverviewAgents: ({})
    property var overviewResourceConfirm: null
    property int pendingExtensionsSection: 0
    readonly property var syncedCustomAgents: (host.customAgents && host.customAgents.agents) ? host.customAgents.agents : []
    function syncCustomAgentTheme() {
        Theme.syncCustomAgents(syncedCustomAgents)
    }
    property string usageRange: "7d"
    property string usageAgent: "all"
    property string usageModel: "all"
    property string usageTrendMetric: "tokens"
    property string usageDetailTab: "agent"
    function formatResourceBytes(bytes) {
        var n = Number(bytes || 0)
        if (!isFinite(n) || n <= 0) return "0 MB"
        var gb = 1024 * 1024 * 1024
        var mb = 1024 * 1024
        if (n >= gb) return (n / gb).toFixed(n >= 10 * gb ? 1 : 2) + " GB"
        if (n >= mb) return Math.round(n / mb) + " MB"
        return Math.max(1, Math.round(n / 1024)) + " KB"
    }
    function formatResourceCpu(pct) {
        var n = Number(pct || 0)
        if (!isFinite(n) || n <= 0) return "0.0%"
        return n.toFixed(1) + "%"
    }
    function shortWorkspaceName(cwd) {
        var raw = String(cwd || "").replace(/\\/g, "/").replace(/\/+$/, "")
        if (!raw || raw === "/") return ""
        var idx = raw.lastIndexOf("/")
        return idx >= 0 ? raw.slice(idx + 1) : raw
    }
    function overviewResourceGroups() {
        var snap = host.resourceSnapshot || ({})
        if (snap.agents !== undefined && snap.agents !== null && typeof snap.agents.length === "number") {
            var direct = []
            for (var ai = 0; ai < snap.agents.length; ++ai) direct.push(snap.agents[ai])
            return direct
        }
        var byKind = ({})
        var svcs = snap.sharedServices || []
        for (var i = 0; i < svcs.length; ++i) {
            var svc = svcs[i]
            var k = String(svc.agentKind || "codex")
            if (!byKind[k]) byKind[k] = { id: "agent:" + k, agentKind: k, label: AgentCatalog.hostAgentName(k), isTerminalGroup: false, cpuPercent: 0, memoryBytes: 0, services: [], sessions: [], processes: [] }
            byKind[k].services.push(svc)
            byKind[k].memoryBytes += Number(svc.memoryBytes || 0)
            byKind[k].cpuPercent += Number(svc.cpuPercent || 0)
        }
        var wss = snap.workspaces || []
        for (var w = 0; w < wss.length; ++w) {
            var sessions = wss[w].sessions || []
            for (var s = 0; s < sessions.length; ++s) {
                var sess = sessions[s]
                var sk = String(sess.agentKind || "pi")
                if (!byKind[sk]) byKind[sk] = { id: "agent:" + sk, agentKind: sk, label: AgentCatalog.hostAgentName(sk), isTerminalGroup: false, cpuPercent: 0, memoryBytes: 0, services: [], sessions: [], processes: [] }
                byKind[sk].sessions.push(sess)
                if (sess.pid) {
                    byKind[sk].memoryBytes += Number(sess.memoryBytes || 0)
                    byKind[sk].cpuPercent += Number(sess.cpuPercent || 0)
                }
            }
        }
        var out = []
        var keys = Object.keys(byKind)
        for (var idx = 0; idx < keys.length; ++idx) out.push(byKind[keys[idx]])
        return out
    }
    function overviewAgentResource(kind) {
        var groups = window.overviewResourceGroups()
        for (var i = 0; i < groups.length; ++i) {
            if (!groups[i].isTerminalGroup && groups[i].agentKind === kind) return groups[i]
        }
        return null
    }
    function isOverviewAgentExpanded(kind) { return Boolean(window.expandedOverviewAgents[kind]) }
    function toggleOverviewAgentExpand(kind) {
        var next = Object.assign({}, window.expandedOverviewAgents)
        next[kind] = !next[kind]
        window.expandedOverviewAgents = next
    }
    function askOverviewResourceConfirm(title, detail, actionPayload, destructive) {
        window.overviewResourceConfirm = { title: title, detail: detail, action: actionPayload, destructive: destructive !== false }
        overviewResourceConfirmDialog.open()
    }
    property string revokeId: ""
    property string installKind: ""
    property var installAgentData: ({})
    // “发现可用更新”提示条只在本轮运行里露一次：关掉后仍可从侧边栏圆点和各页面按钮进入。
    property bool updateNoticeDismissed: false
    // HOST-GUIDE-01: the overview carries one next step; only that step's controls take the accent.
    readonly property bool hostOnline: host.state === "connected"
    readonly property bool hostLinking: host.resumePending || host.state === "connecting" || host.state === "reconnecting"
    readonly property bool statusActivatedOnline: host.activated && hostOnline
    readonly property bool statusActivatedLinking: host.activated && hostLinking
    readonly property int onlineDevices: host.devices.filter(function(device) { return device.path === "lan" || device.path === "p2p" || device.path === "relay" }).length
    readonly property var overviewAgents: {
        function agent(kind) { return host.agents.find(a => a.kind === kind) }
        const pi = agent("pi"), codex = agent("codex"), dsh = agent("dsh"), hermes = host.hermesCli
        return [
            {kind: "pi", name: "Pi", installed: pi?.installed, broken: pi?.installedButBroken === true, cliIssue: pi?.cliIssue, data: pi},
            {kind: "codex", name: "Codex", installed: codex?.installed, broken: codex?.installedButBroken === true, cliIssue: codex?.cliIssue, data: codex},
            {kind: "codexDesktop", name: "Codex Desktop", installed: codex?.desktopInstalled, broken: false},
            // A version still being read is not a verdict: only a finished probe can mark Claude broken.
            {kind: "claude", name: "Claude Code", installed: host.claudeDetecting ? undefined : host.claudeInstalled, broken: host.claudeInstalled && !host.claudeCompatible && !host.claudeDetecting, cliIssue: host.claudeCliIssue},
            {kind: "dsh", name: "DeepSeek Harness", installed: dsh?.installed, broken: dsh?.installedButBroken === true, cliIssue: dsh?.cliIssue, data: dsh},
            // DSH-DESKTOP-09: only a Desktop Orbis opened can be attached, so its single action is always opening it from here.
            {kind: "dshDesktop", name: "DeepSeek Desktop", installed: dsh?.desktopInstalled,
             broken: window.dshDesktopBlocked(), opensToFix: true}
        ].concat(window.agentEnabled("openclaw") ? [{kind: "openclaw", name: "OpenClaw", installed: window.openClawReady, broken: false}] : [])
         .concat(window.agentEnabled("hermes")
            ? [{kind: "hermes", name: "Hermes Agent", installed: hermes.installed === true || window.backendFor("hermes")?.ready === true,
                broken: hermes.cliIssue === "unrunnable", cliIssue: hermes.cliIssue, passive: true}]
            : [])
         // KIMI-12: retain the Web startup entry after separating Desktop into its own Agent.
         .concat(host.kimiCodeAvailable ? [{kind: "kimiCode", name: "Kimi Code Web",
            installed: window.backendFor("kimiCode")?.ready === true, broken: false, passive: true}] : [])
         .concat(window.agentEnabled("agyDesktop") ? [{
            kind: "agyDesktop",
            name: "Antigravity Desktop",
            installed: window.agyDesktopState() !== "" ? (window.agyDesktopState() !== "notInstalled" && window.agyDesktopState() !== "unsupported") : host.agySetup.desktopInstalled,
            broken: false
         }] : [])
         .concat(window.agentEnabled("geminiWeb") ? [{kind: "geminiWeb", name: "Gemini Web", installed: true, broken: false}] : [])
         .concat((host.agentEnablement.agents || []).filter(function(agent) {
            return agent.enabled && ["pi", "codex", "codexDesktop", "claude", "dsh", "dshDesktop", "kimiCode", "kimiCodeDesktop", "openclaw", "hermes", "agyDesktop", "geminiWeb"].indexOf(agent.kind) < 0
         }).map(function(agent) {
            const backend = window.backendFor(agent.kind)
            return {kind: agent.kind, name: agent.label, installed: backend?.ready === true || backend?.launchable === true, broken: false, passive: true}
         })).filter(row => window.agentEnabled(row.kind)).sort((a, b) => {
            return window.catalogAgentRows.findIndex(row => row.kind === a.kind)
                - window.catalogAgentRows.findIndex(row => row.kind === b.kind)
         })
    }
    // HOST-PERF-03: a status snapshot can change values without changing which rows
    // exist. Keep the Repeater's model stable so focus, hover and row geometry survive.
    component StableRows: QtObject {
        required property var rows
        required property string keyField
        readonly property var snapshot: {
            const lookup = Object.create(null)
            const orderedKeys = []
            for (const row of rows) {
                const key = String(row[keyField])
                lookup[key] = row
                orderedKeys.push(key)
            }
            return { byKey: lookup, order: JSON.stringify(orderedKeys) }
        }
        readonly property string order: snapshot.order
        readonly property var keys: JSON.parse(order)
        function row(key) { return snapshot.byKey[key] }
    }
    StableRows { id: overviewRows; rows: window.overviewAgents; keyField: "kind" }
    StableRows { id: deviceRows; rows: host.devices; keyField: "deviceId" }
    StableRows { id: enabledRailRows; rows: window.enabledAgentRows; keyField: "kind" }
    StableRows { id: disabledRailRows; rows: window.disabledAgentRows; keyField: "kind" }

    function agentEnabled(kind) {
        if (kind === "kimiCodeDesktop" && !host.kimiDesktopSupported) return false
        const row = (host.agentEnablement.agents || []).find(function(agent) { return agent.kind === kind })
        return row !== undefined && row.enabled === true
    }
    readonly property bool openClawReady: window.backendFor("openclaw")?.ready === true && host.desiredRunning
    readonly property string openClawStateText: openClawConnectionState("已连接")
    readonly property string openClawRecovery: {
        if (window.openClawReady || !host.desiredRunning || host.resumePending) return ""
        const reason = window.backendFor("openclaw")?.reason
        if (reason === "pairing_required") return "请在 OpenClaw 的设备列表批准 Orbis Host，再重新连接 Host。"
        return !reason || reason === "starting" || reason === "backend_not_ready" || reason === "backend_not_attached" ? "" : reason
    }
    function openClawProblem() {
        const phase = host.openClawConnection.phase || ""
        if (!host.desiredRunning) return ["", ""]
        switch (phase) {
        case "pairing_required": return ["待批准", "在该 Gateway 的设备列表中批准 Orbis Host，然后重新连接。"]
        case "pairing_rejected": return ["配对未通过", "重新连接以发起申请，再在 Gateway 端批准。"]
        case "token_missing": return ["缺少令牌", "请填该 Gateway 的认证令牌，不是模型 API Key。"]
        case "token_rejected": return ["令牌未通过", "请核对地址和该 Gateway 当前的令牌，再重新连接。"]
        case "password_missing": return ["缺少密码", "请选择密码认证，并填该 Gateway 的接入密码。"]
        case "password_rejected": return ["密码未通过", "请核对地址和该 Gateway 当前的接入密码，再重新连接。"]
        case "tls_failed": return ["证书未通过", "请检查域名和电脑信任的证书。Host 不会跳过 TLS 校验。"]
        case "access_denied": return ["权限未授予", "请在 Gateway 核对 Orbis Host 的设备授权，或改用已获准的接入权限。"]
        case "incompatible": return ["版本不兼容", "请核对 Host 和 Gateway 版本是否支持同一协议。"]
        case "methods_unavailable": return ["会话接口不可用", "Gateway 未提供 Host 所需的会话接口。请核对 Gateway 版本。"]
        case "rate_limited": return ["连接受限", "Gateway 暂时限制了认证请求，请稍后重连。"]
        case "auth_failed": return ["连接未通过", "请核对 Gateway 地址、运行状态、认证方式和日志。"]
        case "unreachable": return ["无法连接", "请检查 Gateway 是否运行；远程接入还需确认电脑能访问该 WSS 地址。"]
        case "connected": return window.openClawReady ? ["", ""] : ["会话未就绪", "认证已通过，Gateway 尚未确认会话访问。请核对设备授权。"]
        default: return ["", ""]
        }
    }
    function openClawConnectionState(connectedLabel) {
        const problem = openClawProblem()
        return host.openClaw.invalid ? "配置无效"
            : !host.openClaw.url ? "待配置" : host.resumePending ? "正在重新连接"
            : window.openClawReady ? connectedLabel : !host.desiredRunning ? "Host 未连接"
            : window.backendFor("openclaw")?.reason === "pairing_required" ? "待批准"
            : window.startingAgent("openclaw") ? "正在启动" : window.startActionVisible("openclaw") ? "可启动" : (problem[0] || "Gateway 未就绪")
    }
    readonly property int setupStep: ["activate", "connect", "pair", "enable", "install"].indexOf(nextStep)
    readonly property bool setupComplete: host.activated && host.devices.length > 0 && overviewAgents.some(agent => agent.installed && !agent.broken)
    readonly property bool connectionError: host.state === "error" && !host.resumePending
    readonly property string publicPath: !hostOnline ? "" : host.devices.some(device => device.path === "lan") ? "局域网" : host.devices.some(device => device.path === "p2p") ? "P2P" : onlineDevices > 0 ? "中继" : ""
    // HOST-ACTIVITY-05: while the saved activation is still being read, "not activated" is not known yet.
    readonly property string nextStep: !host.activated ? (host.credentialsLoading ? "" : "activate")
        : !hostOnline ? "connect"
        : host.devices.length === 0 ? "pair"
        : agentRows.length && enabledAgentCount === 0 ? "enable"
        : overviewAgents.some(agent => agent.data && (agent.installed === false || agent.broken)) && !overviewAgents.some(agent => agent.installed && !agent.broken) ? "install" : "open"
    function backendFor(kind) { return host.backends.find(function(backend) { return backend.kind === kind }) }
    function openCodeTerminalAvailable(kind) {
        return (kind === "opencode" || kind === "agy") && host.desiredRunning && window.backendFor(kind)?.ready === true
    }
    readonly property bool kimiStartAvailable: host.kimiCodeAvailable && host.kimiCodeEnabled && host.desiredRunning
        && window.backendFor("kimiCode")?.launchable === true && window.backendFor("kimiCode")?.ready !== true
    readonly property bool kimiDesktopStartAvailable: host.kimiDesktopSupported && window.agentEnabled("kimiCodeDesktop") && host.desiredRunning
        && window.backendFor("kimiCodeDesktop")?.launchable === true && window.backendFor("kimiCodeDesktop")?.ready !== true
    function isKimiKind(kind) { return kind === "kimiCode" || kind === "kimiCodeDesktop" }
    function localServiceAgent(kind) { return kind === "agy" || kind === "opencode" || kind === "openclaw" || kind === "hermes" || window.isKimiKind(kind) }
    function startActionVisible(kind) {
        if (kind === "kimiCode") return window.kimiStartAvailable
        if (kind === "kimiCodeDesktop") return window.kimiDesktopStartAvailable
        if (!window.localServiceAgent(kind) || !host.desiredRunning) return false
        if (kind === "hermes" && (host.hermesRemote.host || host.hermesRemote.invalid)) return false
        if (kind === "openclaw" && (host.openClaw.invalid || !(host.openClaw.url || "").startsWith("ws://127.0.0.1:"))) return false
        const backend = window.backendFor(kind)
        return backend?.launchable === true && backend.ready !== true
    }
    function startingAgent(kind) {
        return kind === "kimiCode" ? host.kimiCodeState === "starting" : kind === "kimiCodeDesktop" ? host.kimiCodeDesktopState === "starting" : window.localServiceAgent(kind) && window.backendFor(kind)?.reason === "starting"
    }
    function kimiStatusText(kind) {
        if (!host.desiredRunning) return "未连接"
        const state = kind === "kimiCodeDesktop" ? host.kimiCodeDesktopState : host.kimiCodeState
        return ({ connected: "已接入", connecting: "正在连接", starting: "正在启动", not_installed: "未安装",
            not_running: window.startActionVisible(kind) ? "可启动" : kind === "kimiCodeDesktop" ? "未连接" : "服务未启动",
            ambiguous: "有多个实例", unauthorized: "认证失败", unsupported: "版本不支持", unsafe: "配置不安全", unavailable: "暂不可用" })[state] || "未连接"
    }
    /** Whether a phone can use this Agent through the running Host right now. */
    function agentReachable(agent) {
        if (!agent.installed || agent.broken || !window.hostOnline) return false
        // 该 Agent 的后端在后台准备时手机还用不了它；其余 Agent 不受影响。
        if (window.preparing(agent.kind)) return false
        var backend = window.backendFor(agent.kind)
        if (agent.kind === "openclaw") return window.openClawReady
        if (agent.kind === "codexDesktop" && window.codexDesktopState() !== "attached") return false
        if (agent.kind === "agyDesktop" && window.agyDesktopState() === "error") return false
        return backend === undefined || backend.launchable === true || backend.ready === true
    }
    function agentCliDetecting(kind) {
        return kind === "claude" ? host.claudeDetecting : kind === "hermes" ? host.hermesCli.detecting === true : window.activityKinds.indexOf("agents") >= 0
    }
    function agentCliHint(agent) {
        // HOST-CLI-DISCOVERY-01: no recovery hint before detection settles, or for a healthy CLI with an offline Host.
        if (!host.bridgeReady || window.agentCliDetecting(agent.kind)) return ""
        if (agent.cliIssue === "missing") return "未在终端或常见安装位置找到 " + agent.name + "。如果已安装，点击圆点填写 CLI 路径；否则请先安装。"
        if (agent.cliIssue === "unrunnable") return agent.name + " 的 CLI 入口已失效或无法运行。请检查原命令，或点击圆点指定可用路径。"
        if (agent.cliIssue === "unsupported") return agent.name + " 能运行，但此版本不支持终端接入。请更新原安装，或点击圆点指定兼容版本。"
        return ""
    }
    function showAgentEntry(agent) {
        agentEntryDialog.kind = agent.kind
        agentEntryDialog.error = ""
        agentEntryPath.text = host.agentEntryOverrides[agent.kind] || ""
        agentEntryDialog.open()
    }
    function agentPhoneState(agent, sessions) {
        if (agent.kind === "codexDesktop" && window.codexDesktopNeedsAttention) return window.codexDesktopLabel()
        if (agent.kind === "agyDesktop" && window.agyDesktopNeedsAttention) return window.agyDesktopLabel()
        if (agent.kind === "openclaw" && !window.agentReachable(agent)) return window.openClawStateText
        if (window.isKimiKind(agent.kind) && !window.agentReachable(agent)) return window.kimiStatusText(agent.kind)
        if (window.localServiceAgent(agent.kind) && window.startActionVisible(agent.kind)) return window.startingAgent(agent.kind) ? "正在启动" : "可启动"
        if (agent.passive && !window.agentReachable(agent)) return "未接入"
        // 检测在跑时列表里是旧结论：不标记就会把“还没测完”读成“不能用了”。Claude 有自己的检测。
        if (!host.bridgeReady || window.agentCliDetecting(agent.kind)) return "检测中"
        if (agent.cliIssue === "unrunnable") return "入口不可用"
        if (agent.installed === false) return "未安装"
        if (agent.installed !== true) return "等待检测"
        if (agent.kind === "dshDesktop" && host.dshDesktopOpen === "waiting") return "等待退出"
        if (agent.broken) return agent.kind === "claude" ? "需升级" : agent.kind === "dshDesktop" ? window.dshDesktopShortState() : "需要修复"
        if (window.hostLinking) return "正在连接"
        if (!window.hostOnline) return "连接后手机可用"
        // 后台准备（Codex 终端服务端首次安装或 CLI 升级后约一百多 MB；Claude 插件登记；DeepSeek 后端）不挡连接。
        if (agent.kind === "codex" && window.codexTerminalPreparing) return window.codexTerminalProgressText()
        if (window.preparing(agent.kind)) return "正在准备"
        if (!window.agentReachable(agent)) return "手机暂不可用"
        return sessions > 0 ? "手机上 " + sessions + " 个会话" : "手机可用"
    }
    function agentPhoneStateColor(agent) {
        if (agent.kind === "codexDesktop" && window.codexDesktopNeedsAttention) return window.codexDesktopColor()
        if (agent.kind === "agyDesktop" && window.agyDesktopNeedsAttention) return window.agyDesktopColor()
        if (window.agentReachable(agent)) return Theme.success
        if (!host.bridgeReady || window.agentCliDetecting(agent.kind)) return Theme.inkMuted
        if (agent.cliIssue === "unrunnable" || agent.broken || (agent.kind === "openclaw" && (host.openClaw.invalid || !host.openClaw.url)) || (agent.kind === "dshDesktop" && host.dshDesktopOpen === "waiting")) return Theme.warning
        if (agent.installed === false || !window.hostOnline) return Theme.inkFaint
        return Theme.inkMuted
    }
    // Unknown installation is not an install verdict: keep the action descriptive but disabled until detection settles.
    function overviewAgentActionText(agent, installable) {
        if (agent.kind === "geminiWeb") return window.geminiWebActionText()
        if ((agent.kind === "opencode" || agent.kind === "agy") && window.openCodeTerminalAvailable(agent.kind)) return "打开终端"
        if (window.startActionVisible(agent.kind)) return window.startingAgent(agent.kind) ? "正在启动" : "启动"
        if (agent.kind === "openclaw") return "配置"
        if (agent.installed === false) return installable ? (agent.broken ? "修复" : "安装") : "打开"
        if (agent.installed === true && agent.broken && installable && agent.opensToFix !== true) return "修复"
        if (agent.installed === true) return "打开"
        return window.agentPhoneState(agent, 0)
    }
    function overviewAgentActionEnabled(agent, installable) {
        if (agent.kind === "geminiWeb") return host.bridgeReady && host.desiredRunning && (window.geminiWebState() === "waitingExtension" ? !!host.geminiWeb.extensionPath : !host.busy)
        if (agent.kind === "opencode" || agent.kind === "agy") return window.canEditAgent
            && (window.openCodeTerminalAvailable(agent.kind) || (window.startActionVisible(agent.kind) && !window.startingAgent(agent.kind)))
        if (window.startActionVisible(agent.kind)) return host.bridgeReady && !host.busy && !window.startingAgent(agent.kind)
        return host.bridgeReady && !host.busy && (agent.installed === true || (agent.installed === false && installable))
    }
    function overviewAgentActionPrimary(agent, installable) {
        if (window.connectionError) return false
        if (agent.installed === true && (!agent.broken || agent.opensToFix === true) && window.nextStep === "open") return true
        const needsInstallOrRepair = agent.installed === false ||
            agent.installed === true && agent.broken && agent.opensToFix !== true
        return needsInstallOrRepair && installable && window.nextStep === "install"
    }
    readonly property var codexTerminalState: host.codexTerminal || ({})
    // 进行中的操作来自 host.activity（桥命令逐个登记），是所有按钮变灰的统一原因。
    // 命令现在会并行（HOST-LANE-01），所以按钮读 activityKinds 判断自己的那一项是否在跑。
    readonly property var activity: host.activity || ({})
    readonly property string activityKind: window.activity.kind || ""
    readonly property string activityText: window.activity.text || ""
    readonly property var activityKinds: host.activityKinds || []
    function preparationOf(kind) { return (host.preparations || ({}))[kind] || ({}) }
    function preparing(kind) { return window.preparationOf(kind).state === "preparing" }
    readonly property bool codexTerminalPreparing: window.codexTerminalState.state === "preparing"
    function codexTerminalProgressText() {
        var received = Number(window.codexTerminalState.receivedBytes || 0)
        var total = Number(window.codexTerminalState.totalBytes || 0)
        return total > 0 ? "准备中 " + Math.floor(Math.min(1, received / total) * 100) + "%" : "正在准备"
    }
    /** Claude 检测未完成时不能用“未安装”当结论；这与 Host 侧的 detecting 对齐。 */
    function claudeStateText() {
        if (host.claudeDetecting) return "检测中"
        if (!host.claudeInstalled) return "尚未安装"
        if (host.claudeCompatible) return "可用"
        return host.claudeVersion ? "需升级" : "版本未确认"
    }
    function openOverviewAgent(kind) {
        if (kind === "geminiWeb") {
            if (window.geminiWebExtensionOutdated()) host.updateGeminiWebExtension()
            else if (window.geminiWebState() === "waitingExtension") window.openGeminiWebSetupDialog()
            else host.openAgent("geminiWeb")
        } else if (kind === "opencode" || kind === "agy") {
            if (!window.canEditAgent || !window.agentEnabled(kind)) return
            if (window.openCodeTerminalAvailable(kind)) host.openAgentTui(kind)
            else if (window.startActionVisible(kind) && !window.startingAgent(kind)) host.openAgent(kind)
        } else if (kind === "openclaw" && !window.startActionVisible(kind)) window.goAgent(kind)
        else if (kind === "pi" || kind === "codex" || kind === "claude") host.openAgentTui(kind)
        else host.openAgent(kind)
    }
    function agentName(kind) { return AgentCatalog.hostAgentName(kind) }
    // Codex Desktop 接入卡只是把 Host 下发的分档换成人话；文案本身全部来自 Host，
    // 两个客户端不各自拼，免得同一件事在电脑和手机上说法不一。
    function codexDesktopState() { return (host.codexDesktop && host.codexDesktop.state) ? host.codexDesktop.state : "" }
    readonly property bool codexDesktopNeedsAttention: host.bridgeReady && ["error", "closed"].indexOf(window.codexDesktopState()) !== -1
    function codexDesktopLabel() { return ({attached:"已接入", closed:"未接入", notInstalled:"未安装", unsupported:"不可用", error:"接入失败"})[window.codexDesktopState()] || (!host.bridgeReady ? "未知" : window.hostOnline ? "正在检测" : "未连接") }
    function codexDesktopColor() { return ({attached:Theme.success, closed:Theme.warning, error:Theme.danger, notInstalled:Theme.inkMuted, unsupported:Theme.inkMuted})[window.codexDesktopState()] || Theme.inkMuted }
    function piAgent() { return host.agents.find(a => a.kind === "pi") || {} }
    function codexDesktopReason() { return (host.codexDesktop && host.codexDesktop.reason) ? host.codexDesktop.reason : "" }
    // Antigravity Desktop（ADR-0121）：通过全局插件 Sidecar + Hooks 桥接；未运行时仍可读取会话历史并在手机发消息时按需唤醒。
    function agyDesktopState() { return (host.agyDesktop && host.agyDesktop.state) ? host.agyDesktop.state : "" }
    readonly property bool agyDesktopNeedsAttention: host.bridgeReady && window.agyDesktopState() === "error"
    function agyDesktopLabel() { return ({attached:"已接入", closed:"待唤醒", notInstalled:"未安装", unsupported:"不可用", error:"接入失败"})[window.agyDesktopState()] || (!host.bridgeReady ? "未知" : window.hostOnline ? "正在检测" : "未连接") }
    function agyDesktopColor() { return ({attached:Theme.success, closed:Theme.warning, error:Theme.danger, notInstalled:Theme.inkMuted, unsupported:Theme.inkMuted})[window.agyDesktopState()] || Theme.inkMuted }
    function agyDesktopReason() { return (host.agyDesktop && host.agyDesktop.reason) ? host.agyDesktop.reason : "" }
    property string selectedGeminiWebBrowser: ""
    property bool geminiWebSetupOpenedOnce: false
    function geminiWebState() { return (host.geminiWeb && host.geminiWeb.state) ? host.geminiWeb.state : "" }
    function geminiWebExtensionOnline() {
        var st = window.geminiWebState()
        return st === "attached" || st === "noGeminiTab" || st === "blocked"
    }
    function geminiWebExtensionOutdated() {
        return !!(host.geminiWeb && host.geminiWeb.extensionOutdated === true)
    }
    function geminiWebLabel() {
        var st = window.geminiWebState()
        if (window.geminiWebExtensionOutdated() && (st === "attached" || st === "noGeminiTab" || st === "waitingExtension")) return "扩展可更新"
        return ({attached:"已连接", noGeminiTab:"桥已就绪", waitingExtension:"待连接扩展", blocked:"需网页登录/验证", error:"接入失败"})[st] || (!host.bridgeReady ? "未知" : window.hostOnline ? "正在检测" : "未连接")
    }
    function geminiWebColor() {
        var st = window.geminiWebState()
        if (window.geminiWebExtensionOutdated() && (st === "attached" || st === "noGeminiTab" || st === "waitingExtension")) return Theme.warning
        return ({attached:Theme.success, noGeminiTab:Theme.success, waitingExtension:Theme.warning, blocked:Theme.warning, error:Theme.danger})[st] || Theme.inkMuted
    }
    function geminiWebReason() { return (host.geminiWeb && host.geminiWeb.reason) ? host.geminiWeb.reason : "" }
    function geminiWebActionText() {
        if (window.geminiWebExtensionOutdated()) return "更新扩展"
        return window.geminiWebState() === "waitingExtension" ? "连接浏览器" : window.geminiWebState() === "noGeminiTab" ? "打开 Gemini" : "打开网页"
    }
    function geminiWebBrowserOptions() {
        var list = (host.geminiWeb && host.geminiWeb.browsers && host.geminiWeb.browsers.length > 0) ? host.geminiWeb.browsers : null
        if (list) return list
        return Qt.platform.os === "windows"
            ? [{kind: "edge", label: "Microsoft Edge", shortLabel: "Edge", extensionsUrl: "edge://extensions"},
               {kind: "chrome", label: "Google Chrome", shortLabel: "Chrome", extensionsUrl: "chrome://extensions"}]
            : [{kind: "chrome", label: "Google Chrome", shortLabel: "Chrome", extensionsUrl: "chrome://extensions"},
               {kind: "edge", label: "Microsoft Edge", shortLabel: "Edge", extensionsUrl: "edge://extensions"}]
    }
    function effectiveGeminiWebBrowserKind() {
        var opts = window.geminiWebBrowserOptions()
        if (window.selectedGeminiWebBrowser) {
            for (var i = 0; i < opts.length; ++i) {
                if (opts[i].kind === window.selectedGeminiWebBrowser) return window.selectedGeminiWebBrowser
            }
        }
        var connected = (host.geminiWeb && host.geminiWeb.connectedBrowser) ? String(host.geminiWeb.connectedBrowser) : ""
        if (connected) return connected
        var preferred = (host.geminiWeb && host.geminiWeb.preferredBrowser) ? String(host.geminiWeb.preferredBrowser) : ""
        if (preferred) return preferred
        return opts.length > 0 ? opts[0].kind : (Qt.platform.os === "windows" ? "edge" : "chrome")
    }
    function currentGeminiWebBrowser() {
        var target = window.effectiveGeminiWebBrowserKind()
        var opts = window.geminiWebBrowserOptions()
        for (var i = 0; i < opts.length; ++i) {
            if (opts[i].kind === target) return opts[i]
        }
        if (target === "edge") return {kind: "edge", label: "Microsoft Edge", shortLabel: "Edge", extensionsUrl: "edge://extensions"}
        if (target === "arc") return {kind: "arc", label: "Arc", shortLabel: "Arc", extensionsUrl: "arc://extensions"}
        if (target === "brave") return {kind: "brave", label: "Brave", shortLabel: "Brave", extensionsUrl: "brave://extensions"}
        if (target === "chromium") return {kind: "chromium", label: "Chromium", shortLabel: "Chromium", extensionsUrl: "chrome://extensions"}
        return {kind: "chrome", label: "Google Chrome", shortLabel: "Chrome", extensionsUrl: "chrome://extensions"}
    }
    function openGeminiWebSetupDialog() {
        window.selectedGeminiWebBrowser = ""
        if (!window.geminiWebExtensionOnline()) window.geminiWebSetupOpenedOnce = false
        geminiWebSetupDialog.open()
    }
    // DeepSeek Desktop（ADR-0076）：分档与原因都来自 Host；概览只给短状态，下一步始终是从这里打开。
    function dshDesktopState() { return (host.dshDesktop && host.dshDesktop.state) ? host.dshDesktop.state : "" }
    function dshDesktopBlocked() { return ["running", "incompatible", "error"].indexOf(window.dshDesktopState()) >= 0 }
    function dshDesktopShortState() { return ({running:"需由 Orbis 打开", incompatible:"版本不兼容", error:"接入失败"})[window.dshDesktopState()] || "" }
    function dshDesktopLabel() { return ({attached:"已接入", closed:"未接入", running:"未接入", notInstalled:"未安装", unsupported:"不可用", incompatible:"版本不兼容", error:"接入失败"})[window.dshDesktopState()] || (!host.bridgeReady ? "未知" : window.hostOnline ? "正在检测" : "未连接") }
    function dshDesktopColor() { return ({attached:Theme.success, closed:Theme.warning, running:Theme.warning, incompatible:Theme.danger, error:Theme.danger})[window.dshDesktopState()] || Theme.inkMuted }
    function dshDesktopReason() { return (host.dshDesktop && host.dshDesktop.reason) ? host.dshDesktop.reason : "" }
    function installationStage() {
        if (host.agentInstallKind === "claude" && host.agentInstallStage === "downloading") return "正在更新到最新版本"
        return ({queued:"准备安装", resolving:"检查安装位置", downloading:"下载与安装依赖", verifying:"验证 CLI 和版本", activating:"保存新版本", restarting:"正在重启 Agent 后台", restartFailed:"已更新，后台需手动重启", cancelling:"正在取消并清理", cancelled:"已取消", error:"安装失败", done:"安装完成"})[host.agentInstallStage] || ""
    }
    function showAgentInstaller(agent) { installKind = agent.kind; installAgentData = agent; installDialog.open() }
    function batchAgentTargets() {
        var targets = host.agents.filter(a => window.agentEnabled(a.kind) && (!a.installed || a.updateAvailable || a.installedButBroken))
        if (window.agentEnabled("claude") && host.claudeInstalled && !host.claudeDetecting && (host.claudeUpdateAvailable || !host.claudeCompatible)) targets.push({kind: "claude"})
        return targets
    }
    function showAgentBatch() { batchInstallDialog.open() }
    function closeAgentDialogs() { installDialog.close(); batchInstallDialog.close() }
    property string selectedAgent: ""
    property var selectedAgents: []
    property string agentSelectionAnchor: ""
    property string previewProviderId: ""
    property var agentFeedback: ({})
    // The Host details page names this entry by its Web UI; keep the shared wire catalog unchanged for older clients.
    readonly property var catalogAgentRows: (host.agentEnablement.agents || []).map(row => {
        const nextLabel = AgentCatalog.hostDisplayLabel(row.kind, row.label)
        return nextLabel !== row.label ? Object.assign({}, row, {label: nextLabel}) : row
    })
    readonly property var enabledAgentRows: catalogAgentRows.filter(row => row.enabled === true)
    readonly property var disabledAgentRows: catalogAgentRows.filter(row => row.enabled !== true)
    readonly property var agentRows: enabledAgentRows.concat(disabledAgentRows)
    onAgentRowsChanged: {
        if (!selectedAgent && agentRows.length > 0) {
            selectedAgent = agentRows[0].kind
        }
    }
    readonly property int enabledAgentCount: enabledAgentRows.length
    readonly property var selectedAgentRow: agentRows.find(row => row.kind === selectedAgent) || agentRows[0] || null
    readonly property string detailKind: selectedAgentRow ? selectedAgentRow.kind : ""
    readonly property string detailProviderGroup: providerGroup(detailKind)
    readonly property bool detailPowered: selectedAgentRow !== null && selectedAgentRow.enabled === true
    readonly property var detailChange: host.agentChanges[detailKind] || null
    readonly property var detailSessions: window.runningSessionsFor(detailKind)
    readonly property var detailFacts: window.overviewAgents.find(row => row.kind === detailKind) || null
    readonly property bool canEditAgent: host.agentChoicesAvailable
    readonly property var detailVersionMeta: {
        const kind = window.detailKind
        const agents = host.agents
        const checkingAgents = window.activityKinds.indexOf("agents") >= 0
        const claudeInstalled = host.claudeInstalled === true
        const claudeCompatible = host.claudeCompatible === true
        const claudeDetecting = host.claudeDetecting === true
        const claudeLatestChecking = host.claudeLatestChecking === true
        const claudeVersion = host.claudeVersion || ""
        const claudeLatest = host.claudeLatestVersion || ""
        const claudeUpdate = host.claudeUpdateAvailable === true
        const claudeError = host.claudeVersionError || host.claudeLatestError || ""
        const dshDesktopVer = (host.dshDesktop && host.dshDesktop.version) ? String(host.dshDesktop.version) : ""
        const hermesCli = host.hermesCli || ({})
        const hermesReady = window.backendFor("hermes")?.ready === true
        if (!kind) {
            return {
                managed: false, canInstall: false, canUpdate: false,
                installed: false, broken: false, current: "", target: "",
                updateAvailable: false, upToDate: false, checking: false,
                error: "", note: "", installerData: null
            }
        }
        if (kind === "claude") {
            const checking = claudeDetecting || claudeLatestChecking
            const updateAvailable = claudeInstalled && claudeUpdate && claudeLatest.length > 0
            const broken = claudeInstalled && !claudeCompatible && !claudeDetecting
            return {
                managed: true,
                canInstall: false,
                canUpdate: claudeInstalled,
                installed: claudeInstalled,
                broken: broken,
                current: claudeVersion,
                target: claudeLatest,
                updateAvailable: updateAvailable,
                upToDate: claudeInstalled && claudeVersion.length > 0 && claudeLatest.length > 0 && !updateAvailable && !checking && !broken,
                checking: checking,
                error: claudeError,
                note: "",
                installerData: { kind: "claude", installed: claudeInstalled, version: claudeVersion, latestVersion: claudeLatest }
            }
        }
        const data = agents.find(a => a.kind === kind)
        if (data) {
            const installed = data.installed === true
            const broken = data.installedButBroken === true
            const current = data.version || ""
            const target = data.recommendedVersion || data.latestVersion || ""
            const updateAvailable = installed && data.updateAvailable === true && target.length > 0
            return {
                managed: true,
                canInstall: true,
                canUpdate: installed,
                installed: installed,
                broken: broken,
                current: current,
                target: target,
                updateAvailable: updateAvailable,
                upToDate: installed && current.length > 0 && target.length > 0 && !updateAvailable && !checkingAgents && !broken,
                checking: checkingAgents,
                error: data.error || data.latestError || "",
                note: data.compatibilityNote || "",
                installerData: data
            }
        }
        if (kind === "dshDesktop") {
            const dsh = agents.find(a => a.kind === "dsh")
            return {
                managed: false, canInstall: false, canUpdate: false,
                installed: dsh?.desktopInstalled === true,
                broken: window.dshDesktopBlocked(),
                current: dshDesktopVer,
                target: "", updateAvailable: false, upToDate: false, checking: false,
                error: "", note: "", installerData: null
            }
        }
        if (kind === "hermes") {
            const ver = !hermesCli.remote && hermesCli.version && hermesCli.version !== "SSH 远程" ? String(hermesCli.version) : ""
            return {
                managed: false, canInstall: false, canUpdate: false,
                installed: hermesCli.installed === true || hermesReady,
                broken: hermesCli.cliIssue === "unrunnable",
                current: ver,
                target: "", updateAvailable: false, upToDate: false,
                checking: hermesCli.detecting === true,
                error: "", note: "", installerData: null
            }
        }
        return {
            managed: false, canInstall: false, canUpdate: false,
            installed: false, broken: false, current: "", target: "",
            updateAvailable: false, upToDate: false, checking: false,
            error: "", note: "", installerData: null
        }
    }
    readonly property string detailVersionRequirement: {
        const requirement = host.agentVersionRequirements[window.detailKind]
        const version = window.formatVersion(requirement?.version)
        if (!version) return "最低版本未确认"
        switch (requirement.kind) {
        case "minimum": return "最低支持 " + version
        case "exact": return "仅支持 " + version
        case "embeddedService": return "仅支持内嵌服务 " + version
        case "localLaunch": return "本机启动需要 " + version + "；已有网关最低版本未确认"
        case "embeddedServiceMinimum": return "内嵌服务最低 " + version
        case "localLaunchMinimum": return "本机启动最低 " + version + "；已有网关按协议接入"
        case "baseline": return "兼容基线 " + version
        case "reference": return "最低版本未确认 · 接入参考 " + version
        default: return "最低版本未确认"
        }
    }
    readonly property var detailUpdateAction: {
        const meta = window.detailVersionMeta
        const busy = !window.canEditAgent || host.agentInstalling || meta.checking
        if (!meta.managed) return { visible: false, enabled: false, primary: false, text: "" }
        const targetLabel = window.formatVersion(meta.target)
        if (!meta.installed) {
            if (!meta.canInstall) return { visible: false, enabled: false, primary: false, text: "" }
            return {
                visible: true,
                enabled: !busy,
                primary: true,
                text: targetLabel ? "安装 " + targetLabel : "安装最新版本"
            }
        }
        if (meta.broken) {
            return {
                visible: true,
                enabled: !busy,
                primary: true,
                text: targetLabel ? "更新到 " + targetLabel : "修复或更新"
            }
        }
        if (meta.updateAvailable) {
            return {
                visible: true,
                enabled: !busy,
                primary: true,
                text: "更新到 " + targetLabel
            }
        }
        if (meta.upToDate || meta.checking) {
            return { visible: false, enabled: false, primary: false, text: "" }
        }
        return {
            visible: true,
            enabled: !busy,
            primary: false,
            text: "更新到最新版本"
        }
    }
    readonly property string detailNoticeText: {
        const row = window.selectedAgentRow
        const meta = window.detailVersionMeta
        if (!row) return ""
        const statusDetail = window.agentStatus(row).detail || ""
        if (statusDetail && meta.error && statusDetail !== meta.error) return statusDetail + "\n" + meta.error
        return statusDetail || meta.error || ""
    }
    readonly property string inlineListOwner: page === 2 && detailPowered && host.bridgeReady ? detailProviderGroup : ""
    // Deferred: loading notifies host state that this owner is itself bound to.
    onInlineListOwnerChanged: { providerSearch.text = ""; Qt.callLater(loadInlineProviders) }
    onDetailKindChanged: {
        if (window.codexAddDrawerOpen) {
            if (window.oauthPending.deviceCode) host.oauthAccount("cancel", window.oauthPending.deviceCode)
            window.oauthPending = ({})
            window.codexAddDrawerOpen = false
        }
    }
    function loadInlineProviders() { if (inlineListOwner) host.loadProviders(inlineListOwner) }
    readonly property bool canEditProviders: canEditAgent && detailPowered && !detailChange && detailProviderGroup.length > 0 && host.providerKind === detailProviderGroup
    readonly property bool canReorderProviders: canEditProviders && host.providers.length > 1 && providerSearch.text.trim().length === 0
    function formatVersion(version) {
        const text = String(version || "").trim()
        if (!text) return ""
        return /^v/i.test(text) ? text : "v" + text
    }
    function agentHasUpdate(kind) {
        if (kind === "claude") return host.claudeInstalled === true && host.claudeUpdateAvailable === true && (host.claudeLatestVersion || "").length > 0
        const data = host.agents.find(a => a.kind === kind)
        return Boolean(data && data.installed === true && data.updateAvailable === true && (data.recommendedVersion || data.latestVersion || "").length > 0)
    }
    function agentTargetVersion(kind) {
        if (kind === "claude") return host.claudeLatestVersion || ""
        const data = host.agents.find(a => a.kind === kind)
        return data ? (data.recommendedVersion || data.latestVersion || "") : ""
    }
    function providerGroup(kind) {
        // A remote Agent reads its own computer's configuration, not this one's.
        if (kind === "hermes" && !!host.hermesRemote.host) return ""
        if (kind === "openclaw" && !!host.openClaw.url && !/^wss?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(host.openClaw.url)) return ""
        return AgentCatalog.hostProviderGroup(kind)
    }
    function twinKind(kind) {
        return AgentCatalog.twinKind(kind)
    }
    function variantSymbol(kind) {
        const badge = AgentCatalog.variantBadge(kind)
        return badge === "desktop" ? "computer" : badge
    }
    function runningSessionsFor(kind) {
        return window.hostOnline && window.agentEnabled(kind) && host.activeAgentSessions[kind]?.total > 0
            ? host.activeAgentSessions[kind] : ({total: 0, sessions: []})
    }
    function agentStatusWithSessions(state, count) {
        return count > 0 ? state.text + "，" + count + " 个运行中" : state.text
    }
    function groupSessionCount(group) {
        if (!group) return 0
        const kinds = AgentCatalog.kindsForHostProviderGroup(group)
        let total = 0
        for (let i = 0; i < kinds.length; ++i) total += host.activeAgentSessions[kinds[i]]?.total || 0
        return total
    }
    function applyAgentSettings(overrides) {
        const o = overrides || ({})
        host.saveSettings(
            host.relayUrl,
            host.autoStart,
            o.codex !== undefined ? o.codex : host.codexEnabled,
            host.hostName,
            o.dsh !== undefined ? o.dsh : host.dshEnabled,
            o.dshUrl !== undefined ? o.dshUrl : host.dshWebUrl,
            o.piIntegration !== undefined ? o.piIntegration : host.piIntegrationEnabled,
            o.claudeIntegration !== undefined ? o.claudeIntegration : host.claudeIntegrationEnabled,
            o.kimiSource !== undefined ? o.kimiSource : (host.kimiDesktopSupported ? host.kimiCodeSource : "")
        )
    }
    function choiceFor(kind) { return host.agentChanges[kind] || null }
    function agentVisualOn(row) {
        if (!row) return false
        const change = choiceFor(row.kind)
        return change ? change.previous : row.enabled === true
    }
    function agentFeedbackText() {
        const kinds = agentFeedback.kinds || []
        const label = kinds.length > 1 ? kinds.length + " 个 Agent" : agentRows.find(row => row.kind === kinds[0])?.label || "Agent"
        switch (agentFeedback.status) {
        case "disabled": return "已停用 " + label
        case "externalOn": return label + " 已在其他设备启用"
        case "externalOff": return label + " 已在其他设备停用"
        case "conflict": return "其他设备已更改，未应用"
        case "failed": return "未确认，等待电脑同步"
        default: return ""
        }
    }
    function flipAgent(kind) {
        const row = agentRows.find(item => item.kind === kind), change = choiceFor(kind)
        if (canEditAgent && row && (!change || change.withdrawable)) host.setAgentEnabled(kind, !(change ? change.target : row.enabled))
    }
    function chooseAgent(kind, modifiers) {
        const ids = agentRows.map(row => row.kind)
        if (!ids.includes(kind)) return
        if (modifiers & Qt.ShiftModifier) {
            const a = Math.max(0, ids.indexOf(agentSelectionAnchor || detailKind)), b = ids.indexOf(kind)
            selectedAgents = ids.slice(Math.min(a, b), Math.max(a, b) + 1)
        } else if (modifiers & (Qt.ControlModifier | Qt.MetaModifier)) {
            const values = selectedAgents.length ? selectedAgents : [detailKind]
            selectedAgents = kind === detailKind && !selectedAgents.length ? [kind] : values.includes(kind) ? values.filter(id => id !== kind) : values.concat(kind)
            agentSelectionAnchor = kind
        } else { selectedAgents = []; agentSelectionAnchor = kind }
        selectedAgent = kind; previewProviderId = ""
    }
    function goAgent(kind) {
        selectPage(2)
        if (kind) chooseAgent(kind, 0)
        else selectedAgents = []
        if (scroll.contentItem) scroll.contentItem.contentY = 0
    }
    function agentStatus(row) {
        const change = choiceFor(row.kind)
        if (change) return {text: change.queued ? "已排队" : "待确认", color: Theme.accent, sync: !change.queued}
        if (row.kind === "agy" && (host.agySetup.source === "none" || host.agySetup.source === "vaultError"))
            return {text: host.agySetup.busy ? "准备中" : "待配置", color: Theme.warning, idle: !host.agySetup.busy}
        if (!row.enabled) return {text: "未启用", color: Theme.inkFaint, idle: true}
        const agent = window.overviewAgents.find(candidate => candidate.kind === row.kind)
        const backend = window.backendFor(row.kind)
        const prep = window.preparationOf(row.kind)
        if (host.agentInstalling && host.agentInstallKind === row.kind) return {text: window.installationStage(), color: Theme.warning, sync: true}
        if (prep.state === "error") return {text: "接入失败", color: Theme.danger, detail: prep.message || ""}
        if (row.kind === "openclaw" && (host.openClaw.invalid || !host.openClaw.url)) return {text: "待配置", color: Theme.warning}
        if (!host.desiredRunning && !host.resumePending && host.state === "stopped") return {text: "恢复后生效", color: Theme.inkFaint, idle: true}
        if (window.connectionError) return {text: "等待 Host 连接", color: Theme.warning, idle: true}
        if (prep.state === "preparing" || window.hostLinking) return {text: "准备中", color: Theme.warning, sync: true}
        if (row.kind === "codexDesktop" && window.codexDesktopState() === "error") return {text: "接入失败", color: Theme.danger, detail: window.codexDesktopReason()}
        if (row.kind === "agyDesktop" && window.agyDesktopState() === "error") return {text: "接入失败", color: Theme.danger, detail: window.agyDesktopReason()}
        if (row.kind === "geminiWeb") return {text: window.geminiWebLabel(), color: window.geminiWebColor(), detail: window.geminiWebReason(), idle: window.runningSessionsFor("geminiWeb").total === 0}
        if (row.kind === "dshDesktop" && window.dshDesktopBlocked()) return {text: window.dshDesktopShortState(), color: Theme.warning}
        // A confirmed running turn outranks a local CLI detection result (the backend can be remote).
        if (window.runningSessionsFor(row.kind).total > 0) return {text: "已连接", color: Theme.success}
        if (window.localServiceAgent(row.kind) && window.startingAgent(row.kind)) return {text: "正在启动", color: Theme.warning, sync: true}
        if (row.kind === "openclaw" && backend?.reason === "pairing_required") return {text: "待批准", color: Theme.warning, idle: true}
        if (window.startActionVisible(row.kind) && window.localServiceAgent(row.kind)) return {text: "可启动", color: Theme.inkMuted, idle: true}
        if (row.kind === "openclaw" && backend?.ready !== true) return {text: window.openClawStateText, color: Theme.inkMuted, idle: true}
        if (row.kind === "hermes" && !!host.hermesRemote.host && backend?.ready !== true) return {text: "等待接入", color: Theme.inkMuted, idle: true}
        if (window.isKimiKind(row.kind)) {
            const state = row.kind === "kimiCodeDesktop" ? host.kimiCodeDesktopState : host.kimiCodeState
            const busy = state === "starting" || state === "connecting"
            const blocked = ["not_installed", "ambiguous", "unauthorized", "unsupported", "unsafe", "unavailable"].includes(state)
            return {text: window.kimiStatusText(row.kind), color: backend?.ready ? Theme.success : busy || blocked ? Theme.warning : Theme.inkMuted,
                sync: busy, idle: !busy}
        }
        if (agent && !agent.passive && agent.installed === false && !window.agentCliDetecting(row.kind)) return {text: "未安装", color: Theme.warning, idle: true}
        if (agent && agent.broken) return {text: row.kind === "claude" ? "需升级" : "需要修复", color: Theme.warning, detail: window.agentCliHint(agent)}
        if (backend && backend.ready && window.hostOnline) return {text: "可用", color: Theme.success, idle: true}
        if (backend && backend.launchable) return {text: "可启动", color: Theme.inkMuted, idle: true}
        return {text: "等待接入", color: Theme.inkMuted, idle: true}
    }
    function askProvider(row) {
        if (!detailPowered || !detailProviderGroup || host.providerKind !== detailProviderGroup || host.busy || detailChange || !row) return
        if (row.enabled) {
            if (ProviderFlow.isNative(detailProviderGroup)) { if (row.canSetDefault) host.setDefaultProvider(row.id) }
            else if (row.mode === "additive") { window.removeProviderId = row.id; removeProviderDialog.open() }
        } else host.switchProvider(row.id, true)
    }
    property string presetGroupFilter: "all"
    property bool providerFormDirty: false
    property bool loadingProviderDraft: false
    property string pendingPresetId: ""
    property string draggedProviderId: ""
    property string modelRequestSlot: ""
    property string providerActiveModel: ""
    property string promotedNativeModel: ""
    readonly property bool officialProvider: ["codex", "claude", "kimiCode"].indexOf(providerDraft.kind) >= 0 && providerDraft.official === true && !customEndpointToggle.checked
    readonly property var unmanagedProviders: host.providers.filter(function(p) {
        if (p.authProvider) return false
        if (host.providerKind === "codex" && host.codexAccounts.nativeProviderId && p.id === host.codexAccounts.nativeProviderId) return false
        if (host.providerKind === "claude" && host.claudeAccounts.nativeProviderId && p.id === host.claudeAccounts.nativeProviderId) return false
        return true
    })
    readonly property var visibleProviders: unmanagedProviders.filter(function(p) { return ProviderFlow.matchesProvider(p, providerSearch.text) })
    function changePreset(id) { if (id === (providerDraft.presetId || "custom")) { presetExpanded.checked = false; return } if (providerFormDirty) { pendingPresetId = id; changePresetDialog.open() } else host.presetProvider(id) }
    function isDefaultProvider(id) { return (host.providerKind === "pi" && host.piDefaultProvider === id) || host.providers.some(row => row.id === id && row.globalDefault === true) }
    function providerSubtitle(row) {
        const details = [row.notes, row.websiteUrl].filter(text => !!text)
        return details.length ? details.join(" · ") : row.category === "official" || row.official ? "官方配置" : row.id
    }
    function moveProvider(source, target) { var ids = ProviderFlow.reorderedIds(host.providers, source, target); if (ids !== null) host.reorderProviders(ids) }
    function acceptDiscoveredModels() {
        var selected = fetchedModels.filter(function(model) { return model.selected })
        if (!selected.length) return
        if (modelRequestConfig !== modelQueryConfig()) { providerFormError = "接口或模型行已修改，请重新获取模型列表。"; return }
        if (modelRequestIndex === -2) {
            var picked = selected[0].id
            if (modelRequestSlot === "haiku") claudeHaiku.text = picked
            else if (modelRequestSlot === "sonnet") claudeSonnet.text = picked
            else if (modelRequestSlot === "opus") claudeOpus.text = picked
            else if (modelRequestSlot === "subagent") claudeSubagent.text = picked
            else providerModel.text = picked
        } else {
            var result = ProviderFlow.applyDiscoveredModels(providerDraft.kind, providerModels, selected, providerModel.text, modelRequestIndex)
            if (result.error) { providerFormError = result.error; return }
            providerModels = result.models
            explicitProviderModels = true
            if (providerDraft.kind === "dsh" || providerDraft.kind === "codex") providerModel.text = result.defaultModel
        }
        providerFormDirty = true
    }
    property var providerDraft: ({})
    property var providerModels: []
    property bool explicitProviderModels: false
    property string providerFormError: ""
    property bool providerTargetAdvanced: false
    property string deleteProviderId: ""
    property string removeProviderId: ""
    property var fetchedModels: []
    property string modelRequestConfig: ""
    property int modelRequestIndex: -1
    readonly property bool singleModelSelection: modelRequestIndex !== -1
    function modelQueryConfig() { return JSON.stringify([providerUrl.text, providerApiKey.text, providerApi.currentText, piHeaders.text, modelRequestIndex >= 0 ? providerModels : null]) }
    function requestProviderModels(index, slot) {
        var draft = window.buildProviderDraft(true)
        if (draft !== null) {
            modelRequestSlot = slot || ""
            modelRequestIndex = typeof index === "number" ? index : -1
            modelRequestConfig = modelQueryConfig()
            host.fetchProviderModels(draft)
        }
    }
    property var oauthAccounts: []
    property var oauthPending: ({})
    property var providerRoutingDraft: ({})
    property bool codexAddDrawerOpen: false
    property string accountRenameKind: ""
    property string accountRenameId: ""
    property string accountRemoveKind: ""
    property string accountRemoveId: ""
    property string accountRemoveLabel: ""
    function openAccountRename(kind, accountId, currentLabel) {
        window.accountRenameKind = kind
        window.accountRenameId = accountId
        accountRenameField.text = currentLabel || ""
        accountRenameDialog.open()
    }
    function openAccountRemove(kind, accountId, label) {
        window.accountRemoveKind = kind
        window.accountRemoveId = accountId
        window.accountRemoveLabel = label || ""
        accountRemoveDialog.open()
    }
    function formatAccountPlan(plan) {
        var raw = String(plan || "").trim()
        if (!raw) return ""
        if (raw === "plus") return "Plus"
        if (raw === "pro") return "Pro"
        if (raw === "team") return "Team"
        if (raw === "enterprise") return "Enterprise"
        if (raw === "free") return "Free"
        if (raw.indexOf("max_") === 0) return "Max " + raw.slice(4).toUpperCase()
        return raw.charAt(0).toUpperCase() + raw.slice(1)
    }
    function agyMethodBadge(method) {
        if (method === "oauth-personal") return "Google"
        if (method === "oauth-business") return "Enterprise"
        if (method === "gemini-api-key") return "API Key"
        if (method === "agent-platform") return "Vertex AI"
        return ""
    }
    function toJsList(value) {
        if (!value || typeof value.length !== "number") return []
        var out = []
        for (var i = 0; i < value.length; ++i) out.push(value[i])
        return out
    }
    function decorateAutoSwitchAccounts(kind, rows) {
        var agentsMap = (host.autoSwitch && host.autoSwitch.agents) ? host.autoSwitch.agents : null
        var autoState = (agentsMap && agentsMap[kind]) ? agentsMap[kind] : ({})
        var pausedIds = toJsList(autoState.pausedAccountIds)
        var orderIds = toJsList(autoState.accountOrder)
        var cooldowns = autoState.cooldowns || ({})
        var now = Date.now()
        var rankMap = ({})
        for (var oi = 0; oi < orderIds.length; ++oi) {
            var oid = String(orderIds[oi] || "")
            if (oid && rankMap[oid] === undefined) rankMap[oid] = oi
        }
        var decorated = []
        for (var i = 0; i < rows.length; ++i) {
            var r = rows[i]
            var switchId = r.autoSwitchId || (r.isNative === true ? (r.providerId || "native") : r.id)
            var isPaused = pausedIds.indexOf(switchId) >= 0
                || pausedIds.indexOf(r.id) >= 0
                || (r.isNative === true && (pausedIds.indexOf("native") >= 0 || pausedIds.indexOf("__native__") >= 0))
            var coolingUntil = 0
            for (var ck in cooldowns) {
                var until = cooldowns[ck]
                if (typeof until !== "number" || until <= now) continue
                var matchesKey = ck === switchId || ck.indexOf(switchId + "#") === 0
                    || ck === r.id || ck.indexOf(r.id + "#") === 0
                    || (r.isNative === true && (ck === "native" || ck.indexOf("native#") === 0))
                if (matchesKey && until > coolingUntil) coolingUntil = until
            }
            var rank = rankMap[switchId]
            if (rank === undefined) rank = rankMap[r.id]
            if (rank === undefined && r.isNative === true) {
                rank = rankMap["native"] !== undefined ? rankMap["native"] : rankMap["__native__"]
            }
            decorated.push(Object.assign({}, r, {
                autoSwitchId: switchId,
                paused: isPaused,
                coolingUntil: coolingUntil,
                _origIndex: i,
                _orderRank: rank !== undefined ? rank : (10000 + i)
            }))
        }
        if (orderIds.length > 0) {
            decorated.sort(function(a, b) {
                return a._orderRank - b._orderRank
            })
        }
        for (var j = 0; j < decorated.length; ++j) {
            decorated[j].orderIndex = j
        }
        return decorated
    }
    function codexDockAccounts() {
        var state = host.codexAccounts || ({})
        var rows = []
        var nativeLogin = state.nativeLogin || null
        var managed = toJsList(state.accounts)
        if ((nativeLogin && !nativeLogin.savedAccountId) || (managed.length === 0 && state.activeMode === "native")) {
            rows.push({
                id: "__native__",
                label: (nativeLogin && nativeLogin.email) ? nativeLogin.email : "本机 CLI 登录",
                badge: (nativeLogin && nativeLogin.planType) ? formatAccountPlan(nativeLogin.planType) : "本机",
                subtitle: (nativeLogin && nativeLogin.workspace) ? nativeLogin.workspace : "",
                active: state.activeMode === "native",
                isNative: true,
                canRename: false,
                canReauth: false,
                canRemove: false,
                providerId: state.nativeProviderId || ""
            })
        }
        for (var i = 0; i < managed.length; ++i) {
            var a = managed[i]
            rows.push({
                id: a.id,
                label: a.label || a.email || a.workspace || "ChatGPT 账号",
                badge: formatAccountPlan(a.planType) || "ChatGPT",
                subtitle: a.detail || "",
                active: a.active === true,
                isNative: false,
                canRename: true,
                canReauth: true,
                canRemove: true,
                providerId: a.providerId || ""
            })
        }
        return decorateAutoSwitchAccounts("codex", rows)
    }
    function claudeDockAccounts() {
        var state = host.claudeAccounts || ({})
        var rows = []
        var nativeLogin = state.nativeLogin || null
        var managed = toJsList(state.accounts)
        rows.push({
            id: "__native__",
            label: (nativeLogin && nativeLogin.email) ? nativeLogin.email : "本机默认登录",
            badge: (nativeLogin && nativeLogin.planType) ? formatAccountPlan(nativeLogin.planType) : "本机",
            subtitle: (nativeLogin && nativeLogin.organizationName) ? nativeLogin.organizationName : "",
            active: state.activeMode === "native",
            isNative: true,
            canRename: false,
            canReauth: false,
            canRemove: false,
            providerId: state.nativeProviderId || ""
        })
        for (var i = 0; i < managed.length; ++i) {
            var a = managed[i]
            rows.push({
                id: a.id,
                label: a.label || a.email || "Claude 账号",
                badge: formatAccountPlan(a.planType) || "Claude",
                subtitle: a.detail || "",
                active: a.active === true,
                isNative: false,
                needsSignIn: a.needsSignIn === true,
                canRename: true,
                canReauth: true,
                canRemove: true,
                providerId: a.providerId || ""
            })
        }
        return decorateAutoSwitchAccounts("claude", rows)
    }
    function agyDockAccounts() {
        var list = toJsList(host.agySetup.accounts)
        var rows = []
        for (var i = 0; i < list.length; ++i) {
            var a = list[i]
            var badge = agyMethodBadge(a.authMethod)
            var subtitle = (a.email && a.email !== a.label) ? a.email : (a.gcpProject || "")
            var supportsQuota = a.authMethod === "oauth-personal" || a.authMethod === "oauth-business"
            rows.push({
                id: a.id,
                label: a.label || a.email || badge || "Antigravity",
                badge: badge,
                subtitle: subtitle,
                active: a.active === true && host.agySetup.source === "saved",
                isNative: false,
                canRename: true,
                canReauth: supportsQuota,
                canRemove: true,
                providerId: supportsQuota ? a.id : "",
                authMethod: a.authMethod || "oauth-personal",
                gcpProject: a.gcpProject || "",
                gcpLocation: a.gcpLocation || ""
            })
        }
        return decorateAutoSwitchAccounts("agy", rows)
    }
    function activeDetailAccountKind() {
        if (window.detailKind === "agy") return "agy"
        if (window.detailProviderGroup === "codex") return "codex"
        if (window.detailProviderGroup === "claude") return "claude"
        return ""
    }
    function activeDetailAccounts() {
        var k = activeDetailAccountKind()
        if (k === "codex") return codexDockAccounts()
        if (k === "claude") return claudeDockAccounts()
        if (k === "agy") return agyDockAccounts()
        return []
    }
    function accountOptions(accounts) { return [{id:"",label:"使用本机 CLI 登录"},{id:"$default",label:"使用默认托管账号"}].concat(accounts.map(function(a) { return {id:a.id,label:(a.email || a.workspace) + (a.isDefault ? "（默认）" : "")} })) }
    function updateProviderModel(index, key, value) {
        if (index < 0 || index >= providerModels.length) return
        var previousId = providerModels[index].id
        providerModels[index][key] = value
        if (providerDraft.kind === "dsh") explicitProviderModels = true
        if (providerDraft.kind === "dsh" && key === "id" && (!providerModel.text || providerModel.text === previousId)) providerModel.text = value
        providerFormDirty = true
    }
    function addProviderModel() { providerModels = providerModels.concat([ProviderFlow.newModel(providerDraft.kind)]); explicitProviderModels = true; providerFormDirty = true }
    function deleteProviderModel(index) {
        var next = providerModels.slice(); var removed = next.splice(index, 1)[0]
        providerModels = next
        if ((providerDraft.kind === "dsh" || providerDraft.kind === "codex") && removed && providerModel.text === removed.id) providerModel.text = next.length ? next[0].id : ""
        providerFormDirty = true
    }
    function promoteProviderModel(index) {
        if (index < 0 || index >= providerModels.length) return
        var row = providerModels[index]
        if (ProviderFlow.ownsKey(providerDraft.kind)) {
            var targetId = row && row.id ? row.id : ""
            providerModels = ProviderFlow.promoteModel(providerModels, index)
            providerActiveModel = targetId
            promotedNativeModel = targetId
        } else if (row && row.id) providerModel.text = row.id
        explicitProviderModels = true
        providerFormDirty = true
    }
    function loadProviderFields(draft) {
        if (!window.providerTargetAdvanced && (!window.providerDraft.id || draft.id !== window.providerDraft.id || draft.presetId !== window.providerDraft.presetId)) customEndpointToggle.checked = false
        providerKey.text = draft.fields.providerKey
        providerUrl.text = draft.fields.baseUrl; providerApiKey.text = draft.fields.apiKey
        providerModel.text = draft.fields.model || ""
        providerApi.model = window.providerDraft.kind === "claude" ? ["anthropic-messages"] : window.providerDraft.kind === "codex" ? ["openai-responses", "openai-completions", "anthropic-messages"] : ProviderFlow.apiFormats(window.providerDraft.kind)
        if (providerApi.find(draft.fields.api) < 0) providerApi.model = providerApi.model.concat([draft.fields.api])
        providerApi.currentIndex = Math.max(0, providerApi.find(draft.fields.api))
        var claude = draft.fields.claude || {}
        claudeCredential.currentIndex = claude.apiKeyField && claude.apiKeyField.indexOf("API_KEY") >= 0 ? 1 : 0
        claudeHaiku.text = claude.haiku || ""; claudeSonnet.text = claude.sonnet || ""; claudeOpus.text = claude.opus || ""; claudeSubagent.text = claude.subagent || ""
        claudeEffort.currentIndex = Math.max(0, claudeEffort.find(claude.effort || ""))
        piHeaders.text = JSON.stringify(draft.fields.headers || {}, null, 2)
        piCompat.text = JSON.stringify(draft.fields.compat || {}, null, 2)
        // Qt QVariant-backed rows do not retain nested in-place edits when serialized.
        // Keep an independent JS draft, just like rows created by addProviderModel().
        window.providerModels = window.providerDraft.kind === "codex" ? [] : JSON.parse(JSON.stringify(draft.fields.models || []))
        if (window.providerDraft.kind === "codex") window.providerModels = ProviderFlow.codexCatalogToModels(draft.fields.catalog || [])
        window.explicitProviderModels = draft.fields.models !== undefined || (window.providerDraft.kind === "codex" && Array.isArray(draft.fields.catalog))
        window.providerActiveModel = draft.activeModel || draft.fields.model || (window.providerModels.length ? window.providerModels[0].id : "")
        window.promotedNativeModel = ""
        if (draft.create && ProviderFlow.ownsKey(window.providerDraft.kind)) window.providerModels = window.providerModels.map(function(model) { return !model.id ? Object.assign(ProviderFlow.newModel(window.providerDraft.kind), model) : model })
        codexReasoning.currentIndex = Math.max(0, codexReasoning.find(draft.fields.reasoningEffort || "high"))
        providerJson.text = JSON.stringify(draft.config, null, 2)
        var advanced = draft.config || {}
        if (window.providerDraft.kind === "codex") {
            providerAuthJson.text = advanced.auth === null ? "null" : JSON.stringify(advanced.auth || {}, null, 2)
            providerConfigToml.text = typeof advanced.config === "string" ? advanced.config : ""
            var codexExtras = JSON.parse(JSON.stringify(advanced)); delete codexExtras.auth; delete codexExtras.config
            codexExtraJson.text = JSON.stringify(codexExtras, null, 2)
        } else if (window.providerDraft.kind === "dsh") {
            providerPatchYaml.text = typeof advanced.patch === "string" ? advanced.patch : ""
            providerEnvJson.text = JSON.stringify(advanced.env || {}, null, 2)
            var dshExtras = JSON.parse(JSON.stringify(advanced)); delete dshExtras.patch; delete dshExtras.env
            dshExtraJson.text = JSON.stringify(dshExtras, null, 2)
        }
        var routing = draft.fields.routing || {}
        window.providerRoutingDraft = routing
        providerProxyDetails.checked = false
        providerFullUrl.checked = routing.isFullUrl === true
        providerCache.currentIndex = Math.max(0, providerCache.indexOfValue(routing.promptCacheRouting || "auto"))
        var reasoning = routing.codexChatReasoning || {}
        providerReasoningAuto.checked = Object.keys(reasoning).length === 0
        providerThinking.checked = reasoning.supportsThinking === true
        providerEffort.checked = reasoning.supportsEffort === true
        providerThinkingParam.currentIndex = Math.max(0, providerThinkingParam.find(reasoning.thinkingParam || "thinking"))
        providerEffortParam.currentIndex = Math.max(0, providerEffortParam.find(reasoning.effortParam || "reasoning_effort"))
        providerEffortMode.currentIndex = Math.max(0, providerEffortMode.find(reasoning.effortValueMode || "passthrough"))
        providerChatOptions.text = JSON.stringify(routing.chatOptions || {}, null, 2)
        providerRequestOverrides.text = JSON.stringify(routing.requestOverrides || {}, null, 2)
    }
    function parseAdvancedJson(text, fallback, label) {
        var value
        try { value = JSON.parse(text.trim() || fallback) }
        catch (error) { window.providerFormError = label + "必须是有效的 JSON"; return null }
        if (value === null || Array.isArray(value) || typeof value !== "object") { window.providerFormError = label + "必须是 JSON 对象"; return null }
        return value
    }
    function advancedConfigText() {
        if (window.providerDraft.kind === "codex") {
            var auth
            try { auth = JSON.parse(providerAuthJson.text.trim() || "null") }
            catch (error) { window.providerFormError = "auth.json 必须是有效的 JSON"; return null }
            if (auth !== null && (Array.isArray(auth) || typeof auth !== "object")) { window.providerFormError = "auth.json 必须是 JSON 对象或 null"; return null }
            var codexConfig = parseAdvancedJson(codexExtraJson.text, "{}", "其他字段")
            if (codexConfig === null) return null
            codexConfig.auth = auth; codexConfig.config = providerConfigToml.text
            return JSON.stringify(codexConfig)
        }
        if (window.providerDraft.kind === "dsh") {
            var env = parseAdvancedJson(providerEnvJson.text, "{}", "环境变量")
            if (env === null) return null
            var dshConfig = parseAdvancedJson(dshExtraJson.text, "{}", "其他字段")
            if (dshConfig === null) return null
            dshConfig.patch = providerPatchYaml.text; dshConfig.env = env
            return JSON.stringify(dshConfig)
        }
        return providerJson.text
    }
    function buildProviderDraft(basic) {
        var configText = basic ? providerJson.text : window.advancedConfigText()
        if (configText === null) return null
        var draft = {kind: window.providerDraft.kind, id: ProviderFlow.ownsKey(window.providerDraft.kind) ? providerKey.text.trim() : window.providerDraft.id, name: providerName.text, config: configText, create: !!window.providerDraft.create, addToLive: providerAddToLive.checked, activateNow: providerAddToLive.checked,
            metadata: {category: window.officialProvider ? "official" : providerCategory.text, notes: providerNotes.text, websiteUrl: providerWebsite.text, icon: providerIcon.text, sortIndex: Number(providerOrder.text || "0"), commonConfigEnabled: providerCommon.checked}}
        if (draft.kind === "codex") draft.metadata.authBinding = providerAccount.currentValue ? {source:"managed_account",authProvider:"codex_oauth",accountId:providerAccount.currentValue === "$default" ? "" : providerAccount.currentValue} : null
        if (basic) {
            draft.fields = {providerKey: providerKey.text.trim(), baseUrl: providerUrl.text.trim(), apiKey: providerApiKey.text, model: providerModel.text.trim(), api: providerApi.currentText}
            if (draft.kind === "claude") draft.fields.claude = {apiKeyField: claudeCredential.currentText, haiku: claudeHaiku.text.trim(), sonnet: claudeSonnet.text.trim(), opus: claudeOpus.text.trim(), subagent: claudeSubagent.text.trim(), effort: claudeEffort.currentText}
            if (draft.kind === "codex") {
                draft.fields.reasoningEffort = codexReasoning.currentText
                if (!window.officialProvider) draft.fields.catalog = ProviderFlow.modelsToCodexCatalog(window.providerModels)
            }
            if (ProviderFlow.ownsKey(draft.kind) || (draft.kind === "dsh" && window.explicitProviderModels)) draft.fields.models = window.providerModels
            if (ProviderFlow.ownsKey(draft.kind) && window.promotedNativeModel) draft.defaultModel = window.promotedNativeModel
            if (ProviderFlow.ownsKey(draft.kind) || draft.kind === "codex") {
                try {
                    draft.fields.headers = JSON.parse(piHeaders.text || "{}")
                    if (draft.kind === "pi") draft.fields.compat = JSON.parse(piCompat.text || "{}")
                } catch (error) { window.providerFormError = "请求头和兼容参数必须是有效的 JSON 对象"; return null }
                if (draft.fields.headers === null || Array.isArray(draft.fields.headers) || typeof draft.fields.headers !== "object") { window.providerFormError = "请求头必须是 JSON 对象"; return null }
                if (draft.kind === "pi") {
                    if (draft.fields.compat === null || Array.isArray(draft.fields.compat) || typeof draft.fields.compat !== "object") { window.providerFormError = "兼容参数必须是 JSON 对象"; return null }
                }
            }
            if (draft.kind === "codex" && !window.officialProvider) {
                var routing = JSON.parse(JSON.stringify(window.providerRoutingDraft))
                routing.isFullUrl = providerFullUrl.checked
                routing.promptCacheRouting = providerCache.currentValue
                var reasoning = routing.codexChatReasoning || {}
                reasoning.supportsThinking = providerThinking.checked; reasoning.supportsEffort = providerEffort.checked
                reasoning.thinkingParam = providerThinkingParam.currentText; reasoning.effortParam = providerEffortParam.currentText; reasoning.effortValueMode = providerEffortMode.currentText
                routing.codexChatReasoning = providerReasoningAuto.checked ? {} : reasoning
                try { routing.chatOptions = JSON.parse(providerChatOptions.text || "{}"); routing.requestOverrides = JSON.parse(providerRequestOverrides.text || "{}") }
                catch (error) { window.providerFormError = "兼容参数和请求覆盖必须是有效的 JSON 对象"; return null }
                draft.fields.routing = routing
            }
        }
        window.providerFormError = ""
        return draft
    }
    onVisibleChanged: if (visible) {
        host.refreshRegistrationPolicy()
        host.checkUpdatesIfStale()
    } else {
        themeFade.stop()
        themeOverlay.visible = false
        themeOverlay.source = ""
        themeSnapshot = null
        releaseResources()
    }
    property bool restoringState: false
    property string pendingInspectBotItemId: ""
    onActiveChanged: if (active) host.checkUpdatesIfStale()
    function openWorkbenchItemPreview(itemId) {
        pendingInspectBotItemId = String(itemId || "")
        selectPage(7)
    }
    function selectPage(index) { if (index < 0 || index >= pageNames.length) index = 0; if (page !== index) { page = index; if (window.motionEnabled && !window.restoringState) { pageContent.entryProgress = 0; pageArrival.restart() } } if (index === 2) host.checkAgentUpdatesIfStale(); else if (index === 3) settingsPane.load(); else if (index === 6) { host.loadExtensions(); host.refreshCustomAgents() } else if (index === 7) host.loadBot(); else if (index === 8) { if (!host.tokenUsage || !host.tokenUsage.summary) host.loadTokenUsage({ range: window.usageRange, agent: window.usageAgent, model: window.usageModel, sync: false }); host.loadTokenUsage({ range: window.usageRange, agent: window.usageAgent, model: window.usageModel, sync: true, minSyncIntervalMs: 15000 }) } else if (index === 9 && (!host.hostBot || host.hostBot.revision === undefined)) host.loadBot() }
    function closeProviderEditor() { providerDialog.close() }
    function requestCloseProviderEditor() { if (providerFormDirty) discardProviderDialog.open(); else closeProviderEditor() }
    function setProviderEditorMode(nativeMode) {
        var preview = window.buildProviderDraft(nativeMode)
        if (preview !== null) { window.providerTargetAdvanced = nativeMode; host.previewProvider(preview) }
    }
    function saveProviderEditor() { var draft = buildProviderDraft(!advancedProvider.checked); if (draft !== null) host.saveProvider(draft) }
    function stateText() {
        // 钥匙串读取可能在等系统授权框：窗口要能先出来，并说出它在等什么。
        if (host.awaitingSystemAuthorization) return "正在等待系统授权"
        // 内核还没就绪时不要说“已暂停”：用户会以为 Host 自己停了。内核已退出则不是“正在启动”。
        if (!host.bridgeReady) return host.state === "error" ? "需要处理" : "正在启动 Host 核心"
        if (host.credentialsLoading) return "正在读取激活信息"
        if (host.resumePending) return "完成后自动恢复"
        if (!host.activated && host.bridgeReady) return "未激活"
        return ({connected: "已连接", connecting: "连接中", reconnecting: "重连中", closed: "已断开", stopped: "已暂停", error: "需要处理"})[host.state] || "正在准备"
    }
    function agentUpdatesAvailable() { return (window.agentEnabled("claude") && host.claudeInstalled && host.claudeUpdateAvailable) || host.agents.some(function(agent) { return window.agentEnabled(agent.kind) && agent.installed && agent.updateAvailable }) }
    function androidUpdatesAvailable() { return host.devices.some(function(device) { return device.androidUpdateAvailable }) }
    function pageHasUpdate(index) {
        if (index === 1) return window.androidUpdatesAvailable()
        if (index === 2) return window.agentUpdatesAvailable()
        return false
    }
    function availableUpdatesText() {
        var updates = []
        if (host.hostUpdateAvailable) updates.push("Orbis Host " + host.hostUpdateVersion)
        if (window.agentEnabled("claude") && host.claudeInstalled && host.claudeUpdateAvailable) updates.push("Claude Code " + host.claudeLatestVersion)
        host.agents.filter(function(agent) { return window.agentEnabled(agent.kind) && agent.installed && agent.updateAvailable }).forEach(function(agent) {
            updates.push(window.agentName(agent.kind) + " " + (agent.recommendedVersion || agent.latestVersion))
        })
        host.devices.filter(function(device) { return device.androidUpdateAvailable }).forEach(function(device) {
            updates.push((device.label || "Android 设备") + " " + device.appVersion + " → " + device.latestAndroidVersion)
        })
        return updates.join("、")
    }
    onClosing: function(close) {
        // HOST-EXIT-05: the verified final close must bypass hide-to-tray and confirmation.
        if (host.exitApproved) { close.accepted = true; return }
        close.accepted = false
        if (trayAvailable && !host.exiting) window.hide()
        else host.requestExit()
    }

    component Field: TextField {
        property bool marksProviderDirty: true
        implicitHeight: Theme.fieldHeight
        leftPadding: 16; rightPadding: 16
        selectByMouse: true
        color: Theme.ink
        placeholderTextColor: Theme.inkMuted
        background: Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; inset: true; focused: parent.activeFocus; disabled: !parent.enabled }
        onTextEdited: if (marksProviderDirty && providerDialog.visible && !window.loadingProviderDraft) window.providerFormDirty = true
    }
    component Heading: MotionText { font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink }
    function formatBytes(value) {
        if (!(value > 0)) return "0 MB"
        var mb = value / 1048576
        return mb >= 100 ? Math.round(mb) + " MB" : mb.toFixed(1) + " MB"
    }
    /** 下载进度条：知道总大小就给百分比，不知道就只报已下字节 + 一段来回走的色块。 */
    component DownloadBar: ColumnLayout {
        id: downloadBar
        property string label: ""
        property real received: 0
        property real total: 0
        property int elapsedSeconds: 0
        onVisibleChanged: if (!visible) elapsedSeconds = 0
        onLabelChanged: elapsedSeconds = 0
        Timer { interval: 1000; repeat: true; running: downloadBar.visible; onTriggered: downloadBar.elapsedSeconds++ }
        readonly property real ratio: total > 0 ? Math.max(0, Math.min(1, received / total)) : 0
        spacing: 6
        RowLayout {
            Layout.fillWidth: true; spacing: 8
            Label { text: label; color: Theme.ink; font.pixelSize: Theme.caption; elide: Text.ElideRight; Layout.fillWidth: true }
            Label {
                text: total > 0
                    ? window.formatBytes(received) + " / " + window.formatBytes(total) + "（" + Math.floor(ratio * 100) + "%）"
                    : received > 0 ? "已下载 " + window.formatBytes(received) : ""
                color: Theme.inkMuted; font.pixelSize: Theme.caption
            }
            Label { text: "已用 " + elapsedSeconds + " 秒"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
        }
        Item {
            id: track
            Layout.fillWidth: true
            Layout.preferredHeight: 8
            Surface {
                anchors.fill: parent
                anchors.margins: -4
                margin: 4
                cornerRadius: 4
                inset: true
                shadowScale: 0.35
            }
            Item {
                anchors.fill: parent
                clip: true
                Rectangle {
                    visible: total > 0
                    width: track.width * ratio
                    height: track.height
                    radius: 4
                    color: Theme.accent
                    Behavior on width { NumberAnimation { duration: window.motionEnabled ? Theme.durState : 0; easing.type: Easing.OutCubic } }
                }
                Rectangle {
                    visible: total <= 0
                    width: track.width * 0.3
                    height: track.height
                    radius: 4
                    color: Theme.accent
                    SequentialAnimation on x {
                        running: visible && window.motionEnabled
                        loops: Animation.Infinite
                        NumberAnimation { from: 0; to: track.width * 0.7; duration: Theme.durLoop; easing.type: Easing.Linear }
                        NumberAnimation { from: track.width * 0.7; to: 0; duration: Theme.durLoop; easing.type: Easing.Linear }
                    }
                }
            }
        }
    }
    component Hint: MotionText { color: Theme.inkMuted; wrapMode: Text.WordWrap; lineHeight: 1.4; font.pixelSize: Theme.label }
    // HOST-GUIDE-01: the computer and the phones as two ends of one link. The link's shape is the
    // connection state: solid when connected, travelling while connecting, dashed while paused.
    component NodeDisc: Item {
        property string symbol: ""
        property bool lit: false
        implicitWidth: 52; implicitHeight: 52
        Accessible.ignored: true
        Surface { anchors.fill: parent; anchors.margins: -10; margin: 10; cornerRadius: 26; shadowScale: 0.6 }
        SymbolIcon { anchors.centerIn: parent; width: Theme.iconMd; height: Theme.iconMd; name: parent.symbol; color: parent.lit ? Theme.accent : Theme.inkFaint; Behavior on color { enabled: window.motionEnabled; ColorAnimation { duration: Theme.durState } } }
    }
    component VariantBadge: Item {
        id: badge
        property string kind: ""
        property bool active: true
        property int iconSize: 9
        readonly property string variant: window.variantSymbol(kind)
        readonly property color strokeColor: active ? Theme.agent(kind) : Theme.inkFaint
        readonly property string svgBody: {
            switch (variant) {
            case "terminal": return '<path d="M5 7l5 5-5 5M12 18h7"/>'
            case "computer": return '<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M9 20h6M12 16.5V20"/>'
            case "web": return '<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>'
            default: return ""
            }
        }
        visible: svgBody.length > 0
        implicitWidth: 15
        implicitHeight: 15
        opacity: active ? 1 : 0.45
        Accessible.ignored: true
        Surface {
            anchors.fill: parent; anchors.margins: -4; margin: 4
            cornerRadius: badge.width / 2
            surface: Theme.surfaceLift
            outerShadowEnabled: badge.active
            shadowScale: 0.35
        }
        Image {
            anchors.centerIn: parent
            width: badge.iconSize; height: badge.iconSize
            sourceSize.width: width * Screen.devicePixelRatio
            sourceSize.height: height * Screen.devicePixelRatio
            fillMode: Image.PreserveAspectFit
            smooth: true
            source: badge.svgBody.length > 0
                ? "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="' + badge.strokeColor + '" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">' + badge.svgBody + '</svg>')
                : ""
        }
    }
    component AgentDisc: Item {
        id: disc
        property string kind: ""
        property bool large: false
        property bool powered: true
        property bool showVariant: false
        readonly property string variant: window.variantSymbol(kind)
        implicitWidth: large ? 52 : 36
        implicitHeight: large ? 52 : 36
        Accessible.ignored: true
        Surface {
            anchors.fill: parent; anchors.margins: -8; margin: 8
            cornerRadius: disc.width / 2; inset: true; shadowScale: disc.large ? 0.5 : 0.35
        }
        AgentMark {
            id: discMark
            anchors.centerIn: parent
            width: disc.large ? 26 : 20; height: width
            kind: disc.kind; visible: hasMark
            opacity: disc.powered ? 1 : 0.38
        }
        SymbolIcon {
            anchors.centerIn: parent
            width: disc.large ? 24 : 18; height: width
            visible: !discMark.hasMark
            name: "chat_bubble"; color: Theme.inkMuted
            opacity: disc.powered ? 1 : 0.38
        }
        VariantBadge {
            visible: disc.showVariant && svgBody.length > 0
            x: parent.width - 12; y: parent.height - 12
            width: 15; height: 15
            kind: disc.kind
            active: disc.powered
        }
    }
    component ConnectionLine: Item {
        id: link
        readonly property color tone: window.hostOnline ? Theme.success : window.hostLinking ? Theme.warning : host.state === "error" ? Theme.danger : Theme.inkFaint
        implicitHeight: 12
        Accessible.ignored: true
        Rectangle { visible: window.hostOnline; anchors.verticalCenter: parent.verticalCenter; width: parent.width; height: 2; radius: 1; color: link.tone }
        Row {
            visible: !window.hostOnline; clip: true
            anchors.verticalCenter: parent.verticalCenter; width: parent.width; spacing: 6
            Repeater { model: Math.max(0, Math.ceil(link.width / 12)); Rectangle { width: 6; height: 2; radius: 1; color: link.tone } }
        }
        Rectangle {
            id: traveller
            visible: window.hostLinking && window.motionEnabled
            width: 8; height: 8; radius: 4; color: link.tone
            anchors.verticalCenter: parent.verticalCenter
            SequentialAnimation on x {
                running: traveller.visible; loops: Animation.Infinite
                NumberAnimation { from: 0; to: Math.max(0, link.width - 8); duration: Theme.durLoop; easing.type: Easing.InOutSine }
                NumberAnimation { from: Math.max(0, link.width - 8); to: 0; duration: Theme.durLoop; easing.type: Easing.InOutSine }
            }
        }
    }
    component EngravedWordmark: Item {
        id: wordmark
        property alias text: face.text
        readonly property real relief: 1.8
        implicitWidth: face.implicitWidth + relief
        implicitHeight: face.implicitHeight + relief
        // An engraved glyph has a dark upper-left wall and a lit lower-right wall.
        // The darker face keeps the word readable against the same neumorphic panel.
        Label {
            id: darkWall
            Accessible.ignored: true
            x: 0; y: 0
            text: face.text
            color: Theme.shade
            opacity: 0.6
            font: face.font
        }
        Label {
            id: lightWall
            Accessible.ignored: true
            x: wordmark.relief; y: wordmark.relief
            text: face.text
            color: Theme.highlight
            opacity: 0.92
            font: face.font
        }
        Label {
            id: face
            x: wordmark.relief / 2; y: wordmark.relief / 2
            text: "Orbis"
            color: Theme.inkMuted
            font.pixelSize: Theme.title
            font.weight: Font.DemiBold

        }
    }
    component DialogSurface: Surface {
        anchors.fill: parent; anchors.margins: -16; margin: 16
        cornerRadius: Theme.radiusXl; shadowScale: 1
        surface: Theme.surfaceBase
    }
    component SoftDialog: Dialog {
        id: dialog
        readonly property int orbisSurfaceLevel: 0
        padding: 16
        palette.window: Theme.surfaceBase
        palette.windowText: Theme.ink
        background: DialogSurface { floatsOverModal: dialog.modal }
        header: Label {
            text: dialog.title; visible: text.length > 0
            padding: 16; bottomPadding: 16
            font.pixelSize: Theme.title; font.weight: Font.DemiBold; color: Theme.ink
            wrapMode: Text.WordWrap
        }
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.34) }
        enter: Transition {
            ParallelAnimation {
                NumberAnimation { property: "opacity"; from: 0; to: 1; duration: window.motionEnabled ? Theme.durPanel : 0; easing.type: Easing.OutCubic }
                NumberAnimation { property: "scale"; from: 0.96; to: 1; duration: window.motionEnabled ? Theme.durPanel : 0; easing.type: Easing.OutCubic }
            }
        }
        exit: Transition {
            ParallelAnimation {
                NumberAnimation { property: "opacity"; from: 1; to: 0; duration: window.motionEnabled ? Theme.durExit : 0; easing.type: Easing.InCubic }
                NumberAnimation { property: "scale"; from: 1; to: 0.96; duration: window.motionEnabled ? Theme.durExit : 0; easing.type: Easing.InCubic }
            }
        }
        footer: SoftDialogButtons { visible: count > 0 }
    }
    component SoftDialogButtons: DialogButtonBox {
        readonly property int orbisSurfaceLevel: 0
        spacing: 8; padding: 16; alignment: Qt.AlignRight
        background: Item {}
        delegate: ActionButton {}
    }
    component SoftDialogActions: Pane {
        id: dialogActions
        readonly property int orbisSurfaceLevel: 0
        default property alias actions: actionRow.data
        spacing: 8; padding: 16
        background: Item {}
        contentItem: RowLayout { id: actionRow; spacing: dialogActions.spacing }
    }
    component SoftSwitch: Switch {
        id: softSwitch
        property bool marksProviderDirty: true
        property string agentKind: ""
        readonly property string stateLabel: checked ? "开" : "关"
        readonly property color latchTint: agentKind.length > 0 ? Theme.agent(agentKind) : Theme.accent
        readonly property real latchNudge: hovered && enabled && !down ? (checked ? -5 : 5) : 0
        Accessible.name: (text || "开关") + "，当前状态：" + stateLabel
        onToggled: if (marksProviderDirty && providerDialog.visible && !window.loadingProviderDraft) window.providerFormDirty = true
        spacing: 12
        implicitHeight: Theme.touchTarget
        hoverEnabled: true
        // ADR-0109: unified 60x30 mechanical latch switch (24px bolt, 22px porcelain face, 20px target socket, 6px status dot).
        Layout.fillWidth: true
        indicator: Item {
            implicitWidth: 60
            implicitHeight: 30
            x: softSwitch.width - width - softSwitch.rightPadding
            y: (softSwitch.height - height) / 2
            Surface {
                anchors.fill: parent
                margin: 3
                cornerRadius: height / 2
                inset: true
                shadowScale: 0.4
                hovered: softSwitch.hovered && softSwitch.enabled
                disabled: !softSwitch.enabled
                focused: softSwitch.activeFocus
            }
            Rectangle {
                x: parent.width - 12 - 3 - width / 2
                y: (parent.height - height) / 2
                width: 20
                height: 20
                radius: 10
                color: "transparent"
                border.width: softSwitch.checked ? 1.5 : 1
                border.color: softSwitch.checked && softSwitch.enabled ? softSwitch.latchTint : Theme.hairline
            }
            Item {
                id: switchBolt
                x: (softSwitch.checked ? (parent.width - width - 3) : 3) + softSwitch.latchNudge
                y: (parent.height - height) / 2
                width: 24
                height: 24
                Behavior on x {
                    enabled: window.motionEnabled
                    NumberAnimation { duration: 260; easing.type: Easing.OutCubic }
                }
                Rectangle {
                    x: (switchBolt.width - width) / 2 + (softSwitch.down ? 2 : -2)
                    y: (switchBolt.height - height) / 2 + (softSwitch.down ? 2 : -2)
                    width: 22
                    height: 22
                    radius: 11
                    color: Theme.highlight
                    opacity: softSwitch.enabled ? 0.9 : 0.5
                }
                Rectangle {
                    x: (switchBolt.width - width) / 2 + (softSwitch.down ? -2 : 2)
                    y: (switchBolt.height - height) / 2 + (softSwitch.down ? -2 : 2)
                    width: 22
                    height: 22
                    radius: 11
                    color: Theme.shade
                    opacity: softSwitch.enabled ? 0.78 : 0.42
                }
                Rectangle {
                    anchors.centerIn: parent
                    width: 22
                    height: 22
                    radius: 11
                    color: Theme.surfaceBase
                    border.width: 1
                    border.color: Theme.hairline
                }
                Rectangle {
                    anchors.centerIn: parent
                    width: 6
                    height: 6
                    radius: 3
                    color: softSwitch.checked && softSwitch.enabled ? softSwitch.latchTint : Theme.inkFaint
                }
            }
        }
        contentItem: Label {
            text: softSwitch.text
            leftPadding: agentMark.hasMark ? agentMark.width + 8 : 0
            rightPadding: softSwitch.indicator.width + softSwitch.spacing
            verticalAlignment: Text.AlignVCenter
            color: softSwitch.enabled ? Theme.ink : Theme.inkFaint
            font.pixelSize: Theme.body
            wrapMode: Text.WordWrap
            AgentMark {
                id: agentMark
                anchors.verticalCenter: parent.verticalCenter
                x: 0
                kind: softSwitch.agentKind; visible: hasMark
            }
        }
    }
    component SoftComboBox: ComboBox {
        id: softCombo
        property bool inModal: false
        onActivated: if (providerDialog.visible && !window.loadingProviderDraft) window.providerFormDirty = true
        implicitHeight: Theme.fieldHeight
        implicitWidth: 180
        leftPadding: 14; rightPadding: 42
        font.pixelSize: Theme.body
        contentItem: TextField {
            text: softCombo.editable ? softCombo.editText : softCombo.displayText
            font: softCombo.font
            color: softCombo.enabled ? Theme.ink : Theme.inkFaint
            placeholderTextColor: Theme.inkMuted
            verticalAlignment: Text.AlignVCenter
            readOnly: !softCombo.editable
            selectByMouse: true
            background: Item {}
            onTextEdited: if (softCombo.editable) softCombo.editText = text
        }
        indicator: SymbolIcon {
            x: softCombo.width - width - 16; y: (softCombo.height - height) / 2
            width: 22; height: 22; name: "keyboard_arrow_down"
            color: softCombo.enabled ? Theme.inkMuted : Theme.inkFaint
        }
        background: Surface {
            anchors.fill: parent; anchors.margins: -8; margin: 8; cornerRadius: Theme.radiusMd
            inset: true; focused: softCombo.activeFocus; disabled: !softCombo.enabled
        }
        delegate: ItemDelegate {
            width: softCombo.width - 16; implicitHeight: Theme.controlHeight
            highlighted: softCombo.highlightedIndex === index
            contentItem: Text {
                text: modelData && softCombo.textRole ? modelData[softCombo.textRole] : modelData
                color: softCombo.enabled ? Theme.ink : Theme.inkFaint
                font.pixelSize: Theme.body; verticalAlignment: Text.AlignVCenter
                elide: Text.ElideRight
            }
            background: Surface {
                anchors.fill: parent; margin: 0; cornerRadius: Theme.radiusMd
                inset: parent.highlighted || parent.down; surface: Theme.surfaceBase
            }
        }
        popup: Popup {
            y: softCombo.height - 1; width: softCombo.width
            padding: 8
            implicitHeight: Math.min(contentItem.implicitHeight + topPadding + bottomPadding, 320)
            contentItem: ListView {
                clip: true
                implicitHeight: Math.min(contentHeight, 304)
                model: softCombo.popup.visible ? softCombo.delegateModel : null
                currentIndex: softCombo.highlightedIndex
                highlightMoveDuration: 0
            }
            background: Surface {
                anchors.fill: parent; anchors.margins: -12; margin: 12
                cornerRadius: Theme.radiusLg; surface: Theme.surfaceBase; shadowScale: 1
                floatsOverModal: softCombo.inModal
            }
        }
    }
    component ProviderComboBox: SoftComboBox { inModal: true }
    component SoftCheckBox: CheckBox {
        id: softCheck
        property bool marksProviderDirty: true
        onToggled: if (marksProviderDirty && providerDialog.visible && !window.loadingProviderDraft) window.providerFormDirty = true
        spacing: 12
        implicitHeight: Theme.touchTarget
        indicator: Item {
            implicitWidth: 24; implicitHeight: 24
            x: softCheck.leftPadding; y: (softCheck.height - height) / 2
                        Surface {
                anchors.fill: parent; anchors.margins: -8; margin: 8
                inset: softCheck.checked || softCheck.down; shadowScale: 0.4; disabled: !softCheck.enabled; focused: softCheck.activeFocus; cornerRadius: Theme.radiusXs
            }
            SymbolIcon {
                anchors.centerIn: parent; visible: softCheck.checked
                name: "check"; width: 16; height: 16
                color: softCheck.enabled ? Theme.accent : Theme.inkFaint
            }
        }
        contentItem: Label {
            text: softCheck.text
            leftPadding: softCheck.indicator.width + softCheck.spacing
            verticalAlignment: Text.AlignVCenter
            color: softCheck.enabled ? Theme.inkMuted : Theme.inkFaint
        }
    }
    component SoftTextArea: TextArea {
        onTextChanged: if (activeFocus && providerDialog.visible && !window.loadingProviderDraft) window.providerFormDirty = true
        implicitHeight: 96
        leftPadding: 16; rightPadding: 16; topPadding: 12; bottomPadding: 12
        selectByMouse: true
        color: Theme.ink
        placeholderTextColor: Theme.inkMuted
        background: Surface {
            anchors.fill: parent; anchors.margins: -8; margin: 8; cornerRadius: Theme.radiusMd
            inset: true; focused: parent.activeFocus; disabled: !parent.enabled
        }
    }
    component SoftToolButton: ToolButton {
        id: softTool
        property string symbol: "more_horiz"
        readonly property int iconSize: Math.min(width, height) >= 40 ? Theme.iconSm : Theme.iconXs
        Accessible.name: text || ({close:"关闭",arrow_upward:"上移",arrow_downward:"下移",more_horiz:"更多",info:"说明"})[symbol] || "操作"
        padding: 0
        leftPadding: 0
        rightPadding: 0
        topPadding: 0
        bottomPadding: 0
        implicitWidth: Theme.touchTarget
        implicitHeight: Theme.touchTarget
        hoverEnabled: true
        contentItem: Item {
            SymbolIcon {
                anchors.centerIn: parent
                width: softTool.iconSize
                height: softTool.iconSize
                name: softTool.symbol
                color: !softTool.enabled ? Theme.inkFaint : softTool.checked ? Theme.accent : softTool.hovered ? Theme.ink : Theme.inkMuted
                scale: softTool.down ? 0.94 : 1
                opacity: softTool.down ? 0.82 : 1
                Behavior on scale { enabled: window.motionEnabled; NumberAnimation { duration: softTool.down ? Theme.durPress : Theme.durRelease; easing.type: Easing.OutCubic } }
            }
        }
        background: Surface {
            readonly property real pad: Math.min(4, Math.max(0, (Math.min(softTool.width, softTool.height) - 24) / 2))
            x: pad - 8; y: pad - 8
            width: Math.max(0, softTool.width - pad * 2) + 16
            height: Math.max(0, softTool.height - pad * 2) + 16
            margin: 8
            cornerRadius: Math.max(0, Math.min(softTool.width, softTool.height) - pad * 2) / 2
            inset: softTool.down || softTool.checked
            focused: softTool.activeFocus; disabled: !softTool.enabled; hovered: softTool.hovered
        }
    }
    // Quiet in-list controls: one flat target that only gains a fill under the pointer.
    component RowToolButton: ToolButton {
        id: rowTool
        property string symbol: "more_horiz"
        property string label: ""
        implicitWidth: 36; implicitHeight: 36
        hoverEnabled: true
        Accessible.name: label
        ToolTip.visible: hovered && label.length > 0; ToolTip.text: label; ToolTip.delay: 500
        contentItem: Item {
            SymbolIcon {
                anchors.centerIn: parent; width: Theme.iconSm; height: Theme.iconSm
                name: rowTool.symbol; color: !rowTool.enabled ? Theme.inkFaint : rowTool.hovered ? Theme.ink : Theme.inkMuted
                scale: rowTool.down ? 0.94 : 1
                Behavior on scale { enabled: window.motionEnabled; NumberAnimation { duration: rowTool.down ? Theme.durPress : Theme.durRelease; easing.type: Easing.OutCubic } }
            }
        }
        background: Rectangle { radius: Theme.radiusXs; color: rowTool.hovered && rowTool.enabled ? Theme.surfaceTop : "transparent"; border.width: rowTool.visualFocus ? 1 : 0; border.color: Theme.accent }
    }
    component RowTextButton: AbstractButton {
        id: rowText
        property string symbol: ""
        implicitHeight: 40; implicitWidth: rowTextContent.implicitWidth + 20
        hoverEnabled: true
        Accessible.name: text
        contentItem: Item {
            RowLayout {
                id: rowTextContent
                anchors.left: parent.left; anchors.leftMargin: 10; anchors.verticalCenter: parent.verticalCenter; spacing: 8
                SymbolIcon { visible: rowText.symbol.length > 0; name: rowText.symbol; Layout.preferredWidth: Theme.iconXs; Layout.preferredHeight: Theme.iconXs; color: rowTextLabel.color }
                Label { id: rowTextLabel; text: rowText.text; color: !rowText.enabled ? Theme.inkFaint : rowText.hovered ? Theme.ink : Theme.inkMuted; font.pixelSize: Theme.caption; font.weight: Font.DemiBold; Accessible.ignored: true }
            }
        }
        background: Rectangle { radius: Theme.radiusSm; color: rowText.hovered && rowText.enabled ? Theme.surfaceLift : "transparent"; border.width: rowText.visualFocus ? 1 : 0; border.color: Theme.accent }
    }
    component SoftMenuItem: MenuItem {
        id: softMenuItem
        property bool danger: false
        implicitHeight: visible ? 40 : 0
        leftPadding: 14; rightPadding: 14
        contentItem: Label { text: softMenuItem.text; verticalAlignment: Text.AlignVCenter; font.pixelSize: Theme.label; color: !softMenuItem.enabled ? Theme.inkFaint : softMenuItem.danger ? Theme.danger : Theme.ink }
        background: Rectangle { radius: Theme.radiusXs; color: softMenuItem.highlighted && softMenuItem.enabled ? Theme.surfaceTop : "transparent" }
    }
    component QuotaMeter: RowLayout {
        id: meter
        property string label: ""
        property var remaining
        visible: remaining !== undefined && remaining !== null
        spacing: 6
        Label { text: meter.label; color: Theme.inkMuted; font.pixelSize: Theme.caption }
        Rectangle {
            Layout.fillWidth: true; Layout.minimumWidth: 28; Layout.preferredWidth: 60; Layout.preferredHeight: 5; radius: 2.5; color: Theme.hairline
            Rectangle {
                width: parent.width * Math.max(0, Math.min(1, Number(meter.remaining || 0) / 100)); height: parent.height; radius: 2.5
                color: Number(meter.remaining) <= 20 ? Theme.warning : Theme.agent(window.detailKind)
            }
        }
        Label { text: (meter.remaining || 0) + "%"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
    }
    component InfoHintButton: SoftToolButton {
        property bool expanded: false
        symbol: "info"
        checked: expanded
        onClicked: expanded = !expanded
        ToolTip.visible: hovered && !expanded
        ToolTip.text: Accessible.name
    }
    // HOST-GATEWAY-MODE-01: one draft choice; only the card's Apply action saves it.
    component ConnectionModePicker: Control {
        id: picker
        property var options: []
        property int currentIndex: 0
        signal picked(int index)
        padding: 4
        Accessible.role: Accessible.Grouping
        Accessible.name: "连接方式"
        ButtonGroup { id: modeGroup }
        background: Surface {
            anchors.fill: parent; anchors.margins: -8; margin: 8
            cornerRadius: Theme.radiusMd; inset: true; disabled: !picker.enabled
        }
        contentItem: RowLayout {
            spacing: 4
            Repeater {
                model: picker.options
                delegate: RadioButton {
                    id: option
                    required property int index
                    required property string modelData
                    objectName: picker.objectName + "-" + index
                    Layout.fillWidth: true; Layout.preferredWidth: 1
                    implicitHeight: Theme.touchTarget
                    text: modelData
                    checked: picker.currentIndex === index
                    ButtonGroup.group: modeGroup
                    Accessible.role: Accessible.RadioButton
                    Accessible.name: option.text
                    hoverEnabled: true
                    onClicked: if (picker.currentIndex !== index) picker.picked(index)
                    indicator: null
                    contentItem: Item {
                        implicitWidth: optionLabel.implicitWidth + 24
                        implicitHeight: optionLabel.implicitHeight
                        Row {
                            anchors.centerIn: parent; spacing: 8
                            Accessible.ignored: true
                            Rectangle {
                                anchors.verticalCenter: parent.verticalCenter
                                width: 16; height: width; radius: width / 2
                                color: "transparent"
                                border.color: !option.enabled ? Theme.inkFaint : option.checked ? Theme.accent : Theme.inkMuted
                                Rectangle {
                                    anchors.centerIn: parent
                                    width: 8; height: width; radius: width / 2
                                    visible: option.checked
                                    color: parent.border.color
                                }
                            }
                            Text {
                                id: optionLabel
                                anchors.verticalCenter: parent.verticalCenter
                                text: option.text
                                font.family: option.font.family
                                font.pixelSize: option.font.pixelSize
                                font.weight: option.checked ? Font.DemiBold : Font.Normal
                                color: !option.enabled ? Theme.inkFaint : option.checked ? Theme.accent : Theme.ink
                            }
                        }
                    }
                    background: Rectangle {
                        radius: Theme.radiusSm
                        color: option.checked || option.down
                            ? Theme.surfaceTop
                            : option.enabled && option.hovered
                                ? Qt.alpha(Theme.surfaceTop, 0.55)
                                : "transparent"
                        border.width: option.visualFocus ? 1 : 0
                        border.color: Theme.accent
                        Behavior on color { enabled: window.motionEnabled; ColorAnimation { duration: Theme.durState } }
                    }
                }
            }
        }
    }
    Image {
        id: ceramicGrainTile
        objectName: "ceramicGrainOverlay"
        anchors.fill: parent
        z: 999
        source: Theme.ceramicGrainDataUri
        fillMode: Image.Tile
        opacity: Theme.ceramicGrainOpacity
        visible: window.visible
        enabled: false
        Accessible.ignored: true
    }
    Image {
        id: themeOverlay
        anchors.fill: parent; z: 1000; visible: false
    }
    SequentialAnimation {
        id: themeFade
        NumberAnimation { target: themeOverlay; property: "opacity"; from: 1; to: 0; duration: Theme.durPanel; easing.type: Easing.OutCubic }
        ScriptAction { script: { themeOverlay.visible = false; themeOverlay.source = ""; themeSnapshot = null } }
    }
    // ADR-0104: 仅在窗口可见、激活且位于概览页时以低频 5 秒轮询资源摘要，隐藏或切页立即停止。
    Timer {
        id: overviewResourceTimer
        interval: 5000
        repeat: true
        running: window.visible && window.active && window.page === 0 && host.bridgeReady
        triggeredOnStart: true
        onTriggered: host.refreshResources(false)
    }
    SoftDialog {
        id: overviewResourceConfirmDialog
        objectName: "overviewResourceConfirmDialog"
        parent: Overlay.overlay
        anchors.centerIn: parent
        modal: true; width: 420
        title: window.overviewResourceConfirm ? window.overviewResourceConfirm.title : ""
        onClosed: window.overviewResourceConfirm = null
        Hint {
            width: parent.width
            text: window.overviewResourceConfirm ? window.overviewResourceConfirm.detail : ""
        }
        footer: SoftDialogButtons {
            ActionButton { text: "取消"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole }
            ActionButton {
                text: window.overviewResourceConfirm && window.overviewResourceConfirm.destructive ? "确认结束" : "确认重启"
                danger: Boolean(window.overviewResourceConfirm && window.overviewResourceConfirm.destructive)
                primary: Boolean(window.overviewResourceConfirm && !window.overviewResourceConfirm.destructive)
                DialogButtonBox.buttonRole: DialogButtonBox.AcceptRole
            }
            onAccepted: {
                var payload = window.overviewResourceConfirm ? window.overviewResourceConfirm.action : null
                overviewResourceConfirmDialog.accept()
                if (payload) host.runResourceAction(payload)
            }
            onRejected: overviewResourceConfirmDialog.reject()
        }
    }
    RowLayout {
        id: mainLayout
        anchors.fill: parent
        spacing: 0
        Rectangle {
            Layout.preferredWidth: Theme.hostSidebar; Layout.fillHeight: true
            color: Theme.surfaceBase
            ColumnLayout {
                anchors.fill: parent; anchors.margins: 20; spacing: 10
                RowLayout {
                    Layout.topMargin: 18; Layout.bottomMargin: 3; spacing: 10
                    Image { source: "qrc:/src/assets/orbis.png"; Layout.preferredWidth: 40; Layout.preferredHeight: 40; sourceSize: Qt.size(Math.ceil(40 * Screen.devicePixelRatio), Math.ceil(40 * Screen.devicePixelRatio)); smooth: true }
                    EngravedWordmark { text: "Orbis" }
                }
                Label { text: "Nothing But the Remote"; color: Theme.inkMuted; font.pixelSize: Theme.caption; Layout.leftMargin: 4; Layout.bottomMargin: 16 }
                // Dedicated Orbis Bot companion spotlight card (separated from flat utility nav)
                Button {
                    id: botSpotlightBtn
                    objectName: "page-button-7"
                    readonly property var botSnap: host && host.hostBot ? host.hostBot : ({})
                    readonly property bool botEnabled: botSnap.enabled !== false
                    readonly property var board: Workbench.project(botSnap.items || [], botSnap.collabGroups || [], botSnap.allowApprovalDelegation === true)
                    readonly property int botRunning: board.running
                    readonly property int botNeedsYou: board.personal
                    readonly property string botMascotState: botNeedsYou > 0 ? "needs_you"
                        : (botRunning > 0 || (botEnabled && botSnap.status === "running")) ? "running"
                        : !botEnabled ? "offline" : "idle"
                    readonly property string botStatusCaption: botNeedsYou > 0 ? (botNeedsYou + " 项待确认")
                        : botRunning > 0 ? (botRunning + " 个运行中")
                        : !botEnabled ? "未启用"
                        : botSnap.status === "running" ? "运行中"
                        : board.items.length + board.groups.length > 0 ? "工作台 " + (board.items.length + board.groups.length) + " 项" : "空闲"
                    readonly property color botStatusColor: botNeedsYou > 0 ? Theme.warning
                        : (botRunning > 0 || (botEnabled && botSnap.status === "running")) ? Theme.success
                        : !botEnabled ? Theme.inkFaint : Theme.inkMuted
                    property real selectionProgress: window.page === 7 || down ? 1 : 0
                    Behavior on selectionProgress { enabled: window.motionEnabled; NumberAnimation { duration: Theme.durSelection; easing.type: Easing.OutCubic } }
                    Accessible.role: Accessible.PageTab
                    Accessible.name: "Orbis Bot 工作台 " + botStatusCaption
                    Accessible.selected: window.page === 7
                    Layout.fillWidth: true
                    Layout.bottomMargin: 6
                    implicitHeight: 68
                    leftPadding: 12
                    rightPadding: 12
                    topPadding: 0
                    bottomPadding: 0
                    hoverEnabled: true
                    onClicked: window.selectPage(7)
                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                    contentItem: Item {
                        clip: true
                        scale: botSpotlightBtn.down ? 0.96 : 1
                        opacity: botSpotlightBtn.down ? 0.86 : 1
                        Behavior on scale {
                            enabled: window.motionEnabled
                            NumberAnimation {
                                duration: botSpotlightBtn.down ? Theme.durPress : 220
                                easing.type: botSpotlightBtn.down ? Easing.OutCubic : Easing.OutBack
                                easing.overshoot: 0.85
                            }
                        }
                        RowLayout {
                            anchors.fill: parent
                            spacing: 10
                        OrbisBotAvatar {
                            id: sidebarBotAvatar
                            objectName: "sidebarBotAvatar"
                            Layout.preferredWidth: 40
                            Layout.preferredHeight: 40
                            useEntryIcon: true
                            status: botSpotlightBtn.botMascotState
                            animated: botSpotlightBtn.hovered || botSpotlightBtn.botMascotState === "running"
                            showStatusDot: false
                        }
                        ColumnLayout {
                            Layout.fillWidth: true
                            Layout.minimumWidth: 0
                            spacing: 3
                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 6
                                Label {
                                    text: "Orbis Bot"
                                    color: window.page === 7 ? Theme.accent : Theme.ink
                                    font.pixelSize: Theme.body
                                    font.weight: Font.DemiBold
                                    elide: Text.ElideRight
                                    Layout.fillWidth: true
                                }
                                Rectangle {
                                    visible: botSpotlightBtn.botNeedsYou > 0
                                    implicitHeight: 22
                                    implicitWidth: String(botSpotlightBtn.botNeedsYou).length <= 1
                                        ? 22
                                        : Theme.capsuleWidth(22, botBadgeLbl.implicitWidth, false, false, 0, 0)
                                    radius: 11
                                    color: Qt.alpha(Theme.warning, Theme.dark ? 0.22 : 0.14)
                                    Label {
                                        id: botBadgeLbl
                                        anchors.centerIn: parent
                                        text: String(botSpotlightBtn.botNeedsYou)
                                        color: Theme.warning
                                        font.pixelSize: Theme.caption
                                        font.weight: Font.DemiBold
                                        font.features: ({ "tnum": 1 })
                                    }
                                }
                            }
                            StatusLabel {
                                Layout.fillWidth: true
                                text: botSpotlightBtn.botStatusCaption
                                color: botSpotlightBtn.botStatusColor
                                dotColor: botSpotlightBtn.botStatusColor
                                idle: botSpotlightBtn.botMascotState === "idle" || botSpotlightBtn.botMascotState === "offline"
                                syncing: botSpotlightBtn.botMascotState === "running"
                                font.pixelSize: Theme.caption
                                font.features: ({ "tnum": 1 })
                            }
                        }
                        }
                    }
                    background: Item {
                        Surface {
                            anchors.fill: parent
                            anchors.margins: -10
                            margin: 10
                            cornerRadius: Theme.radiusMd
                            inset: false
                            shadowScale: 0.65
                            opacity: 1 - botSpotlightBtn.selectionProgress
                            hovered: botSpotlightBtn.hovered
                            focused: botSpotlightBtn.activeFocus
                            activeAura: botSpotlightBtn.botMascotState === "running" && botSpotlightBtn.selectionProgress < 0.5
                            auraColor: botSpotlightBtn.botStatusColor
                        }
                        Surface {
                            anchors.fill: parent
                            anchors.margins: -10
                            margin: 10
                            cornerRadius: Theme.radiusMd
                            inset: true
                            shadowScale: 0.45
                            opacity: botSpotlightBtn.selectionProgress
                            focused: botSpotlightBtn.activeFocus
                            activeAura: botSpotlightBtn.botMascotState === "running" && botSpotlightBtn.selectionProgress >= 0.5
                            auraColor: botSpotlightBtn.botStatusColor
                        }
                    }
                }
                Rectangle {
                    Layout.fillWidth: true
                    Layout.leftMargin: 4
                    Layout.rightMargin: 4
                    Layout.bottomMargin: 6
                    height: 1
                    color: Qt.alpha(Theme.hairline, 0.75)
                }
                Item {
                    id: sidebarNavGroup
                    Layout.fillWidth: true
                    implicitHeight: sidebarNavColumn.implicitHeight
                    readonly property int activeOrderIndex: window.sidebarPageOrder.indexOf(window.sidebarActivePage)
                    property int lastValidOrderIndex: activeOrderIndex >= 0 ? activeOrderIndex : 0
                    onActiveOrderIndexChanged: if (activeOrderIndex >= 0) lastValidOrderIndex = activeOrderIndex
                    Surface {
                        id: sidebarSlidingRecess
                        objectName: "sidebarSlidingRecess"
                        x: -12
                        y: sidebarNavGroup.lastValidOrderIndex * (48 + sidebarNavColumn.spacing) - 12
                        width: sidebarNavGroup.width + 24
                        height: 48 + 24
                        margin: 12
                        cornerRadius: Theme.radiusMd
                        inset: true
                        opacity: window.motionEnabled && sidebarNavGroup.activeOrderIndex >= 0 ? 1 : 0
                        Behavior on y {
                            enabled: window.motionEnabled
                            NumberAnimation { duration: 280; easing.type: Easing.OutBack; easing.overshoot: 0.72 }
                        }
                        Behavior on opacity {
                            enabled: window.motionEnabled
                            NumberAnimation { duration: Theme.durState; easing.type: Easing.OutCubic }
                        }
                    }
                    ColumnLayout {
                        id: sidebarNavColumn
                        width: parent.width
                        spacing: 10
                        Repeater {
                            model: window.sidebarPageOrder
                            delegate: Button {
                                id: pageButton
                                readonly property int pageIndex: Number(modelData)
                                readonly property string pageTitle: window.pageNames[pageIndex]
                                objectName: "page-button-" + pageIndex
                                readonly property bool navSelected: window.sidebarActivePage === pageIndex
                                property real selectionProgress: navSelected || down ? 1 : 0
                                Behavior on selectionProgress { enabled: window.motionEnabled; NumberAnimation { duration: Theme.durSelection; easing.type: Easing.OutCubic } }
                                Accessible.role: Accessible.PageTab
                                Accessible.name: pageTitle
                                Accessible.selected: navSelected
                                required property var modelData
                                required property int index
                                Layout.fillWidth: true; implicitHeight: 48
                                onClicked: window.selectPage(pageIndex)
                                contentItem: RowLayout {
                                    spacing: 15
                                    SymbolIcon { name: ["computer", "qr_code_scanner", "tune", "settings", "menu", "memory", "build", "bot", "bar_chart", "cloud"][pageButton.pageIndex]; color: pageButton.navSelected ? Theme.accent : Theme.inkMuted; Layout.leftMargin: 16; Layout.preferredWidth: Theme.iconMd; Layout.preferredHeight: Theme.iconMd }
                                    Label { text: pageButton.pageTitle; color: pageButton.navSelected ? Theme.accent : Theme.inkMuted; font.weight: pageButton.navSelected ? Font.DemiBold : Font.Normal; Layout.fillWidth: true }
                                    StatusDot {
                                        visible: pageButton.pageIndex === 9 && (host.geminiMcpEnabled || host.geminiMcpState !== "off")
                                        Layout.rightMargin: 12
                                        color: host.geminiMcpState === "ready" ? Theme.success : (host.geminiMcpState === "error" || host.geminiMcpState === "ct_alert" ? Theme.danger : Theme.accent)
                                        syncing: host.geminiMcpState === "connecting" || host.geminiMcpState === "issuing_cert"
                                    }
                                    Rectangle { Layout.preferredWidth: 8; Layout.preferredHeight: 8; radius: 4; color: Theme.warning; Layout.rightMargin: 12; visible: window.pageHasUpdate(pageButton.pageIndex) }
                                }
                                background: Item {
                                    Surface { anchors.fill: parent; anchors.margins: -12; margin: 12; cornerRadius: Theme.radiusMd; inset: false; opacity: (pageButton.hovered || pageButton.activeFocus ? 1 : 0) * (1 - pageButton.selectionProgress); focused: pageButton.activeFocus }
                                    Surface { anchors.fill: parent; anchors.margins: -12; margin: 12; cornerRadius: Theme.radiusMd; inset: true; opacity: !window.motionEnabled ? pageButton.selectionProgress : (pageButton.down && !pageButton.navSelected ? 1 : 0); focused: pageButton.activeFocus }
                                }
                            }
                        }
                    }
                }
                Item { Layout.fillHeight: true }
                Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline }
                RowLayout {
                    Layout.topMargin: 10; Layout.bottomMargin: 6; Layout.fillWidth: true; spacing: 8
                    ColumnLayout {
                        Layout.fillWidth: true; spacing: 4
                        StatusLabel {
                            objectName: "hostConnectionStatus"
                            Layout.fillWidth: true
                            text: window.stateText(); font.pixelSize: Theme.caption
                            dotColor: window.statusActivatedOnline
                                ? Theme.success
                                : window.statusActivatedLinking
                                    ? Theme.warning
                                    : window.connectionError
                                        ? Theme.danger
                                        : Theme.inkFaint
                            idle: !window.statusActivatedOnline && !window.statusActivatedLinking && !window.connectionError
                            syncing: window.statusActivatedLinking
                        }
                        AbstractButton {
                            id: sidebarVersionButton
                            objectName: "sidebarVersionButton"
                            Layout.fillWidth: true
                            Layout.leftMargin: -8
                            implicitHeight: 28
                            leftPadding: 8; rightPadding: 8
                            topPadding: 0; bottomPadding: 0
                            hoverEnabled: true
                            enabled: !host.hostUpdating && !host.exiting && !host.hostCheckingUpdates
                            readonly property string baseVersionText: (Qt.platform.os === "osx" ? "macOS v" : Qt.platform.os === "linux" ? "Linux v" : "Windows v") + host.version
                            Accessible.name: host.hostUpdateAvailable ? baseVersionText + "，升级到 v" + host.hostUpdateVersion : baseVersionText
                            ToolTip.visible: hovered; ToolTip.delay: 350
                            ToolTip.text: host.hostUpdating ? "正在升级到 v" + host.hostUpdateVersion
                                : host.hostUpdateAvailable ? "升级到 v" + host.hostUpdateVersion
                                : host.hostCheckingUpdates ? "正在自动检查更新…"
                                : "后台自动检测更新 · 点击立即复查"
                            HoverHandler { cursorShape: sidebarVersionButton.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                            onClicked: {
                                if (host.hostUpdateAvailable) host.updateHost()
                                else host.checkUpdates()
                            }
                            contentItem: Item {
                                scale: sidebarVersionButton.down ? 0.96 : 1
                                opacity: sidebarVersionButton.down ? 0.85 : 1
                                Behavior on scale { enabled: window.motionEnabled; NumberAnimation { duration: sidebarVersionButton.down ? Theme.durPress : Theme.durRelease; easing.type: Easing.OutCubic } }
                                RowLayout {
                                    anchors.fill: parent
                                    spacing: 6
                                    Label {
                                        objectName: "sidebarVersionText"
                                        text: host.hostUpdating ? "正在升级…"
                                            : host.hostCheckingUpdates ? sidebarVersionButton.baseVersionText + " · 检查中"
                                            : sidebarVersionButton.baseVersionText
                                        color: sidebarVersionButton.hovered && sidebarVersionButton.enabled ? Theme.ink : Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        elide: Text.ElideRight
                                        Layout.maximumWidth: parent.width - (sidebarUpdateHostIcon.visible ? 20 : 0)
                                    }
                                    SymbolIcon {
                                        id: sidebarUpdateHostIcon
                                        objectName: "sidebarUpdateHostButton"
                                        visible: host.hostUpdateAvailable && !host.hostUpdating
                                        name: "download"
                                        color: Theme.warning
                                        Layout.preferredWidth: 14
                                        Layout.preferredHeight: 14
                                    }
                                    Item { Layout.fillWidth: true }
                                }
                            }
                            background: Item {
                                Surface {
                                    anchors.fill: parent; anchors.margins: -8; margin: 8
                                    cornerRadius: Theme.radiusSm; shadowScale: 0.45; inset: false
                                    opacity: (sidebarVersionButton.hovered || sidebarVersionButton.activeFocus) && sidebarVersionButton.enabled && !sidebarVersionButton.down ? 1 : 0
                                    focused: sidebarVersionButton.activeFocus
                                    Behavior on opacity { enabled: window.motionEnabled; NumberAnimation { duration: Theme.durSelection; easing.type: Easing.OutCubic } }
                                }
                                Surface {
                                    anchors.fill: parent; anchors.margins: -8; margin: 8
                                    cornerRadius: Theme.radiusSm; shadowScale: 0.45; inset: true
                                    opacity: sidebarVersionButton.down ? 1 : 0
                                    focused: sidebarVersionButton.activeFocus
                                    Behavior on opacity { enabled: window.motionEnabled; NumberAnimation { duration: Theme.durPress; easing.type: Easing.OutCubic } }
                                }
                            }
                        }
                    }
                    Button {
                        id: settingsEntryButton
                        objectName: "page-button-3"
                        readonly property bool active: window.page === 3 || window.page === 4
                        property real selectionProgress: active || down ? 1 : 0
                        Behavior on selectionProgress { enabled: window.motionEnabled; NumberAnimation { duration: Theme.durSelection; easing.type: Easing.OutCubic } }
                        Layout.alignment: Qt.AlignVCenter
                        implicitWidth: Theme.touchTarget; implicitHeight: Theme.touchTarget
                        hoverEnabled: true
                        Accessible.role: Accessible.PageTab
                        Accessible.name: "设置"
                        Accessible.selected: active
                        ToolTip.visible: hovered; ToolTip.delay: 350; ToolTip.text: "设置"
                        onClicked: window.selectPage(3)
                        HoverHandler { cursorShape: Qt.PointingHandCursor }
                        contentItem: Item {
                            SymbolIcon {
                                anchors.centerIn: parent
                                width: Theme.iconMd; height: Theme.iconMd
                                name: settingsEntryButton.active ? "settings.fill" : "settings"
                                color: settingsEntryButton.active ? Theme.accent : settingsEntryButton.hovered ? Theme.ink : Theme.inkMuted
                                scale: settingsEntryButton.down ? 0.94 : 1
                                opacity: settingsEntryButton.down ? 0.82 : 1
                                Behavior on scale { enabled: window.motionEnabled; NumberAnimation { duration: settingsEntryButton.down ? Theme.durPress : Theme.durRelease; easing.type: Easing.OutCubic } }
                            }
                        }
                        background: Item {
                            Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; cornerRadius: Theme.radiusMd; inset: false; opacity: (settingsEntryButton.hovered || settingsEntryButton.activeFocus ? 1 : 0) * (1 - settingsEntryButton.selectionProgress); focused: settingsEntryButton.activeFocus }
                            Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; cornerRadius: Theme.radiusMd; inset: true; opacity: settingsEntryButton.selectionProgress; focused: settingsEntryButton.activeFocus }
                        }
                    }
                }
            }
        }
        ColumnLayout {
            Layout.fillWidth: true; Layout.fillHeight: true; spacing: 0
            Rectangle {
                Layout.fillWidth: true; Layout.preferredHeight: 82; color: Theme.surfaceBase
                Rectangle { anchors.left: parent.left; anchors.right: parent.right; anchors.bottom: parent.bottom; height: 1; color: Theme.hairline }
                RowLayout {
                    anchors.fill: parent; anchors.leftMargin: 40; anchors.rightMargin: 40; spacing: 12
                    SoftToolButton {
                        objectName: "diagnosticsBackButton"
                        visible: window.page === 4
                        symbol: "arrow_back"
                        Accessible.name: "返回设置"
                        ToolTip.visible: hovered; ToolTip.delay: 350; ToolTip.text: "返回设置"
                        onClicked: window.selectPage(3)
                    }
                    ColumnLayout {
                        spacing: 7
                        Label { text: window.pageNames[window.page]; font.pixelSize: Theme.display; font.weight: Font.DemiBold; color: Theme.ink }
                        Hint { text: ["让电脑上的 Agent，随时与你连接。", "管理这台电脑信任的手机。", "管理电脑上的 Agent。", "按照你的工作习惯设置 Orbis。", "了解连接状态，快速定位问题。", "查看进程、内存与 CPU 占用，管理受管会话与服务。", "统一管理所有 Agent 的 Skill 与 MCP。", "管理本机 Bot 的配置、记忆与派发任务。", "统计本机各 Agent 的 Token 消耗与估算费用。", "通过端到端加密隧道，让 Gemini 网页端与手机端安全连接本机。"][window.page] }
                    }
                    Item { Layout.fillWidth: true }
                    ActionButton {
                        id: resourceBackToOverview
                        objectName: "resourceBackToOverview"
                        visible: window.page === 5
                        text: "返回概览"
                        onClicked: window.selectPage(0)
                    }
                    ActionButton {
                        id: extensionsBackToAgent
                        objectName: "extensionsBackToAgent"
                        visible: window.page === 6
                        text: "返回 Agent"
                        onClicked: window.selectPage(2)
                    }
                    ActionButton {
                        id: usageBackToAgent
                        objectName: "usageBackToAgent"
                        visible: window.page === 8
                        text: "返回 Agent"
                        onClicked: window.selectPage(2)
                    }
                    // HOST-STAR-01: prominent one-click GitHub Star button in the persistent header bar.
                    Button {
                        id: githubStarButton
                        objectName: "githubStarButton"
                        visible: host.githubStarHeaderVisible
                        readonly property bool starring: host.githubStarState === "starring"
                        readonly property bool starred: host.githubStarState === "starred"
                        readonly property bool webMode: host.githubStarState === "web"
                        implicitHeight: 40
                        implicitWidth: Math.max(116, Theme.capsuleWidth(40, starBtnRow.implicitWidth, true, false, 16, 0))
                        enabled: !starring
                        hoverEnabled: true
                        font.pixelSize: Theme.label
                        font.weight: Font.DemiBold
                        Accessible.role: Accessible.Button
                        Accessible.name: starred ? "已经为 Orbis 点过 Star" : webMode ? "打开 Orbis GitHub 仓库" : "在 GitHub 上为 Orbis 点 Star"
                        ToolTip.visible: hovered
                        ToolTip.delay: 300
                        ToolTip.text: starred ? "已经为 Orbis 点过 Star，感谢支持"
                            : webMode ? "在浏览器中打开 Orbis GitHub 仓库"
                            : "一键在 GitHub 为 Orbis 点 Star"
                        onClicked: host.starOnGitHub(false)
                        HoverHandler { cursorShape: githubStarButton.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                        contentItem: Item {
                            implicitWidth: starBtnRow.implicitWidth
                            implicitHeight: Math.max(20, starBtnCaption.implicitHeight)
                            scale: githubStarButton.down ? 0.94 : 1
                            opacity: githubStarButton.down ? 0.82 : 1
                            Behavior on scale { enabled: window.motionEnabled; NumberAnimation { duration: githubStarButton.down ? Theme.durPress : Theme.durRelease; easing.type: Easing.OutCubic } }
                            Row {
                                id: starBtnRow
                                anchors.centerIn: parent
                                anchors.horizontalCenterOffset: Theme.capsuleOpticalShift(40, true, false)
                                spacing: 7
                                Item {
                                    width: 16; height: 16
                                    anchors.verticalCenter: parent.verticalCenter
                                    SymbolIcon {
                                        anchors.fill: parent
                                        visible: !githubStarButton.starring
                                        name: githubStarButton.starred ? "star.fill"
                                            : githubStarButton.webMode ? "open_in_new"
                                            : "star"
                                        color: githubStarButton.webMode ? Theme.inkMuted : Theme.warning
                                    }
                                    Loader {
                                        anchors.centerIn: parent; width: 16; height: 16
                                        active: githubStarButton.starring
                                        sourceComponent: Canvas {
                                            id: starSpinner
                                            anchors.fill: parent
                                            visible: githubStarButton.starring
                                            property color color: Theme.warning
                                            onColorChanged: requestPaint()
                                            onPaint: {
                                                var ctx = getContext("2d")
                                                ctx.clearRect(0, 0, width, height)
                                                ctx.strokeStyle = color
                                                ctx.lineWidth = 2; ctx.lineCap = "round"
                                                ctx.beginPath()
                                                ctx.arc(width / 2, height / 2, width / 2 - 2, -Math.PI / 2, Math.PI)
                                                ctx.stroke()
                                            }
                                            RotationAnimator on rotation {
                                                from: 0; to: 360; duration: Theme.durLoop; loops: Animation.Infinite
                                                running: starSpinner.visible && window.motionEnabled
                                            }
                                            Accessible.ignored: true
                                        }
                                    }
                                }
                                MotionText {
                                    id: starBtnCaption
                                    objectName: "githubStarCaption"
                                    anchors.verticalCenter: parent.verticalCenter
                                    text: githubStarButton.starring ? "正在 Star…"
                                        : githubStarButton.starred ? "已 Star"
                                        : githubStarButton.webMode ? "打开 GitHub"
                                        : "Star on GitHub"
                                    font: githubStarButton.font
                                    color: githubStarButton.starred ? Theme.success : Theme.ink
                                    Accessible.ignored: true
                                }
                            }
                        }
                        background: Surface {
                            anchors.fill: parent; anchors.margins: -10; margin: 10
                            cornerRadius: 20
                            inset: githubStarButton.down || githubStarButton.starred
                            focused: githubStarButton.activeFocus
                            hovered: githubStarButton.hovered
                            shadowScale: githubStarButton.starred ? 0.35 : 0.7
                        }
                    }
                    Item {
                        objectName: "headerConnectionStatusPill"
                        implicitHeight: 32
                        implicitWidth: 7 + headerStatusRow.implicitWidth + 14
                        Surface {
                            anchors.fill: parent
                            anchors.margins: -6
                            margin: 6
                            cornerRadius: 16
                            shadowScale: 0.4
                        }
                        Row {
                            id: headerStatusRow
                            x: 7
                            anchors.verticalCenter: parent.verticalCenter
                            spacing: 2
                            StatusDot {
                                anchors.verticalCenter: parent.verticalCenter
                                diameter: 7
                                color: window.statusActivatedOnline
                                    ? Theme.success
                                    : window.statusActivatedLinking
                                        ? Theme.warning
                                        : window.connectionError
                                            ? Theme.danger
                                            : Theme.inkFaint
                                idle: !window.statusActivatedOnline && !window.statusActivatedLinking && !window.connectionError
                                syncing: window.statusActivatedLinking
                            }
                            MotionText {
                                id: statusLabel
                                anchors.verticalCenter: parent.verticalCenter
                                text: stateText()
                                color: window.statusActivatedOnline
                                    ? Theme.success
                                    : window.statusActivatedLinking
                                        ? Theme.warning
                                        : window.connectionError
                                            ? Theme.danger
                                            : Theme.inkMuted
                                font.pixelSize: Theme.caption
                                font.weight: window.statusActivatedOnline ? Font.DemiBold : Font.Medium
                            }
                        }
                    }
                }
            }
            Item {
                visible: host.message.length > 0 && !(window.page === 0 && window.connectionError && host.activated)
                Layout.fillWidth: true; Layout.leftMargin: 40; Layout.rightMargin: 40; Layout.bottomMargin: 14
                implicitHeight: Math.max(52, messageRow.implicitHeight + 16)
                Surface {
                    anchors.fill: parent
                    anchors.margins: -8
                    margin: 8
                    cornerRadius: Theme.radiusMd
                    inset: true
                    shadowScale: 0.35
                }
                RowLayout {
                    id: messageRow
                    anchors.fill: parent
                    anchors.leftMargin: 20
                    anchors.rightMargin: 6
                    anchors.topMargin: 6
                    anchors.bottomMargin: 6
                    spacing: 12
                    SymbolIcon {
                        name: "info"
                        color: Theme.inkMuted
                        Layout.preferredWidth: 20
                        Layout.preferredHeight: 20
                    }
                    MotionText {
                        id: messageLabel
                        text: host.message
                        Layout.fillWidth: true
                        wrapMode: Text.WordWrap
                        color: Theme.inkMuted
                        font.pixelSize: Theme.label
                    }
                    SoftToolButton {
                        symbol: "close"
                        onClicked: host.clearMessage()
                        implicitWidth: Theme.touchTarget
                        implicitHeight: Theme.touchTarget
                        Accessible.name: "关闭提示"
                    }
                }
            }
            Item {
                visible: window.page === 0 && !window.updateNoticeDismissed && (host.hostUpdateAvailable || window.agentUpdatesAvailable() || window.androidUpdatesAvailable())
                Layout.fillWidth: true; Layout.leftMargin: 40; Layout.rightMargin: 40; Layout.bottomMargin: 14
                implicitHeight: Math.max(56, updateNoticeRow.implicitHeight + 16)
                Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.35 }
                RowLayout {
                    id: updateNoticeRow
                    anchors.fill: parent; anchors.leftMargin: 20; anchors.rightMargin: 6; anchors.topMargin: 8; anchors.bottomMargin: 8; spacing: 12
                    SymbolIcon { name: "info"; color: Theme.warning; Layout.preferredWidth: 22; Layout.preferredHeight: 22 }
                    Label { text: "发现可用更新：" + window.availableUpdatesText(); Layout.fillWidth: true; wrapMode: Text.WordWrap; color: Theme.warning; font.pixelSize: Theme.label }
                    ActionButton { text: "更新 Host"; visible: host.hostUpdateAvailable; enabled: !host.busy; onClicked: host.updateHost() }
                    ActionButton { text: "查看"; visible: !host.hostUpdateAvailable && (window.agentUpdatesAvailable() || window.androidUpdatesAvailable()); onClicked: { if (window.agentUpdatesAvailable()) window.goAgent(host.claudeUpdateAvailable && window.agentEnabled("claude") ? "claude" : host.agents.find(agent => agent.updateAvailable && window.agentEnabled(agent.kind))?.kind || ""); else window.selectPage(1) } }
                    SoftToolButton { symbol: "close"; onClicked: window.updateNoticeDismissed = true; implicitWidth: Theme.touchTarget; implicitHeight: Theme.touchTarget; Accessible.name: "关闭更新提示" }
                }
            }
            // HOST-DOWNLOAD-01: active downloads stay visible when navigating away from their entry point.
            DownloadBar {
                objectName: "agentDownloadProgress"
                visible: host.downloadReceived >= 0
                label: host.downloadLabel + " 下载"
                received: host.downloadReceived; total: host.downloadTotal
                Layout.fillWidth: true; Layout.leftMargin: 40; Layout.rightMargin: 40; Layout.bottomMargin: 14
            }
            DownloadBar {
                objectName: "hostUpdateDownloadProgress"
                visible: host.hostUpdateReceived >= 0
                label: "Host 更新"
                received: host.hostUpdateReceived; total: host.hostUpdateTotal
                Layout.fillWidth: true; Layout.leftMargin: 40; Layout.rightMargin: 40; Layout.bottomMargin: 14
            }
            ScrollView {
                id: scroll; objectName: "pageScroll"
                Layout.fillWidth: true; Layout.fillHeight: true
                clip: true
                ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
                contentWidth: availableWidth
                ColumnLayout {
                    id: pageContent
                    property real entryProgress: 1
                    opacity: entryProgress
                    transform: Translate { x: 24 * (1 - pageContent.entryProgress) }
                    NumberAnimation { id: pageArrival; target: pageContent; property: "entryProgress"; from: 0; to: 1; duration: Theme.durPage; easing.type: Easing.OutCubic }
                    width: window.page === 7
                        ? Math.min(1360, Math.max(480, scroll.availableWidth - 56))
                        : Math.min(Theme.contentWidth, scroll.availableWidth - 80)
                    x: Math.max(28, (scroll.availableWidth - width) / 2); spacing: 24
                    Item { Layout.preferredHeight: 22 }

                    ColumnLayout {
                        visible: window.page === 0
                        Layout.fillWidth: true; spacing: 20
                        // HOST-GUIDE-01: once set up, a temporary disconnect does not reopen the guide.
                        Card {
                            objectName: "overviewGuide"
                            visible: !window.setupComplete && window.setupStep >= 0
                            Layout.fillWidth: true
                            padding: 16
                            contentWidth: availableWidth
                            contentHeight: guideStepsRow.implicitHeight
                            RowLayout {
                                id: guideStepsRow
                                width: parent.width; spacing: 0
                                Repeater {
                                    model: ["激活", "连接", "添加手机", "启用 Agent", "安装 Agent"]
                                    delegate: Item {
                                        id: stepItem
                                        required property int index
                                        required property string modelData
                                        readonly property bool done: index < window.setupStep
                                        readonly property bool current: index === window.setupStep
                                        Layout.fillWidth: true; implicitHeight: 46
                                        Rectangle {
                                            visible: stepItem.index > 0
                                            x: -parent.width / 2 + 12; y: 8
                                            width: Math.max(0, parent.width - 24); height: 2
                                            color: stepItem.done ? Qt.alpha(Theme.success, 0.45) : Theme.hairline
                                        }
                                        ColumnLayout {
                                            anchors.fill: parent; spacing: 8
                                            Item {
                                                Layout.alignment: Qt.AlignHCenter
                                                Layout.preferredWidth: 18; Layout.preferredHeight: 18
                                                Surface {
                                                    anchors.fill: parent; anchors.margins: -6; margin: 6
                                                    cornerRadius: 9; inset: true; shadowScale: 0.35
                                                }
                                                Rectangle {
                                                    visible: stepItem.current
                                                    anchors.fill: parent; anchors.margins: -2
                                                    radius: 11; color: "transparent"
                                                    border.width: 2; border.color: Theme.accent
                                                }
                                                Rectangle {
                                                    visible: stepItem.done
                                                    anchors.centerIn: parent
                                                    width: 8; height: 8; radius: 4
                                                    color: Theme.success
                                                }
                                            }
                                            Label {
                                                Layout.fillWidth: true
                                                horizontalAlignment: Text.AlignHCenter
                                                text: stepItem.modelData
                                                color: stepItem.current ? Theme.accent : stepItem.done ? Theme.inkMuted : Theme.inkFaint
                                                font.pixelSize: Theme.caption
                                                font.weight: stepItem.current ? Font.DemiBold : Font.Normal
                                                elide: Text.ElideRight
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        // Activation leads until it is done.
                        RowLayout {
                            visible: !host.activated && !host.credentialsLoading
                            Layout.fillWidth: true; spacing: 20
                            Card {
                                Layout.fillWidth: true; Layout.preferredWidth: 510
                                ColumnLayout {
                                    anchors.fill: parent; spacing: 15
                                    Heading { text: "连接，从这里开始" }
                                    Hint { visible: host.verificationRequired && !host.registrationAvailable; text: "邮箱注册暂未开放"; Layout.fillWidth: true; Layout.bottomMargin: 9 }
                                    Label { visible: host.verificationRequired; text: "QQ 邮箱"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                                    Field {
                                        id: emailField; visible: host.verificationRequired; objectName: "registrationEmail"
                                        // HOST-ACT-13: status ticks must not overwrite a user's draft or selection.
                                        readonly property string activationContext: JSON.stringify([host.relayUrl, host.hostId, host.email])
                                        onActivationContextChanged: { text = host.email; if (codeField) codeField.clear() }
                                        Component.onCompleted: text = host.email
                                        placeholderText: "你的邮箱@qq.com"; Layout.fillWidth: true
                                        inputMethodHints: Qt.ImhEmailCharactersOnly; enabled: !host.busy; Accessible.name: "QQ 邮箱"
                                    }
                                    Label { visible: host.verificationRequired; text: "邮箱验证码"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                                    RowLayout {
                                        visible: host.verificationRequired; Layout.fillWidth: true; spacing: 10
                                        Field { id: codeField; objectName: "verificationCode"; placeholderText: "6 位验证码"; Layout.fillWidth: true; maximumLength: 6; validator: RegularExpressionValidator { regularExpression: /[0-9]{0,6}/ } Accessible.name: "验证码" }
                                        ActionButton { text: host.cooldown > 0 ? host.cooldown + " 秒后重发" : "获取验证码"; enabled: host.bridgeReady && host.registrationAvailable && !host.busy && host.cooldown === 0; onClicked: host.requestCode(emailField.text) }
                                    }
                                    ActionButton { objectName: "overviewActivate"; text: host.busy ? "正在处理…" : host.verificationRequired ? "注册并激活" : "直接激活"; primary: true; Layout.fillWidth: true; Layout.topMargin: 7; enabled: host.bridgeReady && host.registrationAvailable && !host.busy; onClicked: { if (host.verificationRequired) host.activate(emailField.text, codeField.text); else host.activateWithoutEmail() } }
                                    ActionButton { objectName: "activateAsNewComputer"; text: "作为新电脑激活"; visible: host.identityReplaceable; Layout.fillWidth: true; enabled: host.bridgeReady && !host.busy; onClicked: newComputerDialog.open() }
                                    Hint { visible: host.verificationRequired && !host.registrationAvailable; text: "邮箱注册暂未开放"; Layout.fillWidth: true }
                                }
                            }
                        }
                        Card {
                            objectName: "overviewLink"
                            Layout.fillWidth: true
                            ColumnLayout {
                                anchors.fill: parent; spacing: 18
                                RowLayout {
                                    Layout.fillWidth: true; spacing: 16
                                    NodeDisc { symbol: "computer"; lit: window.hostOnline }
                                    ColumnLayout {
                                        spacing: 4; Layout.preferredWidth: 180; Layout.maximumWidth: 220
                                        Heading { text: host.hostName || "这台电脑"; elide: Text.ElideRight; Layout.fillWidth: true }
                                        MotionText { objectName: "overviewLinkState"; text: window.stateText(); color: window.hostOnline ? Theme.success : host.state === "error" && !host.resumePending ? Theme.danger : Theme.inkMuted; font.pixelSize: Theme.label; Layout.fillWidth: true }
                                        // 按钮变灰时能读到这里在做什么：没有这句就只能看到“点了没反应”。
                                        RowLayout {
                                            objectName: "overviewActivity"
                                            visible: window.activityText.length > 0
                                            spacing: 6; Layout.fillWidth: true
                                            BusyIndicator { running: visible; Layout.preferredWidth: 14; Layout.preferredHeight: 14 }
                                            Label { text: window.activityText; color: Theme.inkMuted; font.pixelSize: Theme.caption; elide: Text.ElideRight; Layout.fillWidth: true }
                                        }
                                    }
                                    ColumnLayout {
                                        Layout.fillWidth: true; Layout.minimumWidth: 60; spacing: 2
                                        ConnectionLine { Layout.fillWidth: true }
                                        Hint { visible: window.publicPath.length > 0; text: window.publicPath; Layout.alignment: Qt.AlignHCenter }
                                    }
                                    ColumnLayout {
                                        spacing: 4; Layout.preferredWidth: 110
                                        RowLayout {
                                            spacing: 6; Layout.alignment: Qt.AlignRight
                                            MotionText { objectName: "home-metric-0"; roll: true; text: String(host.devices.length); font.pixelSize: Theme.title; font.weight: Font.DemiBold; color: Theme.ink; horizontalAlignment: Text.AlignRight }
                                            Label { text: "台手机"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                                        }
                                        Label { text: window.onlineDevices + " 台在线"; visible: window.hostOnline && host.devices.length > 0; color: window.onlineDevices > 0 ? Theme.success : Theme.inkMuted; font.pixelSize: Theme.label; Layout.alignment: Qt.AlignRight }
                                    }
                                    NodeDisc { symbol: "smartphone"; lit: window.hostOnline && window.onlineDevices > 0 }
                                }
                                RowLayout {
                                    visible: window.connectionError && host.activated; Layout.fillWidth: true
                                    Hint { text: host.message || "无法连接 Host"; color: Theme.danger; Layout.fillWidth: true }
                                    ActionButton { text: "诊断"; onClicked: window.selectPage(4) }
                                    ActionButton { objectName: "overviewRetry"; text: "重试"; primary: true; enabled: host.connectionBlockReason.length === 0; onClicked: host.startHost() }
                                }
                                Flow {
                                    objectName: "overviewDevices"
                                    visible: host.devices.length > 0; Layout.fillWidth: true; spacing: 8
                                    Repeater {
                                        model: deviceRows.keys
                                        delegate: AbstractButton {
                                            id: deviceChip
                                            required property string modelData
                                            readonly property var device: deviceRows.row(modelData) || ({deviceId: modelData})
                                            objectName: "overviewDevice-" + modelData
                                            readonly property string path: window.hostOnline ? (device.path || "offline") : "offline"
                                            readonly property string pathLabel: path === "lan" ? "局域网" : path === "p2p" ? "P2P" : path === "relay" ? "中继" : device.lastSeen ? "离线 · " + new Date(device.lastSeen).toLocaleString(Qt.locale(), "MM-dd hh:mm") : "离线"
                                            padding: 0
                                            implicitHeight: 32
                                            implicitWidth: 6 + chipRow.implicitWidth + 14
                                            hoverEnabled: true
                                            Accessible.name: (device.label || "手机") + "，" + pathLabel
                                            HoverHandler { cursorShape: Qt.PointingHandCursor }
                                            onClicked: window.selectPage(1)
                                            background: Rectangle {
                                                radius: 16
                                                color: deviceChip.hovered ? Theme.surfaceTop : Theme.surfaceLift
                                                border.width: deviceChip.activeFocus ? 1.5 : 0
                                                border.color: Theme.accent
                                            }
                                            contentItem: Item {
                                                RowLayout {
                                                    id: chipRow
                                                    x: 6
                                                    anchors.verticalCenter: parent.verticalCenter
                                                    spacing: 8
                                                    StatusLabel {
                                                        objectName: "overviewDeviceStatus"
                                                        text: deviceChip.device.label || "手机"; color: Theme.ink; font.pixelSize: Theme.caption
                                                        dotDiameter: 6; dotColor: deviceChip.path === "offline" ? Theme.inkFaint : Theme.success
                                                        idle: deviceChip.path === "offline"
                                                    }
                                                    Label { text: deviceChip.pathLabel; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                                                }
                                            }
                                        }
                                    }
                                }
                                RowLayout {
                                    // While the saved activation is still being read, keep Connect visible and say why it waits.
                                    visible: (host.activated || host.credentialsLoading) && !window.connectionError
                                    Layout.fillWidth: true; spacing: 12
                                    Item { Layout.fillWidth: true }
                                    ActionButton {
                                        objectName: "overviewConnection"
                                        text: host.desiredRunning || host.resumePending ? "暂停连接" : "开始连接"
                                        primary: window.nextStep === "connect" && !window.hostLinking
                                        enabled: !host.resumePending && (host.desiredRunning || host.connectionBlockReason.length === 0)
                                        loading: window.activityKinds.indexOf("connect") >= 0
                                        onClicked: { if (host.desiredRunning) host.stopHost(); else host.startHost() }
                                        // 点不了的时候给出原因，而不是只把按钮变灰。
                                        ToolTip.visible: !enabled && hoverHandler.hovered && host.connectionBlockReason.length > 0
                                        ToolTip.text: host.connectionBlockReason
                                        ToolTip.delay: 200
                                        HoverHandler { id: hoverHandler }
                                    }
                                    ActionButton { objectName: "overviewPair"; text: "添加手机"; symbol: "add"; primary: window.nextStep === "pair"; enabled: window.hostOnline && !host.busy; loading: window.activityKinds.indexOf("pair") >= 0; onClicked: host.pair() }
                                }
                            }
                        }
                        Card {
                            id: overviewResourceStrip
                            objectName: "overviewResourceStrip"
                            visible: host.bridgeReady
                            Layout.fillWidth: true
                            padding: 16
                            readonly property var snap: host.resourceSnapshot || ({})
                            readonly property var summary: snap.summary || null
                            readonly property var ownerSplit: (summary && summary.ownerSplit) ? summary.ownerSplit : ({ hostBytes: 0, agentBytes: 0, terminalBytes: 0 })
                            readonly property int orphanCount: Number(snap.orphanCount || 0)
                            RowLayout {
                                anchors.fill: parent; spacing: 14
                                SymbolIcon { name: "memory"; color: Theme.inkMuted; Layout.preferredWidth: Theme.iconSm; Layout.preferredHeight: Theme.iconSm }
                                Heading { text: "资源" }
                                Label {
                                    objectName: "overviewResourceMemory"
                                    visible: overviewResourceStrip.summary !== null
                                    text: overviewResourceStrip.summary ? window.formatResourceBytes(overviewResourceStrip.summary.trackedBytes) : ""
                                    font.pixelSize: Theme.body; font.weight: Font.DemiBold; font.features: ({ "tnum": 1 })
                                    color: Theme.ink
                                }
                                Label {
                                    objectName: "overviewResourceCpu"
                                    visible: overviewResourceStrip.summary !== null
                                    text: overviewResourceStrip.summary ? ("CPU " + window.formatResourceCpu(overviewResourceStrip.summary.totalCpuPercent)) : ""
                                    font.pixelSize: Theme.label; font.features: ({ "tnum": 1 })
                                    color: Theme.inkMuted
                                }
                                Rectangle {
                                    visible: overviewResourceStrip.summary !== null
                                    Layout.preferredWidth: 108; Layout.preferredHeight: 6; radius: 3
                                    color: Qt.alpha(Theme.hairline, 0.75); clip: true
                                    HoverHandler { id: ownerBarHover }
                                    ToolTip {
                                        visible: ownerBarHover.hovered && overviewResourceStrip.summary !== null
                                        delay: 200
                                        text: "Host " + window.formatResourceBytes(overviewResourceStrip.ownerSplit.hostBytes)
                                            + " · Agent " + window.formatResourceBytes(overviewResourceStrip.ownerSplit.agentBytes)
                                            + " · 终端 " + window.formatResourceBytes(overviewResourceStrip.ownerSplit.terminalBytes)
                                    }
                                    Row {
                                        anchors.fill: parent; spacing: 1
                                        readonly property real totalSplit: Math.max(1, (overviewResourceStrip.ownerSplit.hostBytes || 0) + (overviewResourceStrip.ownerSplit.agentBytes || 0) + (overviewResourceStrip.ownerSplit.terminalBytes || 0))
                                        Rectangle {
                                            height: parent.height; radius: 3; color: Theme.accent
                                            width: (overviewResourceStrip.ownerSplit.hostBytes || 0) > 0 ? Math.max(4, parent.width * ((overviewResourceStrip.ownerSplit.hostBytes || 0) / parent.totalSplit)) : 0
                                        }
                                        Rectangle {
                                            height: parent.height; radius: 3; color: Theme.success
                                            width: (overviewResourceStrip.ownerSplit.agentBytes || 0) > 0 ? Math.max(4, parent.width * ((overviewResourceStrip.ownerSplit.agentBytes || 0) / parent.totalSplit)) : 0
                                        }
                                        Rectangle {
                                            height: parent.height; radius: 3; color: Theme.warning
                                            width: (overviewResourceStrip.ownerSplit.terminalBytes || 0) > 0 ? Math.max(4, parent.width * ((overviewResourceStrip.ownerSplit.terminalBytes || 0) / parent.totalSplit)) : 0
                                        }
                                    }
                                }
                                Label {
                                    visible: overviewResourceStrip.summary === null
                                    text: host.resourcesLoading ? "正在读取资源占用…" : "查看进程、内存与 CPU 占用"
                                    font.pixelSize: Theme.label; color: Theme.inkMuted
                                }
                                Rectangle {
                                    visible: overviewResourceStrip.orphanCount > 0
                                    implicitHeight: 24; implicitWidth: Theme.capsuleWidth(24, orphanPillLabel.implicitWidth, false, false, 0, 0); radius: 12
                                    color: Theme.surfaceLift
                                    Label {
                                        id: orphanPillLabel; anchors.centerIn: parent
                                        text: overviewResourceStrip.orphanCount + " 个孤儿"
                                        font.pixelSize: Theme.caption; font.weight: Font.DemiBold; color: Theme.warning
                                    }
                                }
                                Item { Layout.fillWidth: true }
                                ActionButton {
                                    id: overviewResourceDetailsButton
                                    objectName: "overviewResourceDetailsButton"
                                    text: "进程明细"
                                    onClicked: window.selectPage(5)
                                }
                            }
                        }
                        Card {
                            objectName: "overviewAgents"
                            Layout.fillWidth: true
                            ColumnLayout {
                                anchors.fill: parent; spacing: 6
                                RowLayout {
                                    Layout.fillWidth: true; Layout.bottomMargin: 6
                                    Heading { text: "Agent" }
                                    Hint { text: window.enabledAgentCount + " / " + window.agentRows.length + " 已启用"; Layout.fillWidth: true }
                                    ActionButton { text: "管理"; onClicked: window.goAgent("") }
                                }
                                RowLayout {
                                    visible: window.overviewAgents.length === 0; Layout.fillWidth: true
                                    Hint { text: window.agentRows.length ? "还没有启用的 Agent" : "正在读取 Agent"; Layout.fillWidth: true }
                                    ActionButton { objectName: "overviewEnableAgents"; text: "启用 Agent"; visible: window.agentRows.length > 0; primary: window.nextStep === "enable"; onClicked: window.goAgent("") }
                                }
                                Repeater {
                                    model: overviewRows.keys
                                    delegate: ColumnLayout {
                                        id: agentRowWrapper
                                        required property string modelData
                                        readonly property var resGroup: window.overviewAgentResource(modelData)
                                        readonly property var resServices: resGroup && resGroup.services ? resGroup.services : []
                                        readonly property var resSessions: resGroup && resGroup.sessions ? resGroup.sessions : []
                                        readonly property var resProcesses: resGroup && resGroup.processes ? resGroup.processes : []
                                        readonly property bool hasLocalMetrics: Boolean(resGroup && ((resGroup.memoryBytes || 0) > 0 || (resGroup.cpuPercent || 0) > 0))
                                        readonly property bool canExpandResource: resServices.length > 0 || resSessions.length > 0 || resProcesses.length > 0
                                        readonly property bool hasResourceChip: hasLocalMetrics || canExpandResource
                                        readonly property bool resExpanded: canExpandResource && window.isOverviewAgentExpanded(modelData)
                                        Layout.fillWidth: true; spacing: 0

                                        Item {
                                            id: agentRow
                                            objectName: "overviewAgentRow-" + agentRowWrapper.modelData
                                            readonly property var agent: overviewRows.row(agentRowWrapper.modelData) || ({kind: agentRowWrapper.modelData, name: ""})
                                            readonly property var backend: window.backendFor(agent.kind)
                                            readonly property int sessions: window.hostOnline && backend ? backend.runtimeCount : 0
                                            readonly property bool reachable: window.agentReachable(agent)
                                            readonly property string cliHint: window.agentCliHint(agent)
                                            // CODEX-DESKTOP-MAC-RECOVERY-01: local opening remains available even without phone attachment.
                                            readonly property bool desktopNotice: (agent.kind === "codexDesktop" && window.codexDesktopNeedsAttention)
                                                || (agent.kind === "agyDesktop" && window.agyDesktopNeedsAttention)
                                            readonly property bool pathAction: !!cliHint || !!host.agentEntryOverrides[agent.kind]
                                            readonly property bool installable: agent.data !== undefined
                                            Layout.fillWidth: true; Layout.preferredHeight: Theme.controlHeight + 8
                                            implicitWidth: overviewRowContent.implicitWidth
                                            implicitHeight: Math.max(Theme.controlHeight + 8, overviewRowContent.implicitHeight)
                                            Accessible.role: Accessible.ListItem
                                            Accessible.name: agent.name + "，" + window.agentPhoneState(agent, sessions)
                                            Accessible.onPressAction: window.goAgent(agentRow.agent.kind)
                                            activeFocusOnTab: true
                                            HoverHandler { id: overviewRowHover }
                                            TapHandler {
                                                onTapped: point => {
                                                    const x = point.position.x
                                                    const resX = overviewRowContent.x + overviewAgentResourceChip.x
                                                    const statusX = overviewRowContent.x + overviewAgentStatus.x
                                                    const actionX = overviewRowContent.x + overviewAgentAction.x
                                                    const inRes = overviewAgentResourceChip.visible && x >= resX && x <= resX + overviewAgentResourceChip.width
                                                    const inStatus = x >= statusX && x <= statusX + overviewAgentStatus.width
                                                    const inAction = overviewAgentAction.visible && x >= actionX
                                                    if (!inRes && !inStatus && !inAction) window.goAgent(agentRow.agent.kind)
                                                }
                                            }
                                            Keys.onReturnPressed: window.goAgent(agentRow.agent.kind)
                                            Keys.onSpacePressed: window.goAgent(agentRow.agent.kind)
                                            // Keep the hover pill out of the RowLayout; a direct child with anchors.fill
                                            // turns into a layout column on hover and squeezes the row content sideways.
                                            Rectangle {
                                                anchors.fill: parent
                                                anchors.leftMargin: -8; anchors.rightMargin: -8
                                                radius: Theme.radiusSm
                                                color: Theme.surfaceLift
                                                visible: overviewRowHover.hovered || agentRow.activeFocus
                                            }
                                            RowLayout {
                                                id: overviewRowContent
                                                anchors.fill: parent; spacing: 14
                                                Item {
                                                    Layout.preferredWidth: Theme.iconMd; Layout.preferredHeight: Theme.iconMd
                                                    Item {
                                                        anchors.fill: parent
                                                        opacity: agentRow.agent.installed === false ? 0.4 : 1
                                                        AgentMark {
                                                            id: overviewMark
                                                            objectName: "overviewAgentMark-" + agentRow.agent.kind
                                                            anchors.fill: parent; kind: agentRow.agent.kind; visible: hasMark
                                                        }
                                                        SymbolIcon { anchors.fill: parent; visible: !overviewMark.hasMark; name: "chat_bubble"; color: Theme.inkMuted }
                                                    }
                                                    VariantBadge {
                                                        x: parent.width - 9; y: parent.height - 9
                                                        width: 13; height: 13; iconSize: 8
                                                        kind: agentRow.agent.kind
                                                        active: agentRow.agent.installed !== false
                                                    }
                                                }
                                                Label { text: agentRow.agent.name; color: agentRow.agent.installed === false ? Theme.inkFaint : Theme.ink; font.pixelSize: Theme.body; elide: Text.ElideRight; Layout.fillWidth: true }
                                                AbstractButton {
                                                    id: overviewAgentResourceChip
                                                    objectName: "overviewAgentResource-" + agentRow.agent.kind
                                                    visible: agentRowWrapper.hasResourceChip
                                                    padding: 0
                                                    implicitHeight: 28
                                                    implicitWidth: Theme.capsuleWidth(28, resChipRow.implicitWidth, false, agentRowWrapper.canExpandResource, 0, 14)
                                                    hoverEnabled: true
                                                    Accessible.name: agentRow.agent.name + " 资源占用"
                                                    onClicked: {
                                                        if (agentRowWrapper.canExpandResource) window.toggleOverviewAgentExpand(agentRow.agent.kind)
                                                        else window.selectPage(5)
                                                    }
                                                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                                                    background: Rectangle {
                                                        radius: 14
                                                        color: overviewAgentResourceChip.hovered || agentRowWrapper.resExpanded ? Theme.surfaceTop : Theme.surfaceLift
                                                        border.width: overviewAgentResourceChip.activeFocus ? 1 : 0
                                                        border.color: Theme.accent
                                                    }
                                                    contentItem: Item {
                                                        RowLayout {
                                                            id: resChipRow
                                                            anchors.centerIn: parent
                                                            anchors.horizontalCenterOffset: Theme.capsuleOpticalShift(28, false, agentRowWrapper.canExpandResource)
                                                            spacing: 4
                                                            Label {
                                                                text: agentRowWrapper.hasLocalMetrics
                                                                    ? (window.formatResourceBytes(agentRowWrapper.resGroup.memoryBytes)
                                                                        + ((agentRowWrapper.resGroup.cpuPercent || 0) >= 1.0 ? (" · " + window.formatResourceCpu(agentRowWrapper.resGroup.cpuPercent)) : ""))
                                                                    : (agentRowWrapper.resSessions.length > 0 ? (agentRowWrapper.resSessions.length + " 会话") : "已运行")
                                                                font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 })
                                                                color: Theme.inkMuted
                                                            }
                                                            SymbolIcon {
                                                                visible: agentRowWrapper.canExpandResource
                                                                name: "keyboard_arrow_down"
                                                                color: Theme.inkMuted
                                                                Layout.preferredWidth: 14; Layout.preferredHeight: 14
                                                                rotation: agentRowWrapper.resExpanded ? 180 : 0
                                                                Behavior on rotation { enabled: window.motionEnabled; NumberAnimation { duration: Theme.durPanel; easing.type: Easing.OutCubic } }
                                                            }
                                                        }
                                                    }
                                                }
                                                Item {
                                                    id: overviewAgentStatus
                                                    Layout.preferredWidth: Math.max(72, agentStatusRow.implicitWidth); Layout.preferredHeight: Theme.touchTarget
                                                    RowLayout {
                                                        id: agentStatusRow
                                                        anchors.right: parent.right; anchors.verticalCenter: parent.verticalCenter; spacing: 4
                                                        SymbolIcon { visible: agentRow.sessions > 0; name: "chat_bubble"; color: Theme.success; Layout.preferredWidth: Theme.iconXs; Layout.preferredHeight: Theme.iconXs }
                                                        MotionText { objectName: "overviewAgentSessions-" + agentRow.agent.kind; visible: agentRow.sessions > 0; roll: true; text: String(agentRow.sessions); color: Theme.success; font.pixelSize: Theme.label; font.weight: Font.DemiBold; Layout.rightMargin: 6 }
                                                        Label {
                                                            objectName: agentRow.agent.kind === "codexDesktop" ? "overviewCodexDesktopNotice" : agentRow.agent.kind === "agyDesktop" ? "overviewAgyDesktopNotice" : ""
                                                            visible: agentRow.desktopNotice
                                                            text: visible ? (agentRow.agent.kind === "agyDesktop" ? window.agyDesktopLabel() : window.codexDesktopLabel()) : ""
                                                            color: agentRow.agent.kind === "agyDesktop" ? window.agyDesktopColor() : window.codexDesktopColor(); font.pixelSize: Theme.label
                                                        }
                                                        Label { visible: !agentRow.desktopNotice; text: window.agentPhoneState(agentRow.agent, 0); color: window.agentPhoneStateColor(agentRow.agent); font.pixelSize: Theme.label }
                                                        Item {
                                                            id: agentState
                                                            objectName: "overviewAgentState-" + agentRow.agent.kind
                                                            readonly property bool hintVisible: agentHint.visible
                                                            readonly property bool preparing: window.preparing(agentRow.agent.kind)
                                                            readonly property bool canEdit: agentRow.pathAction && !host.busy && !window.agentCliDetecting(agentRow.agent.kind)
                                                            readonly property bool canAct: canEdit || agentRow.desktopNotice
                                                            readonly property string detail: agentRow.desktopNotice ? (agentRow.agent.kind === "agyDesktop" ? window.agyDesktopReason() : window.codexDesktopReason())
                                                                : agentRow.cliHint || window.agentPhoneState(agentRow.agent, agentRow.sessions)
                                                                    + (agentRow.pathAction && canEdit ? "。点击圆点管理 CLI 路径。" : "")
                                                            function activate() {
                                                                if (agentRow.desktopNotice) window.goAgent(agentRow.agent.kind)
                                                                else if (canEdit) window.showAgentEntry(agentRow.agent)
                                                            }
                                                            Layout.preferredWidth: Theme.touchTarget; Layout.preferredHeight: Theme.touchTarget
                                                            activeFocusOnTab: canAct
                                                            Accessible.role: canAct ? Accessible.Button : Accessible.StaticText
                                                            Accessible.name: agentRow.agent.name + "，" + detail
                                                            Accessible.description: agentRow.desktopNotice ? "查看 Agent 接入情况" : canEdit && !agentRow.cliHint ? "管理手动指定的 CLI 路径" : ""
                                                            Accessible.onPressAction: agentState.activate()
                                                            ToolTip {
                                                                id: agentHint
                                                                objectName: "overviewAgentHint-" + agentRow.agent.kind
                                                                visible: dotHover.hovered || (agentState.canAct && agentState.activeFocus)
                                                                delay: 300; width: Math.min(implicitWidth, 320); text: agentState.detail
                                                            }
                                                            HoverHandler { id: dotHover; cursorShape: agentState.canAct ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                                            TapHandler { enabled: agentState.canAct; onTapped: agentState.activate() }
                                                            Keys.onReturnPressed: agentState.activate()
                                                            Keys.onSpacePressed: agentState.activate()
                                                            Rectangle { anchors.fill: parent; radius: Theme.radiusSm; color: "transparent"; border.color: Theme.accent; visible: agentState.activeFocus && agentState.canAct }
                                                            StatusDot {
                                                                anchors.right: parent.right; anchors.verticalCenter: parent.verticalCenter
                                                                color: agentRow.desktopNotice ? (agentRow.agent.kind === "agyDesktop" ? window.agyDesktopColor() : window.codexDesktopColor()) : agentRow.cliHint || agentRow.agent.broken ? Theme.warning : agentRow.reachable ? Theme.success : window.hostLinking || agentState.preparing ? Theme.warning : Theme.inkFaint
                                                                idle: !agentRow.desktopNotice && !agentRow.agent.broken && !agentRow.reachable && (agentRow.agent.installed === false || agentRow.agent.installed === true && !window.hostLinking && !agentState.preparing)
                                                                syncing: !agentRow.desktopNotice && !agentRow.cliHint && !agentRow.agent.broken && (window.hostLinking || agentState.preparing || window.agentCliDetecting(agentRow.agent.kind))
                                                            }
                                                        }
                                                    }
                                                }
                                                Item { visible: agentRow.agent.passive === true && !overviewAgentAction.visible; Layout.preferredWidth: 112 }
                                                ActionButton {
                                                    id: overviewAgentAction
                                                    objectName: "overviewAgent-" + agentRow.agent.kind
                                                    visible: agentRow.agent.passive !== true || window.startActionVisible(agentRow.agent.kind)
                                                        || window.openCodeTerminalAvailable(agentRow.agent.kind)
                                                    Layout.preferredWidth: 112
                                                    text: window.overviewAgentActionText(agentRow.agent, agentRow.installable)
                                                    primary: window.overviewAgentActionPrimary(agentRow.agent, agentRow.installable)
                                                    enabled: window.overviewAgentActionEnabled(agentRow.agent, agentRow.installable)
                                                    loading: host.agentInstalling && host.agentInstallKind === agentRow.agent.kind
                                                        || agentRow.agent.kind === "dshDesktop" && host.dshDesktopOpen !== "idle"
                                                        || window.startingAgent(agentRow.agent.kind)
                                                    Accessible.name: text + " " + agentRow.agent.name
                                                    onClicked: {
                                                        if (agentRow.installable && (agentRow.agent.installed === false || agentRow.agent.broken)) window.showAgentInstaller(agentRow.agent.data)
                                                        else window.openOverviewAgent(agentRow.agent.kind)
                                                    }
                                                }
                                            }
                                        }

                                        // Inline per-Agent resource drawer (sessions / shared services / processes)
                                        Item {
                                            objectName: "overviewAgentResourceDrawer-" + agentRowWrapper.modelData
                                            visible: agentRowWrapper.resExpanded
                                            Layout.fillWidth: true
                                            Layout.leftMargin: 36; Layout.rightMargin: 2; Layout.topMargin: 2; Layout.bottomMargin: 8
                                            implicitHeight: drawerCol.implicitHeight + 16
                                            Surface {
                                                anchors.fill: parent; anchors.margins: -6; margin: 6
                                                cornerRadius: Theme.radiusSm; inset: true; shadowScale: 0.35
                                            }
                                            ColumnLayout {
                                                id: drawerCol
                                                x: 12; y: 8; width: parent.width - 24; spacing: 6
                                                Repeater {
                                                    model: agentRowWrapper.resServices
                                                    delegate: RowLayout {
                                                        required property var modelData
                                                        Layout.fillWidth: true; spacing: 8
                                                        StatusDot { color: modelData.status === "running" || modelData.status === "attached" ? Theme.accent : Theme.inkFaint; idle: false }
                                                        Label {
                                                            text: String(modelData.label || "后台服务")
                                                                + (modelData.status === "attached" ? " · 桌面托管" : (modelData.status === "starting" ? " · 启动中" : ""))
                                                                + (modelData.pid ? (" · PID " + modelData.pid) : "")
                                                            font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.ink
                                                            elide: Text.ElideRight; Layout.fillWidth: true
                                                        }
                                                        Label {
                                                            visible: Boolean(modelData.pid)
                                                            text: window.formatResourceBytes(modelData.memoryBytes) + " · " + window.formatResourceCpu(modelData.cpuPercent)
                                                            font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.inkMuted
                                                        }
                                                        ActionButton {
                                                            text: "重启"; implicitHeight: 30; font.pixelSize: Theme.caption
                                                            visible: Boolean(modelData.canRestart)
                                                            enabled: !host.resourceActionBusy
                                                            onClicked: window.askOverviewResourceConfirm(
                                                                "重启 " + String(modelData.label) + "？",
                                                                "重启期间相关会话连接会短暂中断并自动重连。",
                                                                { kind: "restart_service", serviceId: modelData.id },
                                                                false
                                                            )
                                                        }
                                                        ActionButton {
                                                            text: "结束"; danger: true; implicitHeight: 30; font.pixelSize: Theme.caption
                                                            visible: Boolean(modelData.canTerminate)
                                                            enabled: !host.resourceActionBusy
                                                            onClicked: window.askOverviewResourceConfirm(
                                                                "结束 " + String(modelData.label) + "？",
                                                                "该本机后台服务将被停止，后续会话请求可按需重新拉起。",
                                                                { kind: "terminate_service", serviceId: modelData.id },
                                                                true
                                                            )
                                                        }
                                                    }
                                                }
                                                Repeater {
                                                    model: agentRowWrapper.resSessions
                                                    delegate: RowLayout {
                                                        required property var modelData
                                                        readonly property string wsName: window.shortWorkspaceName(modelData.cwd)
                                                        Layout.fillWidth: true; spacing: 8
                                                        StatusDot { color: modelData.status === "running" ? Theme.success : Theme.inkFaint; idle: modelData.status !== "running" }
                                                        Label {
                                                            text: String(modelData.title || modelData.agentKind) + (wsName.length > 0 ? (" · " + wsName) : "")
                                                            font.pixelSize: Theme.caption; color: Theme.ink
                                                            elide: Text.ElideRight; Layout.fillWidth: true
                                                        }
                                                        Label {
                                                            text: modelData.pid
                                                                ? window.formatResourceBytes(modelData.memoryBytes)
                                                                : (modelData.serviceId
                                                                    ? "共享服务"
                                                                    : (modelData.status === "starting" ? "启动中" : (modelData.locality === "local" ? "本机" : "远程")))
                                                            font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.inkMuted
                                                        }
                                                        ActionButton {
                                                            text: "结束"; danger: true; implicitHeight: 30; font.pixelSize: Theme.caption
                                                            visible: Boolean(modelData.canTerminate)
                                                            enabled: !host.resourceActionBusy
                                                            onClicked: window.askOverviewResourceConfirm(
                                                                "结束会话 " + String(modelData.title || modelData.agentKind) + "？",
                                                                "会话进程将被终止，已保存的历史对话仍会保留。",
                                                                { kind: "terminate_session", sessionItemId: modelData.id, runtimeId: modelData.runtimeId || null, pid: modelData.pid || null },
                                                                true
                                                            )
                                                        }
                                                    }
                                                }
                                                Repeater {
                                                    model: agentRowWrapper.resProcesses
                                                    delegate: RowLayout {
                                                        required property var modelData
                                                        Layout.fillWidth: true; spacing: 8
                                                        StatusDot { color: modelData.isOrphan ? Theme.warning : Theme.success; idle: false }
                                                        Label {
                                                            text: String(modelData.label || "process") + " (PID " + modelData.pid + ")"
                                                            font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.ink
                                                            elide: Text.ElideRight; Layout.fillWidth: true
                                                        }
                                                        Label {
                                                            text: window.formatResourceBytes(modelData.memoryBytes)
                                                            font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.inkMuted
                                                        }
                                                        ActionButton {
                                                            text: "结束"; danger: true; implicitHeight: 30; font.pixelSize: Theme.caption
                                                            visible: Boolean(modelData.canTerminate)
                                                            enabled: !host.resourceActionBusy
                                                            onClicked: window.askOverviewResourceConfirm(
                                                                "结束进程 " + String(modelData.label) + " (PID " + modelData.pid + ")？",
                                                                "将终止该进程及其派生子进程。",
                                                                { kind: "terminate_process", targetId: modelData.id, pid: modelData.pid },
                                                                true
                                                            )
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                                // 终端接入的配套包不在启动关键路径上：手机已经能连，这里只显示它还差多少。
                                DownloadBar {
                                    visible: window.agentEnabled("codex") && window.codexTerminalPreparing && window.codexTerminalState.receivedBytes !== undefined
                                    label: "Codex 终端接入"
                                    received: window.codexTerminalState.receivedBytes || 0
                                    total: window.codexTerminalState.totalBytes || 0
                                    Layout.fillWidth: true; Layout.leftMargin: 36; Layout.topMargin: 6
                                }
                                Hint { visible: window.agentEnabled("codex") && window.codexTerminalState.state === "error"; text: "Codex 终端接入未就绪，Codex 会话暂时不可用"; Layout.fillWidth: true; Layout.topMargin: 6 }
                                // HOST-PREP-04: a failed automatic registration only affects Claude Code started in a terminal.
                                Hint { visible: window.agentEnabled("claude") && window.preparationOf("claude").state === "error"; text: "Claude Code 插件未登记，终端里运行的 Claude Code 暂时不会连接 Orbis"; Layout.fillWidth: true; Layout.topMargin: 6 }
                            }
                        }
                    }

                    ColumnLayout {
                        id: devicesPage
                        visible: window.page === 1; Layout.fillWidth: true; spacing: 16
                        readonly property bool hasAndroidDownload: host.appDownloadQr.length > 0
                        readonly property bool hasIosDownload: host.iosAppDownloadQr.length > 0
                        readonly property bool mobileDownloadAvailable: hasAndroidDownload || hasIosDownload
                        RowLayout {
                            Layout.fillWidth: true; spacing: 12
                            Heading { text: "已配对设备" }
                            Item { Layout.fillWidth: true }
                            // HOST-MOBILE-DOWNLOAD-02: single "下载移动端" button opens a dropdown menu for Android and iOS QR dialogs.
                            Button {
                                id: downloadMobileButton
                                objectName: "downloadMobileClient"
                                visible: devicesPage.mobileDownloadAvailable
                                implicitHeight: Theme.controlHeight
                                implicitWidth: Math.max(100, contentItem.implicitWidth + 32)
                                font.pixelSize: Theme.body
                                font.weight: Font.DemiBold
                                hoverEnabled: true
                                Accessible.role: Accessible.Button
                                Accessible.name: "下载移动端"
                                Accessible.checked: mobileDownloadMenu.visible
                                onClicked: mobileDownloadMenu.visible ? mobileDownloadMenu.close() : mobileDownloadMenu.open()
                                contentItem: Item {
                                    implicitWidth: mobileBtnRow.implicitWidth
                                    implicitHeight: Math.max(24, mobileBtnLabel.implicitHeight)
                                    scale: downloadMobileButton.down ? 0.94 : 1
                                    opacity: downloadMobileButton.down ? 0.82 : 1
                                    Behavior on scale { enabled: window.motionEnabled; NumberAnimation { duration: downloadMobileButton.down ? Theme.durPress : Theme.durRelease; easing.type: Easing.OutCubic } }
                                    Row {
                                        id: mobileBtnRow
                                        anchors.centerIn: parent
                                        spacing: 8
                                        SymbolIcon {
                                            width: 18; height: 18
                                            anchors.verticalCenter: parent.verticalCenter
                                            name: "download"
                                            color: mobileDownloadMenu.visible ? Theme.accent : Theme.ink
                                        }
                                        MotionText {
                                            id: mobileBtnLabel
                                            objectName: "downloadMobileCaption"
                                            anchors.verticalCenter: parent.verticalCenter
                                            text: "下载移动端"
                                            font: downloadMobileButton.font
                                            color: mobileDownloadMenu.visible ? Theme.accent : Theme.ink
                                            Accessible.ignored: true
                                        }
                                        Rectangle {
                                            objectName: "downloadMobileUpdateDot"
                                            visible: window.androidUpdatesAvailable()
                                            width: 8; height: 8; radius: 4
                                            anchors.verticalCenter: parent.verticalCenter
                                            color: Theme.warning
                                        }
                                        SymbolIcon {
                                            id: mobileBtnChevron
                                            objectName: "downloadMobileChevron"
                                            width: 18; height: 18
                                            anchors.verticalCenter: parent.verticalCenter
                                            name: "keyboard_arrow_down"
                                            color: mobileDownloadMenu.visible ? Theme.accent : Theme.inkMuted
                                            rotation: mobileDownloadMenu.visible ? 180 : 0
                                            Behavior on rotation { enabled: window.motionEnabled; NumberAnimation { duration: Theme.durPanel; easing.type: Easing.OutCubic } }
                                        }
                                    }
                                }
                                background: Surface {
                                    anchors.fill: parent; anchors.margins: -12; margin: 12
                                    inset: mobileDownloadMenu.visible || downloadMobileButton.down
                                    focused: downloadMobileButton.activeFocus
                                    hovered: downloadMobileButton.hovered
                                }
                                Popup {
                                    id: mobileDownloadMenu
                                    objectName: "mobileDownloadMenu"
                                    readonly property int orbisSurfaceLevel: 0
                                    parent: downloadMobileButton
                                    focus: true
                                    width: Math.max(downloadMobileButton.width, 224)
                                    x: downloadMobileButton.width - width
                                    y: downloadMobileButton.height + 8
                                    padding: 8
                                    transformOrigin: Item.TopRight
                                    closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutsideParent
                                    onOpened: forceActiveFocus()
                                    enter: Transition {
                                        ParallelAnimation {
                                            NumberAnimation { property: "opacity"; from: 0; to: 1; duration: window.motionEnabled ? Theme.durPanel : 0; easing.type: Easing.OutCubic }
                                            NumberAnimation { property: "scale"; from: 0.96; to: 1; duration: window.motionEnabled ? Theme.durPanel : 0; easing.type: Easing.OutCubic }
                                        }
                                    }
                                    exit: Transition {
                                        ParallelAnimation {
                                            NumberAnimation { property: "opacity"; from: 1; to: 0; duration: window.motionEnabled ? Theme.durExit : 0; easing.type: Easing.InCubic }
                                            NumberAnimation { property: "scale"; from: 1; to: 0.96; duration: window.motionEnabled ? Theme.durExit : 0; easing.type: Easing.InCubic }
                                        }
                                    }
                                    background: Surface {
                                        objectName: "mobileDownloadMenuSurface"
                                        anchors.fill: parent; anchors.margins: -16; margin: 16
                                        cornerRadius: Theme.radiusLg; surface: Theme.surfaceBase; shadowScale: 1
                                    }
                                    contentItem: ColumnLayout {
                                        spacing: 4
                                        ItemDelegate {
                                            id: androidMenuItem
                                            objectName: "downloadAndroidClient"
                                            visible: devicesPage.hasAndroidDownload
                                            Layout.fillWidth: true
                                            implicitHeight: Theme.controlHeight
                                            leftPadding: 12; rightPadding: 12
                                            topPadding: 0; bottomPadding: 0
                                            hoverEnabled: true
                                            Accessible.name: window.androidUpdatesAvailable() ? "Android，有可用更新" : "Android"
                                            onClicked: {
                                                mobileDownloadMenu.close()
                                                appDownloadDialog.platform = "android"
                                                appDownloadDialog.open()
                                            }
                                            contentItem: Item {
                                                implicitWidth: androidItemRow.implicitWidth
                                                implicitHeight: Theme.controlHeight
                                                scale: androidMenuItem.down ? 0.94 : 1
                                                opacity: androidMenuItem.down ? 0.82 : 1
                                                Behavior on scale { enabled: window.motionEnabled; NumberAnimation { duration: androidMenuItem.down ? Theme.durPress : Theme.durRelease; easing.type: Easing.OutCubic } }
                                                RowLayout {
                                                    id: androidItemRow
                                                    anchors.fill: parent
                                                    spacing: 8
                                                    SymbolIcon {
                                                        Layout.preferredWidth: Theme.iconSm; Layout.preferredHeight: Theme.iconSm
                                                        name: "qr_code_scanner"
                                                        color: Theme.inkMuted
                                                    }
                                                    Label {
                                                        objectName: "downloadAndroidLabel"
                                                        text: "Android"
                                                        color: Theme.ink
                                                        font.pixelSize: Theme.body; font.weight: Font.Normal
                                                        Layout.fillWidth: true
                                                    }
                                                    StatusLabel {
                                                        objectName: "androidDownloadUpdateBadge"
                                                        visible: window.androidUpdatesAvailable()
                                                        text: "更新"; color: Theme.warning; dotColor: Theme.warning
                                                    }
                                                }
                                            }
                                            background: Surface {
                                                objectName: "downloadAndroidSurface"
                                                anchors.fill: parent; anchors.margins: -4; margin: 4
                                                cornerRadius: Theme.radiusMd
                                                shadowScale: 0.4
                                                inset: androidMenuItem.down
                                                flat: !androidMenuItem.down
                                                focused: androidMenuItem.activeFocus
                                                surface: androidMenuItem.down ? Theme.surfaceBase : androidMenuItem.hovered ? Theme.surfaceLift : Theme.surfaceBase
                                            }
                                        }
                                        ItemDelegate {
                                            id: iosMenuItem
                                            objectName: "downloadIosClient"
                                            visible: devicesPage.hasIosDownload
                                            Layout.fillWidth: true
                                            implicitHeight: Theme.controlHeight
                                            leftPadding: 12; rightPadding: 12
                                            topPadding: 0; bottomPadding: 0
                                            hoverEnabled: true
                                            Accessible.name: "iOS TestFlight"
                                            onClicked: {
                                                mobileDownloadMenu.close()
                                                appDownloadDialog.platform = "ios"
                                                appDownloadDialog.open()
                                            }
                                            contentItem: Item {
                                                implicitWidth: iosItemRow.implicitWidth
                                                implicitHeight: Theme.controlHeight
                                                scale: iosMenuItem.down ? 0.94 : 1
                                                opacity: iosMenuItem.down ? 0.82 : 1
                                                Behavior on scale { enabled: window.motionEnabled; NumberAnimation { duration: iosMenuItem.down ? Theme.durPress : Theme.durRelease; easing.type: Easing.OutCubic } }
                                                RowLayout {
                                                    id: iosItemRow
                                                    anchors.fill: parent
                                                    spacing: 8
                                                    SymbolIcon {
                                                        Layout.preferredWidth: Theme.iconSm; Layout.preferredHeight: Theme.iconSm
                                                        name: "qr_code_scanner"
                                                        color: Theme.inkMuted
                                                    }
                                                    Label {
                                                        objectName: "downloadIosLabel"
                                                        text: "iOS"
                                                        color: Theme.ink
                                                        font.pixelSize: Theme.body; font.weight: Font.Normal
                                                        Layout.fillWidth: true
                                                    }
                                                    Label {
                                                        objectName: "downloadIosHint"
                                                        text: "TestFlight"
                                                        color: Theme.inkMuted
                                                        font.pixelSize: Theme.label; font.weight: Font.Normal
                                                    }
                                                }
                                            }
                                            background: Surface {
                                                objectName: "downloadIosSurface"
                                                anchors.fill: parent; anchors.margins: -4; margin: 4
                                                cornerRadius: Theme.radiusMd
                                                shadowScale: 0.4
                                                inset: iosMenuItem.down
                                                flat: !iosMenuItem.down
                                                focused: iosMenuItem.activeFocus
                                                surface: iosMenuItem.down ? Theme.surfaceBase : iosMenuItem.hovered ? Theme.surfaceLift : Theme.surfaceBase
                                            }
                                        }
                                    }
                                }
                            }
                            ActionButton { text: "添加手机"; symbol: "add"; primary: true; enabled: host.state === "connected" && !host.busy; onClicked: host.pair() }
                        }
                        Card {
                            visible: host.devices.length === 0; Layout.fillWidth: true
                            Heading { text: "还没有连接的手机" }
                        }
                        Repeater {
                            model: deviceRows.keys
                            delegate: Card {
                                required property string modelData
                                readonly property var device: deviceRows.row(modelData) || ({deviceId: modelData})
                                objectName: "deviceCard-" + modelData
                                Layout.fillWidth: true
                                RowLayout {
                                    anchors.fill: parent; spacing: 20
                                    ColumnLayout {
                                        Layout.fillWidth: true; spacing: 8
                                        Heading { text: device.label || "手机（" + device.deviceId.slice(0, 8) + "）"; font.pixelSize: Theme.body }
                                        Hint { text: "连接方式：" + (({lan: "局域网直连", p2p: "P2P 直连", relay: "中继", offline: "离线"})[device.path || "offline"] || "离线") }
                                        Hint { text: device.lastSeen ? "最近连接：" + new Date(device.lastSeen).toLocaleString(Qt.locale(), "MM-dd hh:mm") : "配对时间：" + new Date(device.createdAt * 1000).toLocaleDateString(); font.pixelSize: Theme.caption }
                                        Hint { visible: !!device.androidUpdateAvailable; text: "Android " + device.appVersion + " → " + device.latestAndroidVersion; color: Theme.warning }
                                    }
                                    ActionButton { text: "重命名"; enabled: host.bridgeReady && !host.busy; onClicked: { window.revokeId = device.deviceId; deviceNameField.text = device.label || ""; renameDialog.open() } }
                                    ActionButton { text: "撤销配对"; danger: true; enabled: host.bridgeReady && !host.busy; onClicked: { window.revokeId = device.deviceId; revokeDialog.open() } }
                                }
                            }
                        }
                    }

                    ColumnLayout {
                        visible: window.page === 2; Layout.fillWidth: true; spacing: 16
                        RowLayout {
                            Layout.fillWidth: true; spacing: 12
                            Heading { text: "Agent"; font.pixelSize: Theme.display }
                            Hint { text: window.enabledAgentCount + " / " + window.agentRows.length + " 已启用"; visible: window.agentRows.length > 0 }
                            Item { Layout.fillWidth: true }
                            RowLayout {
                                objectName: "agentBulkBar"
                                visible: window.selectedAgents.length >= 2; spacing: 8
                                Hint { text: "已选 " + window.selectedAgents.length + " 项" }
                                ActionButton { text: "启用"; enabled: window.canEditAgent && window.selectedAgents.some(kind => !window.agentEnabled(kind)) && !window.selectedAgents.some(kind => window.choiceFor(kind)); onClicked: host.setAgentsEnabled(window.selectedAgents, true) }
                                ActionButton { text: "停用"; enabled: window.canEditAgent && window.selectedAgents.some(kind => window.agentEnabled(kind)) && !window.selectedAgents.some(kind => window.choiceFor(kind)); onClicked: host.setAgentsEnabled(window.selectedAgents, false) }
                                SoftToolButton { symbol: "close"; Accessible.name: "取消多选"; onClicked: window.selectedAgents = [] }
                            }
                            ActionButton { objectName: "openTokenUsageShortcut"; text: "用量统计"; symbol: "bar_chart"; enabled: host.bridgeReady; onClicked: window.selectPage(8) }
                            ActionButton { objectName: "openCustomAgentsShortcut"; text: window.syncedCustomAgents.length > 0 ? ("接入 Agent（" + window.syncedCustomAgents.length + "）") : "接入 Agent"; symbol: "lan"; enabled: host.bridgeReady; onClicked: { window.pendingExtensionsSection = 3; window.selectPage(6) } }
                            ActionButton { objectName: "openExtensionsShortcut"; text: "Skill 与 MCP"; symbol: "build"; enabled: host.bridgeReady; onClicked: { window.pendingExtensionsSection = 0; window.selectPage(6) } }
                            ActionButton { text: "全部更新到最新（" + window.batchAgentTargets().length + "）"; visible: window.batchAgentTargets().length > 0; enabled: window.canEditAgent && !host.agentInstalling; onClicked: window.showAgentBatch() }
                        }
                        Hint { visible: host.bridgeReady && !window.agentRows.length; text: "无法读取 Agent 设置，请检查 Host 状态目录后重启 Host。"; Layout.fillWidth: true }
                        RowLayout {
                            Layout.fillWidth: true; spacing: 20
                            ColumnLayout {
                                Layout.fillWidth: false; Layout.preferredWidth: 312; Layout.minimumWidth: 255; Layout.maximumWidth: 312; Layout.alignment: Qt.AlignTop; spacing: 10
                                Card {
                                    id: agentRail
                                    objectName: "agentRail"
                                    padding: 8; Layout.fillWidth: true; activeFocusOnTab: true
                                    Accessible.role: Accessible.List
                                    Accessible.name: "Agent"
                                    Keys.onPressed: event => {
                                        const ids = window.agentRows.map(row => row.kind)
                                        if (!ids.length) return
                                        if (event.key === Qt.Key_Up || event.key === Qt.Key_Down || event.key === Qt.Key_Home || event.key === Qt.Key_End) {
                                            const i = Math.max(0, ids.indexOf(window.detailKind))
                                            window.chooseAgent(ids[event.key === Qt.Key_Home ? 0 : event.key === Qt.Key_End ? ids.length - 1 : Math.max(0, Math.min(ids.length - 1, i + (event.key === Qt.Key_Down ? 1 : -1)))], event.modifiers)
                                        } else if (event.key === Qt.Key_Space) window.flipAgent(window.detailKind)
                                        else if (event.key === Qt.Key_Escape) window.selectedAgents = []
                                        else return
                                        event.accepted = true
                                    }
                                    component AgentRailSectionHeader: Item {
                                        required property string title
                                        required property int count
                                        required property bool activeGroup
                                        visible: count > 0
                                        Layout.fillWidth: true
                                        Layout.preferredHeight: 26
                                        RowLayout {
                                            anchors.fill: parent
                                            anchors.leftMargin: 12
                                            anchors.rightMargin: 12
                                            spacing: 6
                                            Rectangle {
                                                Layout.preferredWidth: 6
                                                Layout.preferredHeight: 6
                                                radius: 3
                                                color: activeGroup ? Theme.success : Theme.inkFaint
                                            }
                                            Label {
                                                text: title
                                                font.pixelSize: Theme.caption
                                                font.weight: Font.DemiBold
                                                color: activeGroup ? Theme.inkMuted : Theme.inkFaint
                                            }
                                            Item { Layout.fillWidth: true }
                                            Label {
                                                text: String(count)
                                                font.pixelSize: Theme.caption
                                                color: Theme.inkFaint
                                            }
                                        }
                                    }
                                    component AgentRailRow: Item {
                                        id: railRow
                                        required property string modelData
                                        required property int index
                                        required property var rowStore
                                        required property var groupKeys
                                        readonly property var agent: rowStore.row(modelData) || ({kind: modelData, label: ""})
                                        readonly property string kind: modelData
                                        readonly property bool chosen: window.detailKind === kind
                                        readonly property bool multi: window.selectedAgents.includes(kind)
                                        readonly property var change: window.choiceFor(kind)
                                        readonly property var state: window.agentStatus(agent)
                                        readonly property int sessions: window.runningSessionsFor(kind).total
                                        readonly property string twin: AgentCatalog.twinKind(kind)
                                        readonly property bool twinAbove: twin.length > 0 && index > 0 && groupKeys[index - 1] === twin
                                        readonly property bool twinBelow: twin.length > 0 && index + 1 < groupKeys.length && groupKeys[index + 1] === twin
                                        readonly property bool hasUpdate: railRow.agent.enabled === true && (railRow.kind === "claude"
                                            ? (host.claudeInstalled && host.claudeUpdateAvailable && host.claudeLatestVersion.length > 0)
                                            : Boolean(host.agents.find(a => a.kind === railRow.kind)?.installed
                                                && host.agents.find(a => a.kind === railRow.kind)?.updateAvailable))
                                        readonly property string subText: window.agentStatusWithSessions(state, sessions)
                                        objectName: "agent-rail-" + kind
                                        Layout.fillWidth: true
                                        Layout.preferredHeight: 56
                                        Accessible.role: Accessible.ListItem
                                        Accessible.name: agent.label + "，" + subText + (hasUpdate ? "，有可用更新" : "")
                                        Accessible.onPressAction: window.chooseAgent(kind, 0)
                                        Rectangle {
                                            anchors.fill: parent
                                            radius: Theme.radiusMd
                                            color: railRow.chosen || rowHover.hovered ? Theme.surfaceLift : "transparent"
                                            border.color: Theme.accent
                                            border.width: railRow.multi || (railRow.chosen && agentRail.activeFocus) ? 1.5 : 0
                                        }
                                        Rectangle {
                                            objectName: "agentRailTwinConnector-" + railRow.kind
                                            x: 2
                                            y: railRow.twinAbove ? 0 : parent.height / 2
                                            radius: 1
                                            width: 2
                                            height: (railRow.twinAbove && railRow.twinBelow) ? parent.height : parent.height / 2 + 1
                                            color: Theme.hairline
                                            visible: railRow.twinAbove || railRow.twinBelow
                                        }
                                        HoverHandler { id: rowHover }
                                        TapHandler {
                                            acceptedButtons: Qt.RightButton
                                            onTapped: {
                                                window.chooseAgent(railRow.kind, 0)
                                                agentMenu.popup()
                                            }
                                        }
                                        Menu {
                                            id: agentMenu
                                            MenuItem {
                                                text: railRow.change && railRow.change.withdrawable
                                                    ? "撤回排队"
                                                    : (railRow.agent.enabled ? "停用" : "启用")
                                                enabled: window.canEditAgent && (!railRow.change || railRow.change.withdrawable)
                                                onTriggered: window.flipAgent(railRow.kind)
                                            }
                                            MenuItem {
                                                text: "复制诊断信息"
                                                onTriggered: host.copyDiagnostics()
                                            }
                                        }
                                        RowLayout {
                                            id: railControls
                                            anchors.fill: parent
                                            anchors.leftMargin: 12
                                            anchors.rightMargin: 10
                                            spacing: 11
                                            AgentDisc {
                                                kind: railRow.kind
                                                powered: window.agentVisualOn(railRow.agent)
                                                showVariant: true
                                            }
                                            ColumnLayout {
                                                Layout.fillWidth: true
                                                spacing: 1
                                                RowLayout {
                                                    Layout.fillWidth: true
                                                    spacing: 6
                                                    Label {
                                                        text: railRow.agent.label
                                                        font.pixelSize: Theme.body
                                                        color: railRow.agent.enabled || railRow.chosen || rowHover.hovered
                                                            ? Theme.ink
                                                            : Theme.inkMuted
                                                        font.weight: Font.DemiBold
                                                        elide: Text.ElideRight
                                                        Layout.fillWidth: true
                                                    }
                                                    Rectangle {
                                                        objectName: "agentRailUpdateDot-" + railRow.kind
                                                        visible: railRow.hasUpdate
                                                        Layout.preferredWidth: 6
                                                        Layout.preferredHeight: 6
                                                        radius: 3
                                                        color: Theme.warning
                                                    }
                                                }
                                                Label {
                                                    text: railRow.subText
                                                    font.pixelSize: Theme.caption
                                                    color: railRow.state.color
                                                    elide: Text.ElideRight
                                                    Layout.fillWidth: true
                                                }
                                            }
                                            AgentLatch {
                                                id: railLatch
                                                objectName: "enableAgent-" + railRow.kind
                                                Accessible.name: railRow.agent.label
                                                powered: window.agentVisualOn(railRow.agent)
                                                change: railRow.change
                                                tint: Theme.agent(railRow.kind)
                                                failed: window.agentFeedback.status === "conflict"
                                                    && (window.agentFeedback.kinds || []).includes(railRow.kind)
                                                enabled: window.canEditAgent && (!change || change.withdrawable)
                                                onClicked: window.flipAgent(railRow.kind)
                                            }
                                        }
                                        // The latch and the row own disjoint hit regions, including when the latch is waiting.
                                        Item {
                                            anchors.left: parent.left
                                            anchors.top: parent.top
                                            anchors.bottom: parent.bottom
                                            width: railControls.x + railLatch.x
                                            TapHandler {
                                                onTapped: point => {
                                                    window.chooseAgent(railRow.kind, point.modifiers)
                                                    agentRail.forceActiveFocus()
                                                }
                                            }
                                        }
                                    }
                                    ColumnLayout {
                                        anchors.fill: parent
                                        spacing: 2
                                        AgentRailSectionHeader {
                                            objectName: "agentRailEnabledHeader"
                                            title: "已启用"
                                            count: enabledRailRows.keys.length
                                            activeGroup: true
                                        }
                                        Repeater {
                                            model: enabledRailRows.keys
                                            delegate: AgentRailRow {
                                                rowStore: enabledRailRows
                                                groupKeys: enabledRailRows.keys
                                            }
                                        }
                                        Rectangle {
                                            objectName: "agentRailStatusDivider"
                                            visible: enabledRailRows.keys.length > 0 && disabledRailRows.keys.length > 0
                                            Layout.fillWidth: true
                                            Layout.leftMargin: 10
                                            Layout.rightMargin: 10
                                            Layout.topMargin: 4
                                            Layout.bottomMargin: 4
                                            implicitHeight: 1
                                            color: Theme.hairline
                                        }
                                        AgentRailSectionHeader {
                                            objectName: "agentRailDisabledHeader"
                                            title: "未启用"
                                            count: disabledRailRows.keys.length
                                            activeGroup: false
                                        }
                                        Repeater {
                                            model: disabledRailRows.keys
                                            delegate: AgentRailRow {
                                                rowStore: disabledRailRows
                                                groupKeys: disabledRailRows.keys
                                            }
                                        }
                                    }
                                }
                            }
                            Card {
                                id: agentDetail
                                objectName: "agentDetail"
                                visible: window.selectedAgentRow !== null; Layout.fillWidth: true; Layout.preferredWidth: 1; Layout.minimumWidth: 390; Layout.alignment: Qt.AlignTop
                                padding: 20
                                contentWidth: availableWidth
                                contentHeight: Math.max(520, detailColumn.implicitHeight)
                                ColumnLayout {
                                    id: detailColumn
                                    width: parent.width; spacing: 16
                                    RowLayout {
                                        Layout.fillWidth: true; spacing: 14
                                        AgentDisc { kind: window.detailKind; large: true; powered: window.agentVisualOn(window.selectedAgentRow) }
                                        ColumnLayout {
                                            Layout.fillWidth: true; Layout.minimumWidth: 0; spacing: 3
                                            Heading { objectName: "agentDetailTitle"; text: window.selectedAgentRow ? window.selectedAgentRow.label : ""; font.pixelSize: Theme.title; Layout.fillWidth: true; elide: Text.ElideRight }
                                            RowLayout {
                                                id: detailMetaRow
                                                objectName: "agentDetailMeta"
                                                Layout.fillWidth: true; spacing: 6
                                                readonly property int runCount: window.detailSessions.total
                                                readonly property var state: window.selectedAgentRow ? window.agentStatus(window.selectedAgentRow) : ({text: "", color: Theme.inkMuted})
                                                Label {
                                                    objectName: "agentDetailState"
                                                    text: window.agentStatusWithSessions(detailMetaRow.state, detailMetaRow.runCount)
                                                    color: detailMetaRow.state.color
                                                    font.pixelSize: Theme.label
                                                }
                                                Label {
                                                    objectName: "agentDetailVersion"
                                                    visible: window.detailPowered && window.detailVersionMeta.current.length > 0
                                                    text: "· " + window.formatVersion(window.detailVersionMeta.current)
                                                    color: Theme.inkMuted
                                                    font.pixelSize: Theme.label
                                                }
                                                Label {
                                                    id: detailVersionStateLabel
                                                    objectName: "agentDetailVersionState"
                                                    readonly property bool canRecheck: !window.detailVersionMeta.checking && host.bridgeReady && !host.agentInstalling && window.activityKinds.indexOf("agents") < 0
                                                    visible: window.detailPowered && window.detailVersionMeta.managed
                                                        && (window.detailVersionMeta.checking || window.detailVersionMeta.upToDate)
                                                    text: window.detailVersionMeta.checking ? "· 检查更新中" : "· 已是最新"
                                                    color: detailVersionHover.hovered && canRecheck ? Theme.inkMuted : Theme.inkFaint
                                                    font.pixelSize: Theme.label
                                                    ToolTip.visible: detailVersionHover.hovered && canRecheck
                                                    ToolTip.delay: 350
                                                    ToolTip.text: "后台自动检测更新 · 点击立即复查"
                                                    HoverHandler { id: detailVersionHover; cursorShape: detailVersionStateLabel.canRecheck ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                                    TapHandler { enabled: detailVersionStateLabel.canRecheck; onTapped: host.detectAgents(true) }
                                                }
                                                Item { Layout.fillWidth: true }
                                            }
                                        }
                                        // Header Quick-Switch Avatar Stack Pill (visual cue for multi-account switching at top of Codex/Claude/AGY)
                                        AbstractButton {
                                            id: headerAccountPill
                                            objectName: "headerAccountSwitchPill"
                                            readonly property string accountKind: window.activeDetailAccountKind()
                                            readonly property var accountList: (accountKind === "agy" || window.detailPowered) ? window.activeDetailAccounts() : []
                                            readonly property var activeItem: {
                                                for (var i = 0; i < accountList.length; ++i) if (accountList[i].active) return accountList[i]
                                                return accountList.length ? accountList[0] : null
                                            }
                                            readonly property color pillAccent: Theme.agent(window.detailKind)
                                            visible: accountKind.length > 0 && accountList.length > 0
                                            enabled: host.bridgeReady && !host.accountSwitching
                                            padding: 0
                                            Layout.maximumWidth: 112
                                            implicitHeight: 34
                                            implicitWidth: 8 + headerPillRow.implicitWidth + 10
                                            hoverEnabled: true
                                            Accessible.name: "快速切换账号"
                                            ToolTip.visible: hovered
                                            ToolTip.delay: 350
                                            ToolTip.text: activeItem ? activeItem.label : "切换账号"
                                            HoverHandler { cursorShape: headerAccountPill.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                            onClicked: headerAccountMenu.popup(headerAccountPill, headerAccountPill.width - headerAccountMenu.width, headerAccountPill.height + 4)
                                            background: Surface {
                                                anchors.fill: parent; anchors.margins: -6; margin: 6
                                                cornerRadius: 17; shadowScale: 0.35
                                                inset: headerAccountPill.down || headerAccountMenu.visible
                                                hovered: headerAccountPill.hovered && !headerAccountMenu.visible
                                                focused: headerAccountPill.activeFocus
                                            }
                                            contentItem: Item {
                                                Row {
                                                    id: headerPillRow
                                                    x: 8
                                                    anchors.verticalCenter: parent.verticalCenter
                                                    spacing: 6
                                                    Item {
                                                        readonly property var dots: headerAccountPill.accountList.slice(0, 3)
                                                        readonly property int totalDots: dots.length + (dots.length <= 1 ? 1 : 0)
                                                        width: totalDots > 0 ? 18 + (totalDots - 1) * 11 : 0
                                                        height: 18
                                                        anchors.verticalCenter: parent.verticalCenter
                                                        Repeater {
                                                            model: parent.dots
                                                            delegate: Rectangle {
                                                                required property var modelData
                                                                required property int index
                                                                x: index * 11; width: 18; height: 18; radius: 9; z: 10 - index
                                                                color: modelData.active ? headerAccountPill.pillAccent : Theme.inkMuted
                                                                border.width: 1.5; border.color: Theme.surfaceBase
                                                                Label {
                                                                    anchors.centerIn: parent
                                                                    text: String(modelData.label || "?").trim().charAt(0).toUpperCase()
                                                                    font.pixelSize: 10; font.weight: Font.Bold
                                                                    color: Theme.dark ? "#16202a" : "#ffffff"
                                                                }
                                                            }
                                                        }
                                                        Rectangle {
                                                            visible: parent.dots.length <= 1
                                                            x: parent.dots.length * 11; width: 18; height: 18; radius: 9; z: 2
                                                            color: Theme.surfaceLift; border.width: 1.2; border.color: Theme.hairline
                                                            SymbolIcon { anchors.centerIn: parent; width: 11; height: 11; name: "add"; color: Theme.inkMuted }
                                                        }
                                                    }
                                                    SymbolIcon {
                                                        width: 14; height: 14
                                                        anchors.verticalCenter: parent.verticalCenter
                                                        name: "swap_horiz"
                                                        color: headerAccountPill.hovered ? headerAccountPill.pillAccent : Theme.inkMuted
                                                    }
                                                }
                                            }
                                            Menu {
                                                id: headerAccountMenu
                                                objectName: "headerAccountSwitchMenu"
                                                padding: 6
                                                width: 248
                                                background: Surface {
                                                    anchors.fill: parent; anchors.margins: -14; margin: 14
                                                    cornerRadius: Theme.radiusMd; shadowScale: 0.8; frostedFloater: true
                                                }
                                                Repeater {
                                                    model: headerAccountPill.accountList
                                                    delegate: SoftMenuItem {
                                                        required property var modelData
                                                        text: (modelData.active ? "✓  " : "    ") + modelData.label
                                                        enabled: !host.accountSwitching && !modelData.active && modelData.needsSignIn !== true
                                                        onTriggered: host.selectAccount(headerAccountPill.accountKind, modelData.isNative ? "" : modelData.id)
                                                    }
                                                }
                                                MenuSeparator { visible: headerAccountPill.accountList.length > 0 }
                                                SoftMenuItem {
                                                    text: "+ 添加账号"
                                                    onTriggered: {
                                                        if (headerAccountPill.accountKind === "codex") {
                                                            window.codexAddDrawerOpen = true
                                                            if (!window.oauthPending.deviceCode) host.oauthAccount("start")
                                                        } else if (headerAccountPill.accountKind === "claude") {
                                                            host.startClaudeLogin()
                                                        } else if (headerAccountPill.accountKind === "agy") {
                                                            agyCard.addingAccount = true
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                        InfoHintButton {
                                            id: agentVersionInfo
                                            objectName: "agentVersionInfo"
                                            visible: window.selectedAgentRow !== null
                                            Accessible.name: "版本要求"
                                            Connections {
                                                target: window
                                                function onDetailKindChanged() { agentVersionInfo.expanded = false }
                                                function onPageChanged() { agentVersionInfo.expanded = false }
                                            }
                                        }
                                        AgentLatch { objectName: "detailAgentLatch"; large: true; powered: window.agentVisualOn(window.selectedAgentRow); change: window.detailChange; tint: Theme.agent(window.detailKind); enabled: window.canEditAgent && (!change || change.withdrawable); Accessible.name: window.selectedAgentRow ? window.selectedAgentRow.label : "Agent"; onClicked: window.flipAgent(window.detailKind) }
                                    }
                                    Hint {
                                        objectName: "agentVersionRequirement"
                                        visible: agentVersionInfo.visible && agentVersionInfo.expanded
                                        text: window.detailVersionRequirement
                                        Layout.fillWidth: true
                                    }
                                    RowLayout {
                                        visible: window.agentFeedbackText().length > 0 || host.agentChoicesNeedRetry
                                        Layout.fillWidth: true
                                        Hint { text: window.agentFeedbackText() || "无法读取 Agent 设置"; Layout.fillWidth: true }
                                        ActionButton { text: "重新读取"; visible: host.agentChoicesNeedRetry; onClicked: host.refreshAgentChoices() }
                                        ActionButton {
                                            text: "撤销"; visible: window.agentFeedback.status === "disabled" && window.agentFeedback.revision === host.agentEnablement.revision
                                            enabled: window.canEditAgent; onClicked: { const receipt = window.agentFeedback; window.agentFeedback = ({}); host.setAgentsEnabled(receipt.kinds, true, receipt.revision) }
                                        }
                                    }
                                    ColumnLayout {
                                        id: agyCard
                                        objectName: "agySetupCard"
                                        visible: window.detailKind === "agy" && !!source && source !== "unsupported"
                                        Layout.fillWidth: true; spacing: 10
                                        readonly property string source: host.agySetup.source || ""
                                        readonly property string verification: host.agySetup.verification || ""
                                        readonly property bool checking: host.agySetup.busy === true
                                        readonly property bool signingIn: host.agySetup.loginInProgress === true
                                        readonly property string appliedMethod: host.agySetup.authMethod || "oauth-personal"
                                        readonly property bool appliedGoogle: appliedMethod === "oauth-personal" || appliedMethod === "oauth-business"
                                        readonly property bool editable: source === "saved" || source === "none" || source === "vaultError"
                                        readonly property var backend: window.backendFor("agy")
                                        property bool addingAccount: false
                                        property string reauthAccountId: ""
                                        readonly property var agyAccounts: window.agyDockAccounts()
                                        readonly property bool hasSavedAccounts: agyAccounts.length > 0 && source !== "environment"
                                        readonly property bool showAuthForm: !hasSavedAccounts || addingAccount || signingIn || verification === "loginRequired"
                                        property string selectedAuthMethod: appliedMethod
                                        onAppliedMethodChanged: if (!addingAccount) selectedAuthMethod = appliedMethod
                                        onAddingAccountChanged: if (addingAccount && !reauthAccountId) selectedAuthMethod = "oauth-personal"
                                        onSelectedAuthMethodChanged: if (agyCandidate) agyCandidate.clear()
                                        onVerificationChanged: {
                                            if (verification === "verified" && addingAccount) {
                                                addingAccount = false
                                                reauthAccountId = ""
                                                if (agyAccountAlias) agyAccountAlias.clear()
                                            }
                                        }
                                        readonly property bool googleLogin: selectedAuthMethod === "oauth-personal" || selectedAuthMethod === "oauth-business"
                                        readonly property bool businessLogin: selectedAuthMethod === "oauth-business"
                                        readonly property bool projectAuth: businessLogin || selectedAuthMethod === "agent-platform"
                                        readonly property string credentialMessage: {
                                            switch (verification) {
                                            case "invalid": return "认证设置无效，请检查输入。"
                                            case "candidateRejected": return "Google 未接受这组凭据；原配置未更改。"
                                            case "rejected": return "Google 未接受已配置的凭据，请检查权限或更换。"
                                            case "unavailable": return "暂时无法验证，请检查网络后重试。"
                                            case "vaultError": return "无法访问系统凭据存储，请授权后重试。"
                                            case "applyError": return "无法应用认证设置，请重试。"
                                            case "profileBusy": return "Antigravity CLI 专用目录正被占用，请关闭其他实例后重试。"
                                            case "agentEnabled": return "请先停用 Antigravity CLI，再更改 Google 登录。"
                                            case "loginBusy": return "Google 登录已在进行，请完成或取消当前登录。"
                                            case "cliMissing": return "未找到 Antigravity CLI，请先在本机安装后重试。"
                                            case "cliIncompatible": return "本机 Antigravity CLI 版本过低或不兼容，请先更新。"
                                            case "loginStartFailed": return "无法启动 Google 登录，请检查本机 Antigravity CLI 后重试。"
                                            case "loginExpired": return "登录流程已结束，请重新点击使用 Google 登录。"
                                            case "invalidCode": return "Google 登录代码格式无效，请重新获取并登录。"
                                            case "loginFailed": return "Antigravity CLI 未确认登录，请重试。"
                                            case "loginRequired": return "登录后粘贴 Antigravity 页面显示的代码。"
                                            default: return ""
                                            }
                                        }
                                        onVisibleChanged: if (!visible) {
                                            addingAccount = false
                                            reauthAccountId = ""
                                            if (agyCandidate) agyCandidate.clear()
                                            if (agyLoginCode) agyLoginCode.clear()
                                            if (agyAccountAlias) agyAccountAlias.clear()
                                            if (signingIn) host.cancelAgyLogin()
                                        }
                                        AccountSwitcherDock {
                                            id: agyAccountDock
                                            visible: agyCard.hasSavedAccounts
                                            kind: "agy"
                                            title: "账号"
                                            accounts: agyCard.agyAccounts
                                            quotas: host.providerQuotas
                                            autoSwitchEnabled: host.autoSwitch.enabled === true
                                            canAdd: agyCard.editable
                                            busy: agyCard.checking || host.accountSwitching || host.busy
                                            addExpanded: agyCard.addingAccount || agyCard.signingIn
                                            statusText: agyCard.checking ? "处理中"
                                                : agyCard.backend?.ready === true ? "ACP 已连接"
                                                : agyCard.backend?.reason === "starting" ? "正在连接"
                                                : host.agySetup.installed !== true ? "未找到 CLI"
                                                : !window.agentEnabled("agy") ? "未启用"
                                                : agyCard.backend?.launchable === true ? "可启动" : ""
                                            statusColor: agyCard.checking ? Theme.accent : agyCard.backend?.ready === true ? Theme.success : Theme.inkMuted
                                            onAccountSelected: function(accountId) { host.selectAgyAccount(accountId) }
                                            onAutoSwitchToggled: function(enabled) { host.setAutoSwitchEnabled(enabled) }
                                            onPauseToggled: function(accountId, paused) { host.setAccountPaused("agy", accountId, paused) }
                                            onMoveOrderRequested: function(accountId, delta, currentIds) { host.moveAccountOrder("agy", accountId, delta, currentIds) }
                                            onAddRequested: {
                                                if (agyCard.signingIn) host.cancelAgyLogin()
                                                agyCard.reauthAccountId = ""
                                                agyCard.addingAccount = !agyCard.addingAccount
                                            }
                                            onRenameRequested: function(accountId, currentLabel) { window.openAccountRename("agy", accountId, currentLabel) }
                                            onReauthRequested: function(accountId) {
                                                var target = agyCard.agyAccounts.find(function(x) { return x.id === accountId })
                                                agyCard.reauthAccountId = accountId
                                                agyCard.addingAccount = true
                                                if (target) {
                                                    agyCard.selectedAuthMethod = target.authMethod || "oauth-personal"
                                                    host.startAgyAccountLogin(agyCard.selectedAuthMethod, target.gcpProject || "", target.gcpLocation || "", accountId, target.label || "")
                                                }
                                            }
                                            onRemoveRequested: function(accountId, label) { window.openAccountRemove("agy", accountId, label) }
                                            onQuotaRefreshRequested: function(providerId) {
                                                if (providerId) host.querySubscription(providerId, "agy")
                                            }
                                        }
                                        ColumnLayout {
                                            id: agyFormSection
                                            visible: agyCard.showAuthForm
                                            Layout.fillWidth: true; spacing: 8
                                            RowLayout {
                                                visible: !agyCard.hasSavedAccounts
                                                Heading { text: "接入" }
                                                Item { Layout.fillWidth: true }
                                                InfoHintButton { id: agyHelp; Accessible.name: "Antigravity 认证说明" }
                                            }
                                            Hint {
                                                visible: agyHelp.expanded
                                                text: "Google 账号使用订阅；可在官方 CLI 输入 /usage 查看用量。API Key 和 Agent Platform 按用量计费。"
                                                Layout.fillWidth: true
                                            }
                                            RowLayout {
                                                visible: !agyCard.hasSavedAccounts || agyCard.signingIn
                                                Layout.fillWidth: true; spacing: 8
                                                Label { text: "登录方式"; color: Theme.inkMuted; Layout.fillWidth: true }
                                                Label {
                                                    objectName: "agyCredentialStatus"
                                                    text: agyCard.signingIn && host.agySetup.loginMode === "oauth-business" ? "请在浏览器中登录" : agyCard.checking ? "处理中" : agyCard.source === "environment" ? "由环境变量配置"
                                                        : agyCard.source === "saved" ? (agyCard.appliedGoogle ? "已登录 Google" : "已保存") : agyCard.source === "vaultError" ? "凭据不可用" : "未配置"
                                                    color: agyCard.checking ? Theme.accent : agyCard.source === "saved" ? Theme.success : Theme.inkMuted
                                                }
                                            }
                                            SoftComboBox {
                                                id: agyAuthMethod
                                                objectName: "agyAuthMethod"
                                                Layout.fillWidth: true
                                                enabled: agyCard.editable && !agyCard.checking && !agyCard.signingIn
                                                textRole: "label"; valueRole: "value"
                                                model: [
                                                    { value: "oauth-personal", label: "Google 账号" },
                                                    { value: "oauth-business", label: "Gemini Enterprise" },
                                                    { value: "gemini-api-key", label: "Gemini API Key" },
                                                    { value: "agent-platform", label: "Agent Platform / Vertex AI" }
                                                ]
                                                currentIndex: Math.max(0, indexOfValue(agyCard.selectedAuthMethod))
                                                onActivated: agyCard.selectedAuthMethod = currentValue
                                            }
                                            Field {
                                                id: agyAccountAlias; objectName: "agyAccountAlias"
                                                visible: agyCard.addingAccount && !agyCard.signingIn
                                                enabled: agyCard.editable && !agyCard.checking && host.bridgeReady
                                                Layout.fillWidth: true; maximumLength: 80
                                                marksProviderDirty: false
                                                placeholderText: "备注名称（可选）"
                                                Accessible.name: "账号备注名称"
                                            }
                                            Field {
                                                id: agyCandidate; objectName: "agyApiKey"
                                                visible: !agyCard.googleLogin && (agyCard.selectedAuthMethod === "gemini-api-key" || agyCard.selectedAuthMethod === "agent-platform")
                                                enabled: agyCard.editable && !agyCard.checking && !agyCard.signingIn && host.bridgeReady
                                                Layout.fillWidth: true
                                                maximumLength: 512; echoMode: TextInput.Password
                                                inputMethodHints: Qt.ImhSensitiveData | Qt.ImhNoPredictiveText
                                                placeholderText: agyCard.selectedAuthMethod === "agent-platform" ? "API Key（使用 ADC 时留空）" : "Gemini API Key"
                                                Accessible.name: placeholderText
                                                marksProviderDirty: false
                                            }
                                            Field {
                                                id: agyProject; objectName: "agyGcpProject"
                                                visible: agyCard.projectAuth
                                                enabled: agyCard.editable && !agyCard.checking && !agyCard.signingIn && host.bridgeReady
                                                Layout.fillWidth: true; maximumLength: 256
                                                text: agyCard.addingAccount ? "" : (host.agySetup.gcpProject || "")
                                                marksProviderDirty: false
                                                placeholderText: "GCP project"
                                                Accessible.name: "GCP project"
                                            }
                                            Field {
                                                id: agyLocation; objectName: "agyGcpLocation"
                                                visible: agyCard.projectAuth
                                                enabled: agyCard.editable && !agyCard.checking && !agyCard.signingIn && host.bridgeReady
                                                Layout.fillWidth: true; maximumLength: 128
                                                text: agyCard.addingAccount ? "" : (host.agySetup.gcpLocation || "")
                                                marksProviderDirty: false
                                                placeholderText: "GCP location"
                                                Accessible.name: "GCP location"
                                            }
                                            Hint {
                                                visible: !agyCard.signingIn && !agyCard.addingAccount && !agyCard.hasSavedAccounts && agyCard.googleLogin && window.agentEnabled("agy")
                                                text: "停用 Antigravity CLI 后可重新登录。"
                                                Layout.fillWidth: true
                                            }
                                            Flow {
                                                Layout.fillWidth: true; spacing: 8
                                                ActionButton {
                                                    objectName: "agyGoogleLogin"
                                                    visible: agyCard.googleLogin && !agyCard.signingIn
                                                    text: agyCard.addingAccount ? "登录新 Google 账号" : "使用 Google 登录"
                                                    primary: agyCard.addingAccount
                                                    enabled: agyCard.editable && host.bridgeReady && host.agySetup.installed === true && !agyCard.checking
                                                        && (agyCard.addingAccount || agyCard.hasSavedAccounts || !window.agentEnabled("agy"))
                                                        && (!agyCard.businessLogin || (agyProject.text.trim() && agyLocation.text.trim()))
                                                    onClicked: {
                                                        if (agyCard.addingAccount || agyCard.hasSavedAccounts) {
                                                            host.startAgyAccountLogin(agyCard.selectedAuthMethod, agyProject.text, agyLocation.text, agyCard.reauthAccountId, agyAccountAlias.text)
                                                        } else {
                                                            host.startAgyLogin(agyCard.selectedAuthMethod, agyProject.text, agyLocation.text)
                                                        }
                                                    }
                                                }
                                                ActionButton {
                                                    objectName: "agySaveCredential"
                                                    visible: !agyCard.googleLogin && !agyCard.signingIn
                                                    text: "验证并保存"
                                                    primary: agyCard.addingAccount
                                                    enabled: agyCard.editable && host.bridgeReady && !agyCard.checking
                                                        && (agyCandidate.text.trim().length > 0 || (agyCard.projectAuth && agyProject.text.trim() && agyLocation.text.trim()))
                                                    onClicked: {
                                                        if (agyCard.addingAccount) {
                                                            host.saveAgyAccountCredential(agyCandidate.text, agyCard.selectedAuthMethod, agyProject.text, agyLocation.text, agyAccountAlias.text)
                                                            agyCandidate.clear()
                                                            agyAccountAlias.clear()
                                                        } else if (agyCard.source === "saved" || agyCard.source === "vaultError") {
                                                            agyCredentialDialog.removing = false
                                                            agyCredentialDialog.open()
                                                        } else {
                                                            host.saveAgyCredential(agyCandidate.text, agyCard.selectedAuthMethod, agyProject.text, agyLocation.text)
                                                            agyCandidate.clear()
                                                        }
                                                    }
                                                }
                                                ActionButton {
                                                    objectName: "agyRetryCredential"; text: "重新检测"
                                                    readonly property bool missingCli: host.agySetup.installed === false
                                                    visible: !agyCard.signingIn && !agyCard.addingAccount && (missingCli || agyCard.source !== "none" || agyCard.verification !== "")
                                                    loading: missingCli && window.activityKinds.indexOf("agents") >= 0
                                                    enabled: host.bridgeReady && !agyCard.checking && !loading
                                                    onClicked: {
                                                        if (missingCli) host.detectAgents(false)
                                                        else host.retryAgySetup()
                                                    }
                                                }
                                                ActionButton {
                                                    objectName: "agyRemoveCredential"; text: agyCard.appliedGoogle && agyCard.source === "saved" ? "退出 Google 账号" : "移除凭据"
                                                    visible: !agyCard.signingIn && !agyCard.hasSavedAccounts && (agyCard.source === "saved" || agyCard.source === "vaultError")
                                                    enabled: host.bridgeReady && !agyCard.checking && (!agyCard.appliedGoogle || !window.agentEnabled("agy"))
                                                    onClicked: { agyCredentialDialog.removing = true; agyCredentialDialog.open() }
                                                }
                                                ActionButton {
                                                    objectName: "agyGetKey"; text: "获取密钥"
                                                    visible: agyCard.selectedAuthMethod === "gemini-api-key" && agyCard.editable && (agyCard.source !== "saved" || agyCard.addingAccount || agyHelp.expanded)
                                                    onClicked: Qt.openUrlExternally("https://aistudio.google.com/apikey")
                                                }
                                                ActionButton {
                                                    objectName: "agyOpenLoginUrl"; text: "打开 Google 登录"
                                                    primary: true
                                                    visible: agyCard.verification === "loginRequired" && !!host.agySetup.authorizationUrl
                                                    onClicked: Qt.openUrlExternally(host.agySetup.authorizationUrl)
                                                }
                                                ActionButton {
                                                    objectName: "agyCopyLoginUrl"; text: "复制链接"; symbol: "content_copy"
                                                    visible: agyCard.verification === "loginRequired" && !!host.agySetup.authorizationUrl
                                                    onClicked: host.copyText(host.agySetup.authorizationUrl)
                                                }
                                                ActionButton {
                                                    objectName: "agyCompleteLogin"
                                                    visible: agyCard.verification === "loginRequired" && agyCard.selectedAuthMethod === "oauth-personal"
                                                    text: "完成登录"
                                                    enabled: host.bridgeReady && !agyCard.checking && agyLoginCode.text.trim().length > 0
                                                    onClicked: { host.completeAgyLogin(agyLoginCode.text); agyLoginCode.clear() }
                                                }
                                                ActionButton {
                                                    objectName: "agyCancelLogin"; text: "取消登录"
                                                    visible: agyCard.signingIn
                                                    enabled: host.bridgeReady && !host.agySetup.loginCancelling
                                                    onClicked: { agyLoginCode.clear(); host.cancelAgyLogin() }
                                                }
                                            }
                                            Field {
                                                id: agyLoginCode; objectName: "agyLoginCode"
                                                visible: agyCard.verification === "loginRequired" && agyCard.selectedAuthMethod === "oauth-personal"
                                                enabled: host.bridgeReady && !agyCard.checking
                                                Layout.fillWidth: true; maximumLength: 2048; echoMode: TextInput.Password
                                                inputMethodHints: Qt.ImhSensitiveData | Qt.ImhNoPredictiveText
                                                marksProviderDirty: false
                                                placeholderText: "登录代码"
                                                Accessible.name: "Google 登录代码"
                                            }
                                        }
                                        Hint { visible: agyCard.credentialMessage.length > 0; Layout.fillWidth: true; color: Theme.warning; text: agyCard.credentialMessage }
                                        RowLayout {
                                            visible: !agyCard.hasSavedAccounts || host.agySetup.installed !== true || agyHelp.expanded
                                            Layout.fillWidth: true; spacing: 8
                                            Label { text: "ACP"; color: Theme.inkMuted; Layout.fillWidth: true }
                                            Label {
                                                objectName: "agyConnectionStatus"
                                                text: agyCard.backend?.ready === true ? "已连接" : agyCard.backend?.reason === "starting" ? "正在连接"
                                                    : host.agySetup.installed !== true ? "未找到 CLI" : !window.agentEnabled("agy") ? "未启用"
                                                    : !host.desiredRunning ? "Host 已暂停" : agyCard.backend?.launchable === true ? "可启动" : "等待接入"
                                                color: agyCard.backend?.ready === true ? Theme.success : Theme.inkMuted
                                            }
                                            ActionButton {
                                                objectName: "agyInstallGuide"; text: "安装指南"
                                                visible: host.agySetup.installed !== true || agyHelp.expanded
                                                onClicked: Qt.openUrlExternally("https://antigravity.google/docs/getting-started/#antigravity-cli")
                                            }
                                        }
                                        SoftDialog {
                                            id: agyCredentialDialog
                                            property bool removing: false
                                            parent: Overlay.overlay
                                            anchors.centerIn: parent
                                            modal: true; width: 410
                                            title: removing ? (agyCard.appliedGoogle ? "退出 Google 账号？" : "移除凭据？") : "更换认证？"
                                            Hint { width: parent.width; text: agyCredentialDialog.removing && agyCard.appliedMethod === "oauth-business"
                                                ? "本机 CLI 共用此登录；已保存的会话会保留。" : "Antigravity CLI 会断开，已保存的会话会保留。" }
                                            footer: SoftDialogButtons {
                                                ActionButton { text: "取消"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole }
                                                ActionButton {
                                                    text: agyCredentialDialog.removing ? "移除" : "验证并保存"
                                                    danger: agyCredentialDialog.removing
                                                    DialogButtonBox.buttonRole: DialogButtonBox.AcceptRole
                                                }
                                                onAccepted: agyCredentialDialog.accept()
                                                onRejected: agyCredentialDialog.reject()
                                            }
                                            onAccepted: {
                                                if (removing) host.removeAgyCredential()
                                                else host.saveAgyCredential(agyCandidate.text, agyCard.selectedAuthMethod, agyProject.text, agyLocation.text)
                                                agyCandidate.clear()
                                            }
                                        }
                                    }
                                    ColumnLayout {
                                        visible: !window.detailPowered
                                        Layout.fillWidth: true; Layout.topMargin: 44; Layout.bottomMargin: 24; spacing: 14
                                        Hint {
                                            objectName: "agentDetailInactiveState"
                                            text: window.detailChange ? (window.detailChange.queued ? "已排队" : "正在启用") : "未启用"
                                            Layout.fillWidth: true
                                            horizontalAlignment: Text.AlignHCenter
                                        }
                                        ActionButton {
                                            objectName: "agentDetailEnable"
                                            visible: !window.detailPowered
                                            text: window.detailChange ? "正在启用" : "启用 " + (window.selectedAgentRow ? window.selectedAgentRow.label : "Agent")
                                            primary: true; enabled: window.canEditAgent && !window.detailChange
                                                && (window.detailKind !== "agy" || host.agySetup.verification === "verified")
                                            Layout.alignment: Qt.AlignHCenter
                                            onClicked: window.flipAgent(window.detailKind)
                                        }
                                    }
                                    ColumnLayout {
                                        Layout.fillWidth: true; spacing: 16
                                        visible: window.detailPowered
                                        Hint {
                                            objectName: "agentDetailNotice"
                                            text: window.detailNoticeText
                                            visible: text.length > 0
                                            color: Theme.warning
                                            Layout.fillWidth: true
                                        }
                                        Flow {
                                            id: detailActionBar
                                            objectName: "agentDetailActions"
                                            readonly property bool localStart: window.startActionVisible(window.detailKind)
                                            readonly property bool hasOpenAction: window.openCodeTerminalAvailable(window.detailKind)
                                                || (window.detailKind === "kimiCode" || window.localServiceAgent(window.detailKind) ? localStart
                                                : !!window.detailFacts && !window.detailFacts.passive && window.detailKind !== "openclaw")
                                            readonly property bool hasEntryAction: !!window.detailFacts && (!!window.agentCliHint(window.detailFacts) || !!host.agentEntryOverrides[window.detailKind])
                                            visible: window.detailUpdateAction.visible || hasOpenAction || window.detailKind === "dsh" || hasEntryAction
                                            Layout.fillWidth: true; spacing: 8
                                            ActionButton {
                                                id: dialInstall
                                                objectName: "agentDetailInstall"
                                                visible: window.detailUpdateAction.visible
                                                text: window.detailUpdateAction.text
                                                primary: window.detailUpdateAction.primary
                                                enabled: window.detailUpdateAction.enabled
                                                loading: host.agentInstalling && host.agentInstallKind === window.detailKind
                                                onClicked: if (window.detailVersionMeta.installerData) window.showAgentInstaller(window.detailVersionMeta.installerData)
                                            }
                                            ActionButton {
                                                id: detailOpenBtn
                                                objectName: "agentDetailOpen"
                                                text: window.detailKind === "geminiWeb" ? window.geminiWebActionText()
                                                    : window.openCodeTerminalAvailable(window.detailKind) ? "打开终端"
                                                    : !detailActionBar.localStart ? "打开" : window.startingAgent(window.detailKind) ? "正在启动" : "启动"
                                                primary: window.detailKind === "geminiWeb" && window.geminiWebState() === "waitingExtension"
                                                visible: detailActionBar.hasOpenAction
                                                enabled: !!window.detailFacts && (window.detailKind === "opencode" || window.detailKind === "agy" || window.detailKind === "geminiWeb"
                                                    ? window.overviewAgentActionEnabled(window.detailFacts, false)
                                                    : window.canEditAgent && (detailActionBar.localStart
                                                        ? !window.startingAgent(window.detailKind) : window.detailFacts.installed === true))
                                                loading: window.startingAgent(window.detailKind)
                                                onClicked: window.openOverviewAgent(window.detailKind)
                                            }
                                            ActionButton {
                                                id: restartDshBtn
                                                objectName: "restartDshServer"
                                                text: "重启 DSH Server"
                                                visible: window.detailKind === "dsh"
                                                enabled: window.canEditAgent && !host.agentInstalling && !!window.detailFacts && window.detailFacts.installed === true
                                                onClicked: restartDshDialog.open()
                                            }
                                            ActionButton {
                                                id: detailEntryBtn
                                                objectName: "agentDetailEntry"
                                                text: "入口设置"
                                                visible: detailActionBar.hasEntryAction
                                                enabled: window.canEditAgent
                                                onClicked: window.showAgentEntry(window.detailFacts)
                                            }
                                        }
                                        RowLayout { visible: host.agentInstalling && host.agentInstallKind === window.detailKind; Layout.fillWidth: true
                                            Hint { text: window.installationStage(); Layout.fillWidth: true }
                                            ActionButton { text: "取消安装"; enabled: host.bridgeReady && host.agentInstallStage !== "cancelling" && host.agentInstallStage !== "restarting"; danger: true; onClicked: host.cancelInstall() }
                                        }
                                        // MULTI-ACCOUNT-DOCK-01: first-class inline multi-account grid directly above providers for Codex & Claude Code.
                                        ColumnLayout {
                                            id: providerAccountSection
                                            visible: window.detailProviderGroup === "codex" || window.detailProviderGroup === "claude"
                                            Layout.fillWidth: true; spacing: 10

                                            AccountSwitcherDock {
                                                id: providerAccountDock
                                                kind: window.detailProviderGroup
                                                title: "官方账号"
                                                accounts: window.detailProviderGroup === "codex" ? window.codexDockAccounts() : window.claudeDockAccounts()
                                                quotas: host.providerQuotas
                                                autoSwitchEnabled: host.autoSwitch.enabled === true
                                                canAdd: true
                                                canImportNative: window.detailProviderGroup === "codex" && !!(host.codexAccounts.nativeLogin && !host.codexAccounts.nativeLogin.savedAccountId)
                                                busy: !host.bridgeReady || host.accountSwitching || host.busy
                                                showRefresh: true
                                                addExpanded: window.detailProviderGroup === "codex"
                                                    ? (window.codexAddDrawerOpen || !!window.oauthPending.deviceCode)
                                                    : host.claudeLogin.inProgress === true
                                                onAccountSelected: function(accountId, isNative) {
                                                    host.selectAccount(window.detailProviderGroup, isNative ? "" : accountId)
                                                }
                                                onAutoSwitchToggled: function(enabled) { host.setAutoSwitchEnabled(enabled) }
                                                onPauseToggled: function(accountId, paused) { host.setAccountPaused(window.detailProviderGroup, accountId, paused) }
                                                onMoveOrderRequested: function(accountId, delta, currentIds) { host.moveAccountOrder(window.detailProviderGroup, accountId, delta, currentIds) }
                                                onAddRequested: {
                                                    if (window.detailProviderGroup === "codex") {
                                                        if (window.codexAddDrawerOpen || !!window.oauthPending.deviceCode) {
                                                            if (window.oauthPending.deviceCode) host.oauthAccount("cancel", window.oauthPending.deviceCode)
                                                            window.oauthPending = ({})
                                                            window.codexAddDrawerOpen = false
                                                        } else {
                                                            host.clearMessage()
                                                            window.codexAddDrawerOpen = true
                                                            host.oauthAccount("start")
                                                        }
                                                    } else if (window.detailProviderGroup === "claude") {
                                                        if (host.claudeLogin.inProgress === true) host.cancelClaudeLogin()
                                                        else host.startClaudeLogin()
                                                    }
                                                }
                                                onImportNativeRequested: host.oauthAccount("import")
                                                onRefreshRequested: host.loadAccounts(window.detailProviderGroup)
                                                onRenameRequested: function(accountId, currentLabel) {
                                                    window.openAccountRename(window.detailProviderGroup, accountId, currentLabel)
                                                }
                                                onReauthRequested: function(accountId) {
                                                    if (window.detailProviderGroup === "codex") {
                                                        host.clearMessage()
                                                        window.codexAddDrawerOpen = true
                                                        host.oauthAccount("start", accountId)
                                                    } else if (window.detailProviderGroup === "claude") {
                                                        host.startClaudeLogin(accountId)
                                                    }
                                                }
                                                onRemoveRequested: function(accountId, label) {
                                                    window.openAccountRemove(window.detailProviderGroup, accountId, label)
                                                }
                                                onQuotaRefreshRequested: function(providerId) {
                                                    if (providerId) host.querySubscription(providerId)
                                                }
                                            }

                                            // Inline recessed Codex device-code login drawer
                                            Item {
                                                id: codexInlineLoginDrawer
                                                objectName: "codexInlineLoginDrawer"
                                                visible: window.detailProviderGroup === "codex" && (window.codexAddDrawerOpen || !!window.oauthPending.deviceCode)
                                                Layout.fillWidth: true
                                                implicitHeight: codexLoginCol.implicitHeight + 24
                                                Surface {
                                                    anchors.fill: parent; anchors.margins: -8; margin: 8
                                                    cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.35
                                                }
                                                ColumnLayout {
                                                    id: codexLoginCol
                                                    anchors.left: parent.left; anchors.right: parent.right; anchors.verticalCenter: parent.verticalCenter
                                                    anchors.margins: 12; spacing: 10
                                                    RowLayout {
                                                        Layout.fillWidth: true; spacing: 10
                                                        visible: !!window.oauthPending.deviceCode
                                                        Label {
                                                            objectName: "codexInlineUserCode"
                                                            text: window.oauthPending.userCode || ""
                                                            font.pixelSize: 22; font.bold: true
                                                            font.family: Qt.platform.os === "osx" ? "Menlo" : "Consolas"
                                                            color: Theme.ink
                                                        }
                                                        Item { Layout.fillWidth: true }
                                                        ActionButton {
                                                            objectName: "codexCopyDeviceCode"
                                                            compact: true; symbol: "content_copy"; text: "复制代码"
                                                            onClicked: host.copyText(window.oauthPending.userCode || "")
                                                        }
                                                        ActionButton {
                                                            objectName: "codexOpenDeviceUrl"
                                                            primary: true; compact: true; symbol: "open_in_new"; text: "打开授权页"
                                                            onClicked: Qt.openUrlExternally(window.oauthPending.verificationUrl)
                                                        }
                                                        ActionButton {
                                                            objectName: "codexCancelDeviceLogin"
                                                            compact: true; text: "取消"
                                                            onClicked: {
                                                                if (window.oauthPending.deviceCode) host.oauthAccount("cancel", window.oauthPending.deviceCode)
                                                                window.oauthPending = ({})
                                                                window.codexAddDrawerOpen = false
                                                            }
                                                        }
                                                    }
                                                    RowLayout {
                                                        Layout.fillWidth: true; spacing: 10
                                                        visible: !window.oauthPending.deviceCode
                                                        StatusLabel { text: "正在获取设备登录码"; syncing: true; dotColor: Theme.agent("codex"); color: Theme.inkMuted; Layout.fillWidth: true }
                                                        ActionButton {
                                                            compact: true; text: "取消"
                                                            onClicked: window.codexAddDrawerOpen = false
                                                        }
                                                    }
                                                    Hint { visible: host.message.length > 0; text: host.message; Layout.fillWidth: true; color: Theme.danger }
                                                }
                                            }

                                            // Inline recessed Claude browser OAuth login drawer
                                            Item {
                                                id: claudeInlineLoginDrawer
                                                objectName: "claudeInlineLoginDrawer"
                                                visible: window.detailProviderGroup === "claude" && (host.claudeLogin.inProgress === true || !!host.claudeLogin.error)
                                                Layout.fillWidth: true
                                                implicitHeight: claudeLoginCol.implicitHeight + 24
                                                Surface {
                                                    anchors.fill: parent; anchors.margins: -8; margin: 8
                                                    cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.35
                                                }
                                                ColumnLayout {
                                                    id: claudeLoginCol
                                                    anchors.left: parent.left; anchors.right: parent.right; anchors.verticalCenter: parent.verticalCenter
                                                    anchors.margins: 12; spacing: 10
                                                    RowLayout {
                                                        Layout.fillWidth: true; spacing: 8
                                                        visible: host.claudeLogin.inProgress === true
                                                        StatusLabel {
                                                            text: host.claudeLogin.authorizationUrl ? "等待浏览器完成授权" : "正在启动 Claude 登录"
                                                            syncing: true; dotColor: Theme.agent("claude"); color: Theme.inkMuted
                                                            Layout.fillWidth: true
                                                        }
                                                        ActionButton {
                                                            objectName: "claudeOpenLoginUrl"
                                                            visible: !!host.claudeLogin.authorizationUrl
                                                            primary: true; compact: true; symbol: "open_in_new"; text: "打开登录页"
                                                            onClicked: Qt.openUrlExternally(host.claudeLogin.authorizationUrl)
                                                        }
                                                        ActionButton {
                                                            objectName: "claudeCopyLoginUrl"
                                                            visible: !!host.claudeLogin.authorizationUrl
                                                            compact: true; symbol: "content_copy"; text: "复制链接"
                                                            onClicked: host.copyText(host.claudeLogin.authorizationUrl)
                                                        }
                                                        ActionButton {
                                                            objectName: "claudeCancelLogin"
                                                            compact: true; text: "取消"
                                                            onClicked: host.cancelClaudeLogin()
                                                        }
                                                    }
                                                    RowLayout {
                                                        Layout.fillWidth: true; spacing: 8
                                                        visible: host.claudeLogin.inProgress !== true && !!host.claudeLogin.error
                                                        Hint { text: host.claudeLogin.error || ""; color: Theme.warning; Layout.fillWidth: true }
                                                        ActionButton { compact: true; text: "重试"; onClicked: host.startClaudeLogin(host.claudeLogin.targetId || "") }
                                                    }
                                                }
                                            }
                                        }

                                        // HOST-PROVIDER-INLINE-01: the Agent detail owns the whole provider catalog; there is no second-level page.
                                        ColumnLayout {
                                            id: providerSection
                                            objectName: "agentProviderSection"
                                            visible: !!window.detailProviderGroup; Layout.fillWidth: true; spacing: 8
                                            readonly property var rows: host.providerKind === window.detailProviderGroup ? window.visibleProviders : []
                                            readonly property int total: host.providerKind === window.detailProviderGroup ? window.unmanagedProviders.length : 0
                                            RowLayout {
                                                Layout.fillWidth: true; spacing: 8
                                                Heading { text: (window.detailProviderGroup === "codex" || window.detailProviderGroup === "claude") ? "API 供应商" : "供应商" }
                                                Label {
                                                    objectName: "agentProviderCount"
                                                    Layout.fillWidth: true; elide: Text.ElideRight
                                                    text: window.activity.kind === "provider" ? window.activityText
                                                        : providerSection.total === 0 ? "" : providerSearch.text.trim() ? providerSection.rows.length + " / " + providerSection.total : providerSection.total + " 个配置"
                                                    font.pixelSize: Theme.caption; color: Theme.inkFaint
                                                }
                                                RowToolButton { objectName: "refreshAgentProviders"; symbol: "refresh"; label: "刷新供应商"; enabled: window.canEditProviders; onClicked: host.loadProviders(window.detailProviderGroup) }
                                            }
                                            Field {
                                                id: providerSearch
                                                objectName: "providerSearch"
                                                visible: providerSection.total > 5 || text.length > 0
                                                marksProviderDirty: false
                                                Layout.fillWidth: true; implicitHeight: Theme.controlHeight
                                                placeholderText: "搜索名称、标识、备注或网站"; Accessible.name: "搜索供应商"
                                            }
                                            Item {
                                                Layout.fillWidth: true
                                                implicitHeight: inlineProviderColumn.implicitHeight + 12
                                                Surface {
                                                    anchors.fill: parent; anchors.margins: -8; margin: 8
                                                    cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.35
                                                }
                                                ColumnLayout {
                                                    id: inlineProviderColumn
                                                    x: 6; y: 6; width: parent.width - 12; spacing: 2
                                                    // HOST-PROVIDER-DRAG-01: reorder within this list. Hit-test the
                                                    // pointer itself, not a delayed Qt drag item with an offset hotspot.
                                                    objectName: "inlineProviderRows"
                                                    property string dragTarget: ""
                                                    function providerAt(item, x, y) {
                                                        const viewport = scroll.contentItem
                                                        const point = item.mapToItem(viewport, x, y)
                                                        if (!viewport.contains(point)) return ""
                                                        for (let i = 0; i < inlineProviderRows.count; ++i) {
                                                            const row = inlineProviderRows.itemAt(i)
                                                            if (row && row.visible && row.contains(item.mapToItem(row, x, y))) return row.modelData.id
                                                        }
                                                        return ""
                                                    }
                                                    Hint {
                                                        visible: providerSection.rows.length === 0
                                                        text: providerSection.total > 0 ? "没有匹配的供应商" : host.providerKind !== window.detailProviderGroup || window.activityKinds.indexOf("providerList") >= 0 ? "正在读取供应商" : "没有可用供应商"
                                                        Layout.margins: 8
                                                    }
                                                    Repeater {
                                                        id: inlineProviderRows
                                                        model: providerSection.rows
                                                        delegate: Item {
                                                            id: providerRow
                                                            objectName: "providerRow-" + modelData.id
                                                            required property var modelData
                                                            required property int index
                                                            readonly property bool additive: modelData.mode === "additive"
                                                            readonly property bool multi: ProviderFlow.isNative(window.detailProviderGroup)
                                                            readonly property bool engaged: providerHover.hovered || activeFocus || window.previewProviderId === modelData.id
                                                            readonly property bool checking: host.checkingProviderIds.indexOf(modelData.id) >= 0
                                                            readonly property var quota: host.providerQuotas[window.detailProviderGroup + ":" + modelData.id] || null
                                                            Layout.fillWidth: true
                                                            implicitHeight: providerRowContent.implicitHeight + 16
                                                            z: dragMouse.reordering ? 1 : 0
                                                            activeFocusOnTab: true
                                                            Accessible.role: Accessible.ListItem; Accessible.name: modelData.name + (modelData.enabled ? "，使用中" : "")
                                                            Accessible.onPressAction: window.previewProviderId = modelData.id
                                                            Keys.onReturnPressed: window.askProvider(modelData)
                                                            Rectangle {
                                                                anchors.fill: parent; radius: Theme.radiusSm
                                                                color: providerRow.engaged ? Theme.surfaceTop : providerRow.modelData.enabled && !providerRow.additive ? Theme.surfaceLift : "transparent"
                                                                border.width: inlineProviderColumn.dragTarget === providerRow.modelData.id ? 2 : providerRow.activeFocus ? 1 : 0
                                                                border.color: Theme.accent
                                                            }
                                                            HoverHandler { id: providerHover }
                                                            TapHandler { onTapped: window.previewProviderId = providerRow.modelData.id; onDoubleTapped: window.askProvider(providerRow.modelData) }
                                                            TapHandler { acceptedButtons: Qt.RightButton; onTapped: providerMenu.showFor(providerRow, null) }
                                                            ColumnLayout {
                                                                id: providerRowContent
                                                                x: 6; y: 8; width: parent.width - 10; spacing: 4
                                                                RowLayout {
                                                                    Layout.fillWidth: true; spacing: 4
                                                                    Item {
                                                                        Layout.preferredWidth: 22; Layout.preferredHeight: 36
                                                                        Label { anchors.centerIn: parent; visible: providerRow.modelData.enabled && !providerDrag.visible; text: "▸"; color: Theme.agent(window.detailKind); Accessible.ignored: true }
                                                                        Rectangle { anchors.centerIn: parent; visible: !providerRow.modelData.enabled && !providerDrag.visible; width: 6; height: 6; radius: 3; color: Theme.hairline }
                                                                        SymbolIcon {
                                                                            id: providerDrag
                                                                            objectName: "providerDragHandle-" + providerRow.modelData.id
                                                                            anchors.centerIn: parent; width: Theme.iconSm; height: Theme.iconSm
                                                                            visible: window.canReorderProviders && (providerRow.engaged || dragMouse.pressed)
                                                                            name: "more_horiz"; rotation: 90; color: Theme.inkMuted
                                                                            transform: Translate { y: dragMouse.reordering ? dragMouse.offsetY : 0 }
                                                                        }
                                                                        MouseArea {
                                                                            id: dragMouse
                                                                            objectName: "providerDragArea-" + providerRow.modelData.id
                                                                            anchors.fill: parent; enabled: window.canReorderProviders; preventStealing: true
                                                                            cursorShape: reordering ? Qt.ClosedHandCursor : Qt.OpenHandCursor
                                                                            property real pressY: 0
                                                                            property real offsetY: 0
                                                                            property bool reordering: false
                                                                            function resetDrag() {
                                                                                reordering = false
                                                                                offsetY = 0
                                                                                inlineProviderColumn.dragTarget = ""
                                                                                window.draggedProviderId = ""
                                                                            }
                                                                            onPressed: function(mouse) {
                                                                                pressY = mouse.y
                                                                                window.draggedProviderId = providerRow.modelData.id
                                                                            }
                                                                            onPositionChanged: function(mouse) {
                                                                                if (!pressed) return
                                                                                offsetY = mouse.y - pressY
                                                                                if (Math.abs(offsetY) >= Qt.styleHints.startDragDistance) reordering = true
                                                                                if (!reordering) return
                                                                                const target = inlineProviderColumn.providerAt(dragMouse, mouse.x, mouse.y)
                                                                                inlineProviderColumn.dragTarget = target !== providerRow.modelData.id ? target : ""
                                                                            }
                                                                            onReleased: function(mouse) {
                                                                                const source = providerRow.modelData.id
                                                                                const moved = reordering || Math.abs(mouse.y - pressY) >= Qt.styleHints.startDragDistance
                                                                                const target = moved && window.canReorderProviders
                                                                                    ? inlineProviderColumn.providerAt(dragMouse, mouse.x, mouse.y) : ""
                                                                                resetDrag()
                                                                                if (target) window.moveProvider(source, target)
                                                                            }
                                                                            onCanceled: resetDrag()
                                                                        }
                                                                    }
                                                                    ColumnLayout {
                                                                        Layout.fillWidth: true; Layout.preferredWidth: 1; spacing: 1
                                                                        Label { objectName: "providerName-" + providerRow.modelData.id; text: providerRow.modelData.name; color: Theme.ink; font.weight: providerRow.modelData.enabled ? Font.DemiBold : Font.Normal; elide: Text.ElideRight; Layout.fillWidth: true }
                                                                        Label {
                                                                            text: (providerRow.modelData.globalDefault && !providerRow.multi ? "全局默认 · " : "") + window.providerSubtitle(providerRow.modelData)
                                                                            textFormat: Text.PlainText
                                                                            color: Theme.inkMuted; font.pixelSize: Theme.caption; elide: Text.ElideRight; maximumLineCount: 1; Layout.fillWidth: true
                                                                            HoverHandler { id: providerNoteHover }
                                                                            ToolTip.visible: providerNoteHover.hovered && truncated; ToolTip.text: text; ToolTip.delay: 500
                                                                        }
                                                                    }
                                                                    // One fixed slot: hovering swaps its content without re-eliding the name.
                                                                    Item {
                                                                        id: providerSlot
                                                                        readonly property bool offersAction: providerRow.engaged && (!providerRow.modelData.enabled || (providerRow.multi ? providerRow.modelData.canSetDefault === true : providerRow.additive))
                                                                        Layout.preferredWidth: providerRow.multi ? 88 : 68; Layout.preferredHeight: 34; Layout.leftMargin: 4
                                                                        Label {
                                                                            anchors.right: parent.right; anchors.rightMargin: 6; anchors.verticalCenter: parent.verticalCenter
                                                                            visible: !providerSlot.offersAction
                                                                            text: providerRow.checking ? "检测中" : !providerRow.modelData.enabled ? "" : providerRow.multi && providerRow.modelData.globalDefault ? "默认" : providerRow.additive ? "已启用" : "使用中"
                                                                            color: providerRow.checking ? Theme.inkMuted : Theme.success; font.pixelSize: Theme.caption; font.weight: Font.DemiBold
                                                                        }
                                                                        ActionButton {
                                                                            objectName: "providerSwitch-" + providerRow.modelData.id
                                                                            anchors.fill: parent
                                                                            implicitHeight: 34
                                                                            compact: true
                                                                            pill: true
                                                                            font.pixelSize: Theme.caption
                                                                            visible: providerSlot.offersAction
                                                                            text: providerRow.modelData.enabled ? (providerRow.multi ? "设为默认" : "移出") : providerRow.additive ? "启用" : "切换"
                                                                            primary: !providerRow.modelData.enabled || providerRow.multi
                                                                            enabled: window.canEditProviders; loading: providerRow.checking
                                                                            onClicked: window.askProvider(providerRow.modelData)
                                                                        }
                                                                    }
                                                                    RowToolButton { objectName: "providerEdit-" + providerRow.modelData.id; symbol: "edit"; label: "编辑"; Accessible.name: "编辑 " + providerRow.modelData.name; enabled: window.canEditProviders && providerRow.modelData.readOnly !== true; onClicked: host.editProvider(providerRow.modelData.id) }
                                                                    RowToolButton { id: providerMore; objectName: "providerMore-" + providerRow.modelData.id; symbol: "more_horiz"; label: "更多"; Accessible.name: providerRow.modelData.name + " 更多操作"; onClicked: providerMenu.showFor(providerRow, providerMore) }
                                                                }
                                                                RowLayout {
                                                                    visible: providerRow.modelData.enabled && (providerRow.quota !== null || providerRow.modelData.subscriptionSupported === true)
                                                                    Layout.fillWidth: true; Layout.leftMargin: 26; spacing: 10
                                                                    Label { visible: providerRow.quota === null; text: "配额"; color: Theme.inkMuted; font.pixelSize: Theme.caption; Layout.fillWidth: true }
                                                                    QuotaMeter { label: "5 小时"; remaining: providerRow.quota ? providerRow.quota.fiveHour : undefined; Layout.fillWidth: true }
                                                                    QuotaMeter { label: "7 天"; remaining: providerRow.quota ? providerRow.quota.sevenDay : undefined; Layout.fillWidth: true }
                                                                    RowToolButton {
                                                                        objectName: "providerQuotaRefresh-" + providerRow.modelData.id
                                                                        Layout.preferredHeight: 28
                                                                        symbol: "refresh"; label: "刷新配额"
                                                                        visible: providerRow.modelData.enabled && providerRow.modelData.subscriptionSupported === true
                                                                        enabled: window.canEditProviders
                                                                        onClicked: host.querySubscription(providerRow.modelData.id)
                                                                    }
                                                                }
                                                            }
                                                        }
                                                    }
                                                    Rectangle { visible: providerSection.rows.length > 0; Layout.fillWidth: true; Layout.leftMargin: 10; Layout.rightMargin: 10; Layout.topMargin: 2; Layout.bottomMargin: 2; implicitHeight: 1; color: Theme.hairline }
                                                    RowLayout {
                                                        Layout.fillWidth: true; spacing: 2
                                                        RowTextButton { objectName: "addAgentProvider"; text: "添加供应商"; symbol: "add"; Layout.fillWidth: true; enabled: window.canEditProviders; onClicked: host.editProvider("") }
                                                        RowTextButton { objectName: "codexProviderAccounts"; text: "账号管理"; visible: window.detailProviderGroup === "codex"; enabled: window.canEditProviders; onClicked: { host.clearMessage(); host.oauthAccount("list"); oauthDialog.open() } }
                                                        RowTextButton { objectName: "codexProviderPreferences"; text: "通用配置"; visible: window.detailProviderGroup === "codex"; enabled: window.canEditProviders; onClicked: host.loadCodexPreferences() }
                                                    }
                                                }
                                            }
                                            // Shared by every row: list refreshes rebuild the delegates and must not act on a stale position.
                                            Menu {
                                                id: providerMenu
                                                objectName: "providerMenu"
                                                property string providerId: ""
                                                readonly property int rowIndex: window.visibleProviders.findIndex(row => row.id === providerId)
                                                readonly property var row: rowIndex >= 0 ? window.visibleProviders[rowIndex] : ({})
                                                readonly property bool actionable: window.canEditProviders && rowIndex >= 0
                                                function showFor(item, anchor) {
                                                    providerId = item.modelData.id; window.previewProviderId = providerId
                                                    if (anchor) popup(anchor, anchor.width - width, anchor.height); else popup()
                                                }
                                                padding: 6
                                                background: Surface { implicitWidth: 168; anchors.fill: parent; anchors.margins: -16; margin: 16; cornerRadius: Theme.radiusMd; surface: Theme.surfaceBase; shadowScale: 0.8 }
                                                SoftMenuItem { objectName: "providerMenuDefault"; text: "设为默认"; visible: providerMenu.row.canSetDefault === true; enabled: providerMenu.actionable; onTriggered: host.setDefaultProvider(providerMenu.providerId) }
                                                SoftMenuItem { objectName: "providerMenuCopy"; text: "复制"; enabled: providerMenu.actionable; onTriggered: host.copyProvider(providerMenu.providerId) }
                                                SoftMenuItem { objectName: "providerMenuCheck"; text: "检测连通"; visible: providerMenu.row.category !== "official"; enabled: providerMenu.actionable && host.checkingProviderIds.indexOf(providerMenu.providerId) < 0; onTriggered: host.checkProvider(providerMenu.providerId) }
                                                SoftMenuItem { objectName: "providerMenuUp"; text: "上移"; enabled: window.canReorderProviders && providerMenu.rowIndex > 0; onTriggered: window.moveProvider(providerMenu.providerId, window.visibleProviders[providerMenu.rowIndex - 1].id) }
                                                SoftMenuItem { objectName: "providerMenuDown"; text: "下移"; enabled: window.canReorderProviders && providerMenu.rowIndex >= 0 && providerMenu.rowIndex + 1 < window.visibleProviders.length; onTriggered: window.moveProvider(providerMenu.providerId, window.visibleProviders[providerMenu.rowIndex + 1].id) }
                                                SoftMenuItem { objectName: "providerMenuRemove"; text: "移出"; visible: ProviderFlow.isNative(window.detailProviderGroup) && providerMenu.row.enabled === true; enabled: providerMenu.actionable && providerMenu.row.readOnly !== true; onTriggered: { window.removeProviderId = providerMenu.providerId; removeProviderDialog.open() } }
                                                SoftMenuItem { objectName: "providerMenuDelete"; text: "删除"; danger: true; enabled: providerMenu.actionable && providerMenu.row.readOnly !== true && (!providerMenu.row.enabled || providerMenu.row.mode === "additive"); onTriggered: { window.deleteProviderId = providerMenu.providerId; deleteProviderDialog.open() } }
                                            }
                                        }
                                        ColumnLayout {
                                            objectName: "agentRunningSessions"
                                            visible: window.detailSessions.total > 0; Layout.fillWidth: true; spacing: 8
                                            Heading { text: "运行中（" + window.detailSessions.total + "）" }
                                            Item {
                                                Layout.fillWidth: true
                                                implicitHeight: sessionListColumn.implicitHeight + 20
                                                Surface {
                                                    anchors.fill: parent; anchors.margins: -6; margin: 6
                                                    cornerRadius: Theme.radiusSm; inset: true; shadowScale: 0.35
                                                }
                                                ColumnLayout {
                                                    id: sessionListColumn
                                                    x: 12; y: 10; width: parent.width - 24; spacing: 6
                                                    Repeater {
                                                        model: window.detailSessions.sessions || []
                                                        delegate: StatusLabel {
                                                            required property string modelData
                                                            required property int index
                                                            objectName: "agentRunningSession-" + index
                                                            Layout.fillWidth: true; Layout.preferredWidth: 1
                                                            text: modelData; dotColor: Theme.success
                                                            ToolTip.visible: sessionHover.hovered && statusTruncated
                                                            ToolTip.text: text
                                                            ToolTip.delay: 500
                                                            HoverHandler { id: sessionHover }
                                                        }
                                                    }
                                                    Hint { visible: window.detailSessions.total > (window.detailSessions.sessions || []).length; text: "另外 " + (window.detailSessions.total - (window.detailSessions.sessions || []).length) + " 个" }
                                                }
                                            }
                                        }
                                        ColumnLayout {
                                            id: agentIntegrationSection
                                            objectName: "agentIntegrationSection"
                                            readonly property bool hasContent:
                                                ["codex", "codexDesktop", "claude", "dsh", "dshDesktop", "opencode", "agyDesktop"].includes(window.detailKind)
                                                || window.detailKind === "geminiWeb"
                                                || (window.detailKind === "pi" && (Qt.platform.os === "osx" || ["installed", "available", "foreign"].includes(window.piAgent().terminalCommand)))
                                                || (window.detailKind === "kimiCode" && host.kimiCodeAvailable)
                                                || (window.detailKind === "kimiCodeDesktop" && host.kimiDesktopSupported)
                                                || (window.detailKind === "openclaw" && host.bridgeReady && !!host.openClaw.source)
                                                || (window.detailKind === "hermes" && host.bridgeReady && !!host.hermesRemote.source)
                                            visible: hasContent
                                            Layout.fillWidth: true; spacing: 12
                                            Heading { text: "接入" }
                                            // HOST-DESKTOP-STATUS-01: keep desktop-agent state and its reason on the Agent page, not diagnostics.
                                            RowLayout {
                                                objectName: "codexDesktopIntegrationStatusRow"
                                                visible: window.detailKind === "codexDesktop"
                                                Layout.fillWidth: true; spacing: 8
                                                Label { text: "桌面接入"; color: Theme.inkMuted; Layout.fillWidth: true }
                                                Label { objectName: "codexDesktopIntegrationStatus"; text: window.codexDesktopLabel(); color: window.codexDesktopColor() }
                                            }
                                            Hint {
                                                objectName: "codexDesktopIntegrationReason"
                                                visible: window.detailKind === "codexDesktop" && text.length > 0
                                                text: window.codexDesktopReason()
                                                Layout.fillWidth: true
                                            }
                                            RowLayout {
                                                objectName: "dshDesktopIntegrationStatusRow"
                                                visible: window.detailKind === "dshDesktop"
                                                Layout.fillWidth: true; spacing: 8
                                                Label { text: "桌面接入"; color: Theme.inkMuted; Layout.fillWidth: true }
                                                Label { objectName: "dshDesktopIntegrationStatus"; text: window.dshDesktopLabel(); color: window.dshDesktopColor() }
                                            }
                                            Hint {
                                                objectName: "dshDesktopIntegrationReason"
                                                visible: window.detailKind === "dshDesktop" && text.length > 0
                                                text: window.dshDesktopReason()
                                                Layout.fillWidth: true
                                            }
                                            RowLayout {
                                                objectName: "geminiWebIntegrationStatusRow"
                                                visible: window.detailKind === "geminiWeb"
                                                Layout.fillWidth: true; spacing: 8
                                                Label { text: "浏览器桥接"; color: Theme.inkMuted; Layout.fillWidth: true }
                                                Label { objectName: "geminiWebIntegrationStatus"; text: window.geminiWebLabel(); color: window.geminiWebColor() }
                                            }
                                            Hint {
                                                objectName: "geminiWebIntegrationReason"
                                                visible: window.detailKind === "geminiWeb" && text.length > 0
                                                text: window.geminiWebReason()
                                                Layout.fillWidth: true
                                            }
                                            Flow {
                                                objectName: "geminiWebIntegrationActions"
                                                visible: window.detailKind === "geminiWeb" && host.desiredRunning && !!(host.geminiWeb && host.geminiWeb.extensionPath)
                                                Layout.fillWidth: true; spacing: 8
                                                ActionButton {
                                                    objectName: "geminiWebUpdateExtensionButton"
                                                    visible: window.geminiWebExtensionOutdated()
                                                    text: "更新扩展"
                                                    symbol: "refresh"
                                                    primary: true
                                                    enabled: host.bridgeReady && host.desiredRunning && !!(host.geminiWeb && host.geminiWeb.extensionPath)
                                                    onClicked: host.updateGeminiWebExtension(window.effectiveGeminiWebBrowserKind())
                                                }
                                                ActionButton {
                                                    objectName: "geminiWebOpenWizardButton"
                                                    visible: !window.geminiWebExtensionOnline()
                                                    text: "连接向导"
                                                    primary: !window.geminiWebExtensionOutdated()
                                                    enabled: host.bridgeReady && host.desiredRunning && !!(host.geminiWeb && host.geminiWeb.extensionPath)
                                                    onClicked: window.openGeminiWebSetupDialog()
                                                }
                                                ActionButton {
                                                    objectName: "geminiWebRevealFolderButton"
                                                    text: "定位扩展文件夹"
                                                    symbol: "folder"
                                                    onClicked: host.openGeminiWebExtensionFolder()
                                                }
                                                ActionButton {
                                                    objectName: "geminiWebCopyFolderPathButton"
                                                    visible: !window.geminiWebExtensionOnline()
                                                    text: "复制文件夹路径"
                                                    symbol: "content_copy"
                                                    onClicked: host.copyGeminiWebExtensionPath()
                                                }
                                            }
                                            ColumnLayout {
                                                visible: window.detailKind === "geminiWeb"
                                                Layout.fillWidth: true
                                                Layout.topMargin: 4
                                                spacing: 14
                                                Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline }
                                                GeminiWebGuidePanel {
                                                    id: geminiWebInlineGuide
                                                    objectName: "geminiWebGuideCard"
                                                    Layout.fillWidth: true
                                                    inDialog: false
                                                    showHeader: true
                                                }
                                            }
                                            RowLayout {
                                                objectName: "agyDesktopIntegrationStatusRow"
                                                visible: window.detailKind === "agyDesktop"
                                                Layout.fillWidth: true; spacing: 8
                                                Label { text: "桌面接入"; color: Theme.inkMuted; Layout.fillWidth: true }
                                                Label { objectName: "agyDesktopIntegrationStatus"; text: window.agyDesktopLabel(); color: window.agyDesktopColor() }
                                            }
                                            Hint {
                                                objectName: "agyDesktopIntegrationReason"
                                                visible: window.detailKind === "agyDesktop" && text.length > 0
                                                text: window.agyDesktopReason()
                                                Layout.fillWidth: true
                                            }
                                            Hint {
                                                visible: window.detailKind === "agyDesktop"
                                                text: "Orbis 自动安装并维护全局插件 orbis-agy-desktop（Sidecar + Hooks），同步本机桌面会话、工具审批、问答卡片与队列消息。"
                                                Layout.fillWidth: true
                                            }
                                            RowLayout {
                                                visible: window.detailKind === "opencode"
                                                Layout.fillWidth: true; spacing: 8
                                                Label { text: "共享服务"; color: Theme.inkMuted; Layout.fillWidth: true }
                                                Label { text: window.backendFor("opencode")?.ready === true ? "已连接" : "等待接入"; color: window.backendFor("opencode")?.ready === true ? Theme.success : Theme.inkMuted }
                                            }
                                            ColumnLayout {
                                                visible: window.detailKind === "opencode" && host.openCodeTuiTabsSupported
                                                Layout.fillWidth: true; spacing: 8
                                                RowLayout {
                                                    Layout.fillWidth: true; spacing: 8
                                                    Label { text: "会话栏同步"; color: Theme.inkMuted; Layout.fillWidth: true }
                                                    ActionButton {
                                                        objectName: "openCodeTuiTabsAction"
                                                        text: host.openCodeTuiTabsEnabled ? "停用会话栏同步" : "启用会话栏同步"
                                                        enabled: host.bridgeReady && !host.busy && (host.openCodeTuiTabsEnabled || window.agentEnabled("opencode"))
                                                        onClicked: host.setOpenCodeTuiTabs(!host.openCodeTuiTabsEnabled)
                                                    }
                                                }
                                                Hint {
                                                    Layout.fillWidth: true
                                                    text: "将 App 新建的会话加入已连接同一服务且支持会话栏 API 的 OpenCode 会话栏，并显示原生运行状态。不会打开新窗口或切换当前标签。"
                                                }
                                            }
                                            SoftSwitch {
                                                id: codexSwitch
                                                objectName: "codexPrestartSwitch"
                                                visible: window.detailKind === "codex"
                                                enabled: host.bridgeReady && !host.busy
                                                marksProviderDirty: false
                                                checked: host.codexEnabled
                                                text: "启动 Host 时预启动 Codex 终端后端"
                                                onToggled: if (checked !== host.codexEnabled) window.applyAgentSettings({codex: checked})
                                            }
                                            RowLayout {
                                                visible: window.detailKind === "codex" && host.agents.some(a => a.kind === "codex" && a.terminalNeedsElevation === true)
                                                Layout.fillWidth: true; spacing: 12
                                                Hint { text: "系统 PATH 里其他 codex 抢先于 Orbis，终端接入无法生效"; Layout.fillWidth: true; color: Theme.warning }
                                                ActionButton { text: "修复终端接入"; primary: true; enabled: host.bridgeReady && !host.busy; onClicked: host.enableCodexTerminal() }
                                            }
                                            SoftSwitch {
                                                id: dshSwitch
                                                objectName: "dshPrestartSwitch"
                                                visible: window.detailKind === "dsh"
                                                enabled: host.bridgeReady && !host.busy
                                                marksProviderDirty: false
                                                checked: host.dshEnabled
                                                text: "启动 Host 时预启动 DeepSeek Harness"
                                                onToggled: if (checked !== host.dshEnabled) window.applyAgentSettings({dsh: checked})
                                            }
                                            ColumnLayout {
                                                visible: window.detailKind === "dsh"
                                                Layout.fillWidth: true; spacing: 8
                                                Label { text: "DeepSeek Web 启动链接（可选）"; color: Theme.inkMuted }
                                                RowLayout {
                                                    Layout.fillWidth: true; spacing: 8
                                                    Field {
                                                        id: dshWebUrlField
                                                        objectName: "dshWebUrlField"
                                                        Layout.fillWidth: true
                                                        enabled: host.bridgeReady && !host.busy
                                                        marksProviderDirty: false
                                                        echoMode: TextInput.PasswordEchoOnEdit
                                                        placeholderText: "http://127.0.0.1:3080/?token=..."
                                                        Accessible.name: "DeepSeek Web 启动链接"
                                                        Component.onCompleted: text = host.dshWebUrl
                                                        Connections { target: host; function onChanged() { if (!dshWebUrlField.activeFocus) dshWebUrlField.text = host.dshWebUrl } }
                                                    }
                                                    ActionButton {
                                                        objectName: "applyDshWebUrl"
                                                        text: host.desiredRunning ? "应用并重新连接" : "保存链接"
                                                        primary: true
                                                        enabled: host.bridgeReady && !host.busy && dshWebUrlField.text.trim() !== host.dshWebUrl
                                                        onClicked: window.applyAgentSettings({dshUrl: dshWebUrlField.text})
                                                    }
                                                }
                                            }
                                            RowLayout {
                                                visible: window.detailKind === "kimiCode" && host.kimiCodeAvailable
                                                Layout.fillWidth: true; spacing: 8
                                                Label { text: "Web"; color: Theme.inkMuted; Layout.fillWidth: true }
                                                Hint { objectName: "kimiCodeStatus"; text: window.kimiStatusText("kimiCode") }
                                            }
                                            RowLayout {
                                                visible: window.detailKind === "kimiCodeDesktop" && host.kimiDesktopSupported
                                                Layout.fillWidth: true; spacing: 8
                                                Label { text: "Desktop"; color: Theme.inkMuted; Layout.fillWidth: true }
                                                Hint { objectName: "kimiCodeDesktopStatus"; text: window.kimiStatusText("kimiCodeDesktop") }
                                            }
                                            RowLayout {
                                                visible: Qt.platform.os === "osx" && window.detailKind === "pi"
                                                Layout.fillWidth: true; spacing: 8
                                                onVisibleChanged: if (!visible) piInfoBtn.expanded = false
                                                SoftSwitch {
                                                    id: piIntegrationSwitch
                                                    objectName: "piIntegrationSwitch"
                                                    Layout.fillWidth: true
                                                    enabled: host.bridgeReady && !host.busy
                                                    marksProviderDirty: false
                                                    checked: host.piIntegrationEnabled
                                                    text: "让终端里运行的 Pi 连接 Orbis"
                                                    onToggled: if (checked !== host.piIntegrationEnabled) window.applyAgentSettings({piIntegration: checked})
                                                }
                                                InfoHintButton {
                                                    id: piInfoBtn
                                                    objectName: "piIntegrationInfo"
                                                    Accessible.name: "Pi 接入说明"
                                                }
                                            }
                                            Hint {
                                                visible: Qt.platform.os === "osx" && window.detailKind === "pi" && piInfoBtn.expanded
                                                text: "开启后终端里的 Pi 重启即可连上 Orbis；卸载 Host 前请先关闭。"
                                                Layout.fillWidth: true
                                            }
                                            RowLayout {
                                                objectName: "piCommandRow"
                                                visible: window.detailKind === "pi" && ["installed", "available", "foreign"].includes(window.piAgent().terminalCommand)
                                                Layout.fillWidth: true; spacing: 12
                                                Hint { text: "终端命令 pi：" + (window.piAgent().terminalCommandDetail || ""); Layout.fillWidth: true }
                                                ActionButton {
                                                    visible: Qt.platform.os === "osx" && (window.piAgent().terminalCommand === "available" || window.piAgent().terminalCommand === "installed")
                                                    text: window.piAgent().terminalCommand === "installed" ? "移除 pi 命令" : "安装 pi 命令"
                                                    primary: window.piAgent().terminalCommand === "available"
                                                    enabled: host.bridgeReady && !host.busy
                                                    onClicked: host.piCommand(window.piAgent().terminalCommand === "installed" ? "remove" : "install")
                                                }
                                            }
                                            RowLayout {
                                                visible: window.detailKind === "claude"
                                                Layout.fillWidth: true; spacing: 8
                                                onVisibleChanged: if (!visible) claudeInfoBtn.expanded = false
                                                SoftSwitch {
                                                    id: claudeIntegrationSwitch
                                                    objectName: "claudeIntegrationSwitch"
                                                    Layout.fillWidth: true
                                                    enabled: host.bridgeReady && !host.busy
                                                    marksProviderDirty: false
                                                    checked: host.claudeIntegrationEnabled
                                                    text: "让终端里运行的 Claude Code 连接 Orbis"
                                                    onToggled: if (checked !== host.claudeIntegrationEnabled) window.applyAgentSettings({claudeIntegration: checked})
                                                }
                                                InfoHintButton {
                                                    id: claudeInfoBtn
                                                    objectName: "claudeIntegrationInfo"
                                                    Accessible.name: "Claude Code 接入说明"
                                                }
                                            }
                                            Hint {
                                                visible: window.detailKind === "claude" && claudeInfoBtn.expanded
                                                text: "开启后自动安装插件（关闭即卸载），运行中的 Claude Code 执行 /reload-plugins 或重启即可连接（需 2.1.287+ 及 node）。"
                                                Layout.fillWidth: true
                                            }
                                            // OPENCLAW-04/05: explicit local/remote mode; the mode, not the typed address, selects the connection.
                                            ColumnLayout {
                                                id: openClawCard
                                                objectName: "openClawCard"
                                                Layout.fillWidth: true; spacing: 12
                                                visible: host.bridgeReady && !!host.openClaw.source && window.detailKind === "openclaw"
                                                readonly property bool editable: host.openClaw.source === "file"
                                                readonly property string savedUrl: host.openClaw.url || ""
                                                readonly property string savedMode: savedUrl && !/^ws:\/\/(127\.0\.0\.1|\[::1\])(:\d+)?\/?$/.test(savedUrl) ? "remote" : "local"
                                                readonly property string savedPort: { var m = /:(\d+)\/?$/.exec(savedUrl); return savedMode === "local" && savedUrl ? (m ? m[1] : "80") : "18789" }
                                                readonly property string localAddress: savedUrl.indexOf("ws://[::1]") === 0 ? "[::1]" : "127.0.0.1"
                                                readonly property string savedAccess: host.openClaw.access || "auto"
                                                readonly property string savedAuth: host.openClaw.auth || "token"
                                                readonly property bool hasSavedSecret: savedAuth === "password" ? !!host.openClaw.hasPassword : !!host.openClaw.hasToken
                                                readonly property var accessIds: ["auto", "sessions", "admin"]
                                                property string mode: "local"
                                                property string access: "auto"
                                                property string auth: "token"
                                                property bool clearToken: false
                                                readonly property string remoteUrl: { var t = clawUrl.text.trim(); return t && t.indexOf("://") < 0 ? "wss://" + t : t }
                                                readonly property string endpoint: mode === "local"
                                                    ? "ws://" + localAddress + (Number(clawPort.text) === 80 ? "" : ":" + Number(clawPort.text)) : remoteUrl
                                                readonly property bool remoteInsecure: remoteUrl.length > 0 && !/^wss:\/\//i.test(remoteUrl)
                                                readonly property bool valid: mode === "local"
                                                    ? /^\d{1,5}$/.test(clawPort.text.trim()) && Number(clawPort.text) >= 1 && Number(clawPort.text) <= 65535
                                                    : remoteUrl.length > 0 && !remoteInsecure
                                                readonly property bool dirty: endpoint !== savedUrl || access !== savedAccess || auth !== savedAuth || clawToken.text.length > 0 || clearToken
                                                readonly property string credentialLabel: auth === "password" ? "密码" : "令牌"
                                                readonly property bool sameCredential: endpoint === savedUrl && auth === savedAuth && hasSavedSecret
                                                function reset() {
                                                    mode = savedMode
                                                    access = savedAccess
                                                    auth = savedAuth
                                                    clearToken = false
                                                    clawPort.text = savedPort
                                                    clawUrl.text = savedMode === "remote" ? savedUrl : ""
                                                    clawToken.clear()
                                                }
                                                function endpointEdited() {
                                                    access = endpoint === savedUrl ? savedAccess : "auto"
                                                    auth = endpoint === savedUrl ? savedAuth : "token"
                                                    clearToken = false
                                                    clawToken.clear()
                                                }
                                                function save() {
                                                    host.saveOpenClaw(endpoint, clawToken.text, access, clearToken, auth)
                                                    clawToken.clear()
                                                }
                                                onVisibleChanged: { reset(); if (!visible) { openClawInfoBtn.expanded = false; openClawAccessInfo.expanded = false } }
                                                Component.onCompleted: reset()
                                                Connections { target: host; function onOpenClawChanged() { openClawCard.reset() } }
                                                RowLayout {
                                                    Layout.fillWidth: true; spacing: 8
                                                    Label { text: "连接方式"; color: Theme.inkMuted; Layout.fillWidth: true }
                                                    Hint {
                                                        objectName: "openClawState"
                                                        text: window.openClawConnectionState(openClawCard.savedMode === "remote" ? "远程已连接" : "本机已连接")
                                                        color: host.openClaw.invalid || !host.openClaw.url ? Theme.warning : window.openClawReady ? Theme.success : Theme.inkMuted
                                                    }
                                                    InfoHintButton {
                                                        id: openClawInfoBtn
                                                        objectName: "openClawInfo"
                                                        Accessible.name: "OpenClaw 连接方式说明"
                                                    }
                                                }
                                                Hint {
                                                    visible: window.openClawRecovery.length > 0; Layout.fillWidth: true
                                                    text: window.openClawRecovery
                                                    color: Theme.warning
                                                    wrapMode: Text.WordWrap
                                                }
                                                Hint {
                                                    visible: openClawInfoBtn.expanded; Layout.fillWidth: true
                                                    text: "手机仍连接 Orbis Host；只有 Host 连接 Gateway。\n本机填写回环端口。远程填写启用 TLS、可转发 WebSocket 的 wss:// 根地址。认证方式须与 Gateway 一致。首次接入或提高权限时，可能需要在 Gateway 端批准 Orbis Host。"
                                                }
                                                Hint {
                                                    objectName: "openClawProblem"
                                                    readonly property string detail: window.openClawProblem()[1]
                                                    visible: detail.length > 0 && !host.resumePending; Layout.fillWidth: true
                                                    text: detail + (host.openClawConnection.approvalId ? "\n申请编号：" + host.openClawConnection.approvalId : "")
                                                    color: Theme.warning
                                                }
                                                ConnectionModePicker {
                                                    objectName: "openClawMode"
                                                    Layout.fillWidth: true
                                                    options: ["本机", "远程"]
                                                    currentIndex: openClawCard.mode === "remote" ? 1 : 0
                                                    enabled: !host.busy && openClawCard.editable
                                                    onPicked: function(i) {
                                                        openClawCard.mode = i === 1 ? "remote" : "local"
                                                        openClawCard.endpointEdited()
                                                    }
                                                }
                                                Field { id: clawPort; objectName: "openClawPort"; visible: openClawCard.mode === "local"; Layout.fillWidth: true; enabled: !host.busy; readOnly: !openClawCard.editable; maximumLength: 5; inputMethodHints: Qt.ImhDigitsOnly; marksProviderDirty: false; placeholderText: "Gateway 端口（默认 18789）"; Accessible.name: "OpenClaw 本机 Gateway 端口"; onTextEdited: openClawCard.endpointEdited() }
                                                Field { id: clawUrl; objectName: "openClawUrl"; visible: openClawCard.mode === "remote"; Layout.fillWidth: true; enabled: !host.busy; readOnly: !openClawCard.editable; maximumLength: 2048; marksProviderDirty: false; placeholderText: "wss://gateway.example.com"; Accessible.name: "OpenClaw 远程 Gateway 地址"; onTextEdited: openClawCard.endpointEdited() }
                                                Hint { visible: openClawCard.mode === "remote" && openClawCard.remoteInsecure; text: "远程 Gateway 须使用 wss:// 加密连接。"; Layout.fillWidth: true; color: Theme.warning }
                                                RowLayout {
                                                    Layout.fillWidth: true; spacing: 8
                                                    SoftComboBox {
                                                        objectName: "openClawAuth"; Accessible.name: "OpenClaw 认证方式"
                                                        Layout.preferredWidth: 146
                                                        model: ["令牌认证", "密码认证"]
                                                        currentIndex: openClawCard.auth === "password" ? 1 : 0
                                                        enabled: !host.busy && openClawCard.editable
                                                        onActivated: function(i) {
                                                            openClawCard.auth = i === 1 ? "password" : "token"
                                                            openClawCard.clearToken = false
                                                            clawToken.clear()
                                                        }
                                                    }
                                                    Field {
                                                        id: clawToken; objectName: "openClawToken"
                                                        visible: openClawCard.editable; Layout.fillWidth: true; enabled: !host.busy
                                                        marksProviderDirty: false; maximumLength: 4096; echoMode: TextInput.Password
                                                        inputMethodHints: Qt.ImhSensitiveData | Qt.ImhNoPredictiveText
                                                        placeholderText: openClawCard.clearToken ? "应用后清除" + openClawCard.credentialLabel
                                                            : openClawCard.sameCredential ? "已保存" + openClawCard.credentialLabel + "，留空保留" : "Gateway " + openClawCard.credentialLabel
                                                        Accessible.name: "OpenClaw Gateway " + openClawCard.credentialLabel
                                                        onTextEdited: openClawCard.clearToken = false
                                                    }
                                                }
                                                RowLayout {
                                                    Layout.fillWidth: true
                                                    Label { text: "请求权限"; color: Theme.inkMuted; Layout.fillWidth: true }
                                                    Hint {
                                                        objectName: "openClawGrantedAccess"
                                                        visible: host.desiredRunning && !!host.openClawConnection.granted
                                                        text: host.openClawConnection.granted === "admin" ? "已授予：管理员"
                                                            : host.openClawConnection.granted === "sessions" ? "已授予：会话读写" : "尚未授予"
                                                    }
                                                    InfoHintButton { id: openClawAccessInfo; Accessible.name: "OpenClaw 权限说明" }
                                                }
                                                Hint {
                                                    visible: openClawAccessInfo.expanded; Layout.fillWidth: true
                                                    text: "自动：本机使用 Gateway 默认权限，远程请求会话读写。\n管理员可配置 Gateway，并可能允许在默认工作区外创建会话。这是 Gateway 权限，不是电脑系统管理员；最终以 Gateway 授权为准。"
                                                }
                                                ConnectionModePicker {
                                                    objectName: "openClawAccess"
                                                    Accessible.name: "OpenClaw 请求权限"
                                                    Layout.fillWidth: true
                                                    options: ["自动", "会话读写", "管理员"]
                                                    currentIndex: Math.max(0, openClawCard.accessIds.indexOf(openClawCard.access))
                                                    enabled: !host.busy && openClawCard.editable
                                                    onPicked: function(i) { openClawCard.access = openClawCard.accessIds[i] }
                                                }
                                                Hint { visible: !openClawCard.editable; text: "由环境变量配置" }
                                                Flow {
                                                    Layout.fillWidth: true; spacing: 8
                                                    ActionButton {
                                                        objectName: "applyOpenClaw"
                                                        visible: openClawCard.editable
                                                        text: host.desiredRunning ? "应用并重新连接" : "保存配置"
                                                        enabled: !host.busy && openClawCard.dirty && openClawCard.valid
                                                        loading: window.activityKinds.indexOf("openClaw") >= 0
                                                        onClicked: {
                                                            if (openClawCard.mode === "remote" && openClawCard.access === "admin"
                                                                && (openClawCard.savedAccess !== "admin" || openClawCard.endpoint !== openClawCard.savedUrl)) openClawAdminConfirm.open()
                                                            else openClawCard.save()
                                                        }
                                                    }
                                                    ActionButton {
                                                        objectName: "reconnectOpenClaw"; text: "重新连接"
                                                        visible: !!host.openClaw.url && !host.openClaw.invalid && host.desiredRunning
                                                        enabled: !host.busy && !openClawCard.dirty
                                                        onClicked: host.reconnectOpenClaw()
                                                    }
                                                    ActionButton {
                                                        objectName: "clearOpenClawToken"
                                                        text: (openClawCard.clearToken ? "保留" : "清除已保存") + openClawCard.credentialLabel
                                                        visible: openClawCard.editable && openClawCard.sameCredential
                                                        enabled: !host.busy
                                                        onClicked: { clawToken.clear(); openClawCard.clearToken = !openClawCard.clearToken }
                                                    }
                                                    ActionButton {
                                                        objectName: "disableOpenClaw"; text: "移除连接配置"
                                                        visible: openClawCard.editable && (!!host.openClaw.url || !!host.openClaw.invalid)
                                                        enabled: !host.busy
                                                        onClicked: { clawToken.clear(); host.saveOpenClaw("", "") }
                                                    }
                                                }
                                                Flow {
                                                    Layout.fillWidth: true; spacing: 8
                                                    ActionButton {
                                                        objectName: "openClawNativeSettings"; text: "Gateway 运行配置"
                                                        enabled: !host.busy
                                                        onClicked: openClawNativeDialog.open()
                                                    }
                                                    ActionButton {
                                                        objectName: "openClawControlUi"; text: "打开 OpenClaw 控制台"
                                                        enabled: !!openClawCard.savedUrl && !host.openClaw.invalid
                                                        onClicked: Qt.openUrlExternally(openClawCard.savedUrl.replace(/^wss:/, "https:").replace(/^ws:/, "http:"))
                                                    }
                                                }
                                            }
                                            ColumnLayout {
                                                id: hermesRemoteCard
                                                objectName: "hermesRemoteCard"
                                                Layout.fillWidth: true; spacing: 12
                                                visible: host.bridgeReady && !!host.hermesRemote.source && window.detailKind === "hermes" && window.detailPowered
                                                readonly property bool editable: host.hermesRemote.source === "file"
                                                readonly property string savedMode: host.hermesRemote.host ? "remote" : "local"
                                                property string mode: "local"
                                                readonly property bool valid: mode === "local"
                                                    || (hermesSshHost.text.trim().length > 0 && /^\d{1,5}$/.test(String(hermesSshPort.text || 22).trim())
                                                        && Number(hermesSshPort.text || 22) >= 1 && Number(hermesSshPort.text || 22) <= 65535)
                                                readonly property bool dirty: mode !== savedMode || !!host.hermesRemote.invalid
                                                    || (mode === "remote" && (hermesSshHost.text.trim() !== (host.hermesRemote.host || "")
                                                        || hermesSshPort.text.trim() !== String(host.hermesRemote.port || 22)
                                                        || hermesSshProfile.text.trim() !== (host.hermesRemote.profile || "")))
                                                function reset() {
                                                    mode = savedMode
                                                    hermesSshHost.text = host.hermesRemote.host || ""
                                                    hermesSshPort.text = String(host.hermesRemote.port || 22)
                                                    hermesSshProfile.text = host.hermesRemote.profile || ""
                                                }
                                                onVisibleChanged: { reset(); if (!visible) hermesInfoBtn.expanded = false }
                                                Component.onCompleted: reset()
                                                Connections { target: host; function onHermesRemoteChanged() { hermesRemoteCard.reset() } }
                                                RowLayout {
                                                    Layout.fillWidth: true; spacing: 8
                                                    Label { text: "连接方式"; color: Theme.inkMuted; Layout.fillWidth: true }
                                                    Hint {
                                                        objectName: "hermesConnectionState"
                                                        readonly property bool ready: window.backendFor("hermes")?.ready === true && host.desiredRunning
                                                        readonly property string savedLabel: hermesRemoteCard.savedMode === "remote" ? "SSH 远程" : "本机"
                                                        text: host.resumePending ? "正在重新连接" : ready ? savedLabel + "已连接" : "当前：" + savedLabel
                                                        color: ready && !host.resumePending ? Theme.success : Theme.inkMuted
                                                    }
                                                    InfoHintButton {
                                                        id: hermesInfoBtn
                                                        objectName: "hermesRemoteInfo"
                                                        Accessible.name: "Hermes 连接方式说明"
                                                    }
                                                }
                                                Hint {
                                                    visible: hermesInfoBtn.expanded; Layout.fillWidth: true
                                                    text: "本机：使用这台电脑上的 Hermes CLI 与 Gateway。\nSSH 远程：通过免密 SSH 连接另一台主机上已运行的 Gateway（需支持 gateway attach，工作目录两端须以相同路径可访问）。"
                                                }
                                                ConnectionModePicker {
                                                    objectName: "hermesMode"
                                                    Layout.fillWidth: true
                                                    options: ["本机", "SSH 远程"]
                                                    currentIndex: hermesRemoteCard.mode === "remote" ? 1 : 0
                                                    enabled: !host.busy && hermesRemoteCard.editable
                                                    onPicked: function(i) { hermesRemoteCard.mode = i === 1 ? "remote" : "local" }
                                                }
                                                Field { id: hermesSshHost; objectName: "hermesSshHost"; visible: hermesRemoteCard.mode === "remote"; Layout.fillWidth: true; enabled: !host.busy; readOnly: !hermesRemoteCard.editable; maximumLength: 260; marksProviderDirty: false; placeholderText: "user@server 或 SSH 别名"; Accessible.name: "Hermes 远程 SSH 主机" }
                                                RowLayout {
                                                    visible: hermesRemoteCard.mode === "remote"
                                                    Layout.fillWidth: true; spacing: 10
                                                    Field { id: hermesSshPort; objectName: "hermesSshPort"; Layout.preferredWidth: 120; enabled: !host.busy; readOnly: !hermesRemoteCard.editable; maximumLength: 5; inputMethodHints: Qt.ImhDigitsOnly; marksProviderDirty: false; placeholderText: "22"; Accessible.name: "SSH 端口" }
                                                    Field { id: hermesSshProfile; objectName: "hermesSshProfile"; Layout.fillWidth: true; enabled: !host.busy; readOnly: !hermesRemoteCard.editable; maximumLength: 64; marksProviderDirty: false; placeholderText: "Hermes profile（默认）"; Accessible.name: "远程 Hermes profile" }
                                                }
                                                Hint { visible: !!host.hermesRemote.invalid; text: "Hermes SSH 配置无效；请检查主机、端口和 profile。"; Layout.fillWidth: true; color: Theme.warning }
                                                Hint { visible: !hermesRemoteCard.editable; text: "由 ORBIS_HERMES_SSH_* 环境变量配置" }
                                                Flow {
                                                    Layout.fillWidth: true; spacing: 8
                                                    ActionButton {
                                                        objectName: "applyHermesRemote"
                                                        visible: hermesRemoteCard.editable
                                                        text: host.desiredRunning ? "应用并重新连接" : "保存配置"
                                                        enabled: !host.busy && hermesRemoteCard.dirty && hermesRemoteCard.valid
                                                        loading: window.activityKinds.indexOf("hermesRemote") >= 0
                                                        onClicked: hermesRemoteCard.mode === "remote"
                                                            ? host.saveHermesRemote(hermesSshHost.text, Number(hermesSshPort.text || 22), hermesSshProfile.text)
                                                            : host.saveHermesRemote("", 22, "")
                                                    }
                                                    ActionButton {
                                                        objectName: "reconnectHermesRemote"; text: "重新连接 Host"
                                                        visible: !!host.hermesRemote.host && host.desiredRunning
                                                        enabled: !host.busy && !hermesRemoteCard.dirty
                                                        onClicked: host.reconnectHermesRemote()
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    ColumnLayout {
                                        id: twinSection
                                        readonly property string twin: window.twinKind(window.detailKind)
                                        readonly property var twinRow: window.agentRows.find(row => row.kind === twin) || null
                                        readonly property var twinState: twinRow ? window.agentStatus(twinRow) : ({text: "", color: Theme.inkMuted})
                                        visible: twinRow !== null
                                        Layout.fillWidth: true; Layout.topMargin: 4; spacing: 12
                                        Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline }
                                        RowLayout {
                                            Layout.fillWidth: true; spacing: 12
                                            Hint { text: "共用供应商配置"; Layout.fillWidth: true }
                                            AbstractButton {
                                                id: twinChip
                                                objectName: "twinAgentChip"
                                                padding: 0
                                                implicitHeight: 36
                                                implicitWidth: Theme.capsuleWidth(36, twinChipRow.implicitWidth, true, false, 16, 0)
                                                hoverEnabled: true
                                                Accessible.name: (twinSection.twinRow ? twinSection.twinRow.label : "") + "，" + twinSection.twinState.text
                                                HoverHandler { cursorShape: Qt.PointingHandCursor }
                                                onClicked: if (twinSection.twin) window.chooseAgent(twinSection.twin, 0)
                                                background: Surface {
                                                    anchors.fill: parent; anchors.margins: -6; margin: 6
                                                    cornerRadius: 18; shadowScale: 0.35
                                                    inset: twinChip.down; focused: twinChip.activeFocus; hovered: twinChip.hovered
                                                }
                                                contentItem: Item {
                                                    RowLayout {
                                                        id: twinChipRow
                                                        anchors.centerIn: parent
                                                        anchors.horizontalCenterOffset: Theme.capsuleOpticalShift(36, true, false)
                                                        spacing: 8
                                                        AgentMark { kind: twinSection.twin; Layout.preferredWidth: 16; Layout.preferredHeight: 16; visible: hasMark }
                                                        Label { text: twinSection.twinRow ? twinSection.twinRow.label : ""; color: Theme.ink; font.pixelSize: Theme.caption; font.weight: Font.DemiBold }
                                                        Label { text: twinSection.twinState.text; color: twinSection.twinState.color; font.pixelSize: Theme.caption }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    Card {
                        id: settingsPane
                        visible: window.page === 3; Layout.fillWidth: true
                        // HOST-LIVE-01: start parameters of the running service apply by reconnecting it; the button says so.
                        readonly property bool reconnects: host.desiredRunning && (relayField.text.trim().replace(/\/+$/, "") !== host.relayUrl
                            || (nameField.text.trim().length > 0 && nameField.text.trim() !== host.hostName))
                        function load() {
                            relayField.text = host.relayUrl
                            nameField.text = host.hostName
                            startupSwitch.checked = host.autoStart
                            if (Qt.platform.os === "osx") host.refreshMacDesktopPermissions()
                        }
                        Timer {
                            id: macPermPollTimer
                            interval: 1500
                            repeat: true
                            running: Qt.platform.os === "osx" && settingsPane.visible && (!host.macScreenRecordingGranted || !host.macAccessibilityGranted)
                            onTriggered: host.refreshMacDesktopPermissions()
                        }
                        ColumnLayout {
                            anchors.fill: parent; spacing: 15
                            Heading { text: "外观" }
                            RowLayout {
                                Layout.fillWidth: true; spacing: 12
                                Repeater {
                                    model: ["light", "dark"]
                                    delegate: Button {
                                        id: appearanceOption
                                        required property string modelData
                                        readonly property bool previewDark: modelData === "dark"
                                        readonly property bool chosen: Theme.dark === previewDark
                                        Layout.fillWidth: true; implicitHeight: 168
                                        Accessible.name: previewDark ? "深色" : "浅色"
                                        Accessible.selected: chosen
                                        onClicked: window.applyAppearance(Theme.preferences.material, modelData)
                                        contentItem: ColumnLayout {
                                            spacing: 12
                                            ThemePreview { dark: appearanceOption.previewDark; Layout.fillWidth: true; Layout.preferredHeight: 112 }
                                            RowLayout {
                                                Layout.alignment: Qt.AlignHCenter; spacing: 8
                                                Rectangle { width: 18; height: 18; radius: 9; color: "transparent"; border.width: 1.5; border.color: appearanceOption.chosen ? Theme.accent : Theme.inkMuted; Rectangle { anchors.centerIn: parent; width: 8; height: 8; radius: 4; visible: appearanceOption.chosen; color: Theme.accent } }
                                                Label { text: (appearanceOption.previewDark ? "深色" : "浅色") + (appearanceOption.chosen && Theme.preferences.mode === "system" ? "（跟随系统）" : ""); color: appearanceOption.chosen ? Theme.accent : Theme.inkMuted; font.pixelSize: Theme.label; font.weight: appearanceOption.chosen ? Font.DemiBold : Font.Normal }
                                            }
                                        }
                                        padding: 12
                                        background: Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; cornerRadius: Theme.radiusSm; shadowScale: 0.4; inset: appearanceOption.chosen || appearanceOption.down; focused: appearanceOption.activeFocus; hovered: appearanceOption.hovered }
                                    }
                                }
                            }
                            SoftSwitch {
                                objectName: "appearanceSystem"; text: "跟随系统"; checked: Theme.preferences.mode === "system"
                                onToggled: window.applyAppearance(Theme.preferences.material, checked ? "system" : Theme.dark ? "dark" : "light")
                            }
                            Hint { text: "随电脑的浅色与深色自动切换" }
                            RowLayout {
                                spacing: 8
                                Label { text: "材质"; color: Theme.inkMuted; Layout.rightMargin: 16 }
                                Repeater {
                                    model: ["mist", "sage"]
                                    delegate: Button {
                                        id: materialOption
                                        required property string modelData
                                        readonly property bool chosen: Theme.preferences.material === modelData
                                        padding: 0
                                        implicitHeight: Theme.controlHeight; implicitWidth: 112
                                        hoverEnabled: true
                                        Accessible.name: modelData === "sage" ? "灰绿" : "雾蓝"
                                        Accessible.selected: chosen
                                        HoverHandler { cursorShape: Qt.PointingHandCursor }
                                        onClicked: window.applyAppearance(modelData, Theme.preferences.mode)
                                        contentItem: Item {
                                            Row {
                                                anchors.centerIn: parent
                                                anchors.horizontalCenterOffset: Theme.capsuleOpticalShift(48, true, false)
                                                spacing: 8
                                                Rectangle {
                                                    anchors.verticalCenter: parent.verticalCenter
                                                    width: 26; height: 26; radius: 13
                                                    color: Theme.colorFor("surface-base", materialOption.modelData === "sage", Theme.dark)
                                                    border.width: 1
                                                    border.color: Theme.hairline
                                                    SymbolIcon {
                                                        anchors.centerIn: parent
                                                        width: 15; height: 15
                                                        visible: materialOption.chosen
                                                        name: "check"
                                                        color: Theme.colorFor("accent", materialOption.modelData === "sage", Theme.dark)
                                                    }
                                                }
                                                Label {
                                                    anchors.verticalCenter: parent.verticalCenter
                                                    text: materialOption.modelData === "sage" ? "灰绿" : "雾蓝"
                                                    color: materialOption.chosen ? Theme.accent : Theme.inkMuted
                                                    font.pixelSize: Theme.label
                                                    font.weight: materialOption.chosen ? Font.DemiBold : Font.Normal
                                                }
                                            }
                                        }
                                        background: Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; cornerRadius: 24; shadowScale: 0.4; inset: materialOption.chosen || materialOption.down; focused: materialOption.activeFocus; hovered: materialOption.hovered && !materialOption.chosen }
                                    }
                                }
                            }
                            Heading { text: "登录启动"; Layout.topMargin: 24 }
                            SoftSwitch { id: startupSwitch; enabled: !host.busy; marksProviderDirty: false; checked: host.autoStart; onToggled: { host.setAutoStart(checked); checked = host.autoStart } text: Qt.platform.os === "osx" ? "登录 macOS 后自动启动" : "登录 Windows 后自动启动" }
                            Hint { text: "立即应用，下次登录时自动打开 Orbis。" }
                            Heading { text: "常规"; Layout.topMargin: 24 }

                            Label { text: "电脑名称"; color: Theme.inkMuted }
                            Field { id: nameField; enabled: host.bridgeReady && !host.busy; Layout.fillWidth: true; maximumLength: 80 }
                            Heading { text: "中继服务器"; Layout.topMargin: 10 }
                            Field { id: relayField; enabled: host.bridgeReady && !host.busy; Layout.fillWidth: true; placeholderText: "wss://服务器地址/relay" }
                            ActionButton { objectName: "applySettings"; text: settingsPane.reconnects ? "应用并重新连接" : "应用设置"; primary: true; enabled: host.bridgeReady && !host.busy; onClicked: host.saveSettings(relayField.text, host.autoStart, host.codexEnabled, nameField.text, host.dshEnabled, host.dshWebUrl, host.piIntegrationEnabled, host.claudeIntegrationEnabled, "") }
                            Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline; Layout.topMargin: 10 }
                            Heading { text: "远程桌面与桌面操控"; Layout.topMargin: 8 }
                            RowLayout {
                                visible: host.remoteDesktopActiveCount > 0 || host.mcpDesktopActive
                                Layout.fillWidth: true; spacing: 10
                                StatusDot { state: "ok" }
                                Label {
                                    Layout.fillWidth: true
                                    color: Theme.accent
                                    font.pixelSize: Theme.label
                                    font.weight: Font.Medium
                                    text: host.remoteDesktopActiveCount > 0 && host.mcpDesktopActive
                                        ? ("当前活跃：" + host.remoteDesktopActiveCount + " 台手机连接中 · MCP 正在访问桌面")
                                        : host.remoteDesktopActiveCount > 0
                                            ? ("当前活跃：" + host.remoteDesktopActiveCount + " 台手机正在查看桌面")
                                            : "当前活跃：MCP 正在访问桌面"
                                }
                                ActionButton {
                                    objectName: "disconnectAllDesktopButton"
                                    visible: host.remoteDesktopActiveCount > 0 || host.mcpDesktopActive
                                    text: "立即断开"
                                    onClicked: host.disconnectAllDesktopSessions()
                                }
                            }
                            SoftSwitch {
                                objectName: "remoteDesktopEnabledSwitch"
                                enabled: host.bridgeReady
                                marksProviderDirty: false
                                checked: host.remoteDesktopEnabled
                                text: "允许配对手机打开远程桌面"
                                onToggled: host.setRemoteDesktopEnabled(checked)
                            }
                            SoftSwitch {
                                objectName: "remoteDesktopInputSwitch"
                                enabled: host.bridgeReady && host.remoteDesktopEnabled
                                marksProviderDirty: false
                                checked: host.remoteDesktopAllowInput
                                text: "允许手机远程键鼠与剪贴板操控"
                                onToggled: host.setRemoteDesktopAllowInput(checked)
                            }
                            SoftSwitch {
                                objectName: "desktopNotificationsSwitch"
                                enabled: host.bridgeReady
                                marksProviderDirty: false
                                checked: host.desktopNotificationsEnabled
                                text: "捕获电脑通知并推送到手机"
                                onToggled: host.setDesktopNotificationsEnabled(checked)
                            }
                            Hint {
                                text: Qt.platform.os === "osx" && host.desktopNotificationsEnabled && !host.macAccessibilityGranted
                                    ? "需要在下方「macOS 系统权限」中授予「辅助功能」权限，方可捕获系统通知横幅。"
                                    : "开启后，实时捕获本机系统通知横幅并通过端到端加密推送至已连接手机。"
                                color: Qt.platform.os === "osx" && host.desktopNotificationsEnabled && !host.macAccessibilityGranted
                                    ? Theme.warning
                                    : Theme.inkMuted
                            }
                            RowLayout {
                                spacing: 8
                                Label { text: "MCP 桌面权限"; color: Theme.inkMuted; Layout.rightMargin: 12 }
                                Repeater {
                                    model: [
                                        { id: "full_control", label: "允许操控" },
                                        { id: "view_only", label: "仅截图查看" },
                                        { id: "off", label: "关闭" }
                                    ]
                                    delegate: Button {
                                        id: mcpDesktopModeOption
                                        required property var modelData
                                        readonly property bool chosen: host.mcpDesktopMode === modelData.id
                                        enabled: host.bridgeReady
                                        implicitHeight: Theme.controlHeight; implicitWidth: 108
                                        Accessible.name: modelData.label
                                        Accessible.selected: chosen
                                        onClicked: host.setMcpDesktopMode(modelData.id)
                                        contentItem: Label {
                                            horizontalAlignment: Text.AlignHCenter
                                            verticalAlignment: Text.AlignVCenter
                                            text: mcpDesktopModeOption.modelData.label
                                            color: mcpDesktopModeOption.chosen ? Theme.accent : Theme.inkMuted
                                            font.pixelSize: Theme.label
                                            font.weight: mcpDesktopModeOption.chosen ? Font.DemiBold : Font.Normal
                                        }
                                        background: Surface {
                                            anchors.fill: parent; anchors.margins: -8; margin: 8
                                            cornerRadius: Theme.radiusSm; shadowScale: 0.4
                                            inset: mcpDesktopModeOption.chosen || mcpDesktopModeOption.down
                                            focused: mcpDesktopModeOption.activeFocus; hovered: mcpDesktopModeOption.hovered
                                        }
                                    }
                                }
                            }
                            ColumnLayout {
                                id: macDesktopPermissionsSection
                                objectName: "macDesktopPermissionsSection"
                                visible: Qt.platform.os === "osx"
                                Layout.fillWidth: true
                                Layout.topMargin: 6
                                spacing: 10
                                Label {
                                    text: "macOS 系统权限"
                                    color: Theme.inkMuted
                                    font.pixelSize: Theme.label
                                    font.weight: Font.DemiBold
                                }
                                Repeater {
                                    model: [
                                        {
                                            kind: "screenRecording",
                                            buttonName: "openMacScreenRecordingButton",
                                            title: "屏幕录制",
                                            detail: "远程查看桌面画面与桌面截图（授权后需重启 Orbis Host）",
                                            granted: host.macScreenRecordingGranted
                                        },
                                        {
                                            kind: "accessibility",
                                            buttonName: "openMacAccessibilityButton",
                                            title: "辅助功能",
                                            detail: "远程控制鼠标、键盘与窗口元素（勾选后自动生效）",
                                            granted: host.macAccessibilityGranted
                                        }
                                    ]
                                    delegate: Item {
                                        id: macPermRow
                                        required property var modelData
                                        Layout.fillWidth: true
                                        implicitHeight: Math.max(54, macPermRowLayout.implicitHeight + 16)
                                        Surface {
                                            anchors.fill: parent
                                            anchors.margins: -8
                                            margin: 8
                                            cornerRadius: Theme.radiusSm
                                            shadowScale: 0.35
                                            inset: true
                                        }
                                        RowLayout {
                                            id: macPermRowLayout
                                            anchors.fill: parent
                                            anchors.leftMargin: 14
                                            anchors.rightMargin: 12
                                            anchors.topMargin: 8
                                            anchors.bottomMargin: 8
                                            spacing: 10
                                            StatusDot {
                                                color: macPermRow.modelData.granted ? Theme.success : Theme.warning
                                            }
                                            ColumnLayout {
                                                Layout.fillWidth: true
                                                spacing: 2
                                                RowLayout {
                                                    spacing: 8
                                                    Label {
                                                        text: macPermRow.modelData.title
                                                        color: Theme.ink
                                                        font.pixelSize: Theme.body
                                                        font.weight: Font.Medium
                                                    }
                                                    Label {
                                                        text: macPermRow.modelData.granted ? "已授权" : "未授权"
                                                        color: macPermRow.modelData.granted ? Theme.success : Theme.warning
                                                        font.pixelSize: Theme.caption
                                                        font.weight: Font.DemiBold
                                                    }
                                                }
                                                Label {
                                                    Layout.fillWidth: true
                                                    wrapMode: Text.WordWrap
                                                    text: macPermRow.modelData.detail
                                                    color: Theme.inkMuted
                                                    font.pixelSize: Theme.caption
                                                }
                                            }
                                            ActionButton {
                                                objectName: macPermRow.modelData.buttonName
                                                compact: true
                                                implicitHeight: 34
                                                primary: !macPermRow.modelData.granted
                                                text: macPermRow.modelData.granted ? "查看设置" : "去授权"
                                                onClicked: host.openMacDesktopPermissionSettings(macPermRow.modelData.kind)
                                            }
                                        }
                                    }
                                }
                                Hint {
                                    visible: !host.macScreenRecordingGranted || !host.macAccessibilityGranted
                                    text: "点击「去授权」会自动向系统注册并直达对应设置页；若开关已开启仍提示未授权，请在设置页选中 Orbis Host 点减号移除后重新勾选。"
                                }
                            }
                            Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline; Layout.topMargin: 10 }
                            Heading { text: "支持 Orbis"; Layout.topMargin: 8 }
                            RowLayout {
                                Layout.fillWidth: true; spacing: 12
                                Label { text: "在 GitHub 上为 Orbis 点 Star"; color: Theme.ink; font.pixelSize: Theme.body; Layout.fillWidth: true }
                                Row {
                                    objectName: "settingsGithubStarStatus"
                                    visible: host.githubStarState === "starred"
                                    spacing: 6
                                    SymbolIcon {
                                        anchors.verticalCenter: parent.verticalCenter
                                        name: "star.fill"
                                        color: Theme.warning
                                        width: 16; height: 16
                                    }
                                    Label {
                                        objectName: "settingsGithubStarStatusLabel"
                                        anchors.verticalCenter: parent.verticalCenter
                                        text: "已点过 Star，感谢支持"
                                        color: Theme.inkMuted
                                        font.pixelSize: Theme.label
                                        font.weight: Font.Medium
                                    }
                                }
                                ActionButton {
                                    objectName: "settingsGithubStarButton"
                                    visible: host.githubStarState !== "starred"
                                    symbol: host.githubStarState === "web" ? "open_in_new" : "star"
                                    primary: true
                                    loading: host.githubStarState === "starring"
                                    enabled: host.githubStarState !== "starring"
                                    text: host.githubStarState === "starring" ? "正在 Star…"
                                        : host.githubStarState === "web" ? "打开 GitHub"
                                        : "Star on GitHub"
                                    onClicked: host.starOnGitHub(false)
                                }
                            }

                            Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline; Layout.topMargin: 10 }
                            Heading { text: "诊断"; Layout.topMargin: 8 }
                            RowLayout {
                                Layout.fillWidth: true; spacing: 12
                                Label { text: "连接诊断与本次运行日志"; color: Theme.ink; font.pixelSize: Theme.body; Layout.fillWidth: true }
                                ActionButton {
                                    objectName: "page-button-4"
                                    text: "打开诊断"
                                    symbol: "chevron_right"
                                    onClicked: window.selectPage(4)
                                }
                            }
                        }
                    }

                    ColumnLayout {
                        visible: window.page === 4; Layout.fillWidth: true; spacing: 16
                        Card {
                            Layout.fillWidth: true
                            ColumnLayout {
                                anchors.fill: parent; spacing: 16
                                Heading { text: "连接诊断" }
                                RowLayout { spacing: 10; ActionButton { text: "运行检查"; primary: true; enabled: host.bridgeReady && !host.busy; onClicked: host.diagnose() } ActionButton { text: "复制诊断"; onClicked: host.copyDiagnostics() } ActionButton { text: "导出文件"; onClicked: host.exportDiagnostics() } ActionButton { text: "数据目录"; onClicked: host.openDataDirectory() } }
                            }
                        }
                        Card {
                            Layout.fillWidth: true
                            ColumnLayout {
                                anchors.fill: parent; spacing: 16
                                Heading { text: "本次运行日志" }
                                Loader {
                                    active: window.visible && window.page === 4
                                    Layout.fillWidth: true
                                    Layout.preferredHeight: 320
                                    sourceComponent: DiagnosticLogView { surfaceColor: Theme.surfaceBase; textColor: Theme.inkMuted; highlightColor: Theme.highlight; shadeColor: Theme.shade; logModel: host.logModel }
                                }
                            }
                        }
                    }
                    Loader {
                        active: window.page === 5
                        visible: window.page === 5
                        Layout.fillWidth: true
                        sourceComponent: ResourceManagerView {
                            activePolling: window.visible && window.page === 5
                        }
                    }

                    Loader {
                        active: window.page === 6
                        visible: window.page === 6
                        Layout.fillWidth: true
                        sourceComponent: ExtensionsPane {
                            controller: host
                            initialSection: window.pendingExtensionsSection
                        }
                    }
                    Loader {
                        active: window.page === 7
                        visible: window.page === 7
                        Layout.fillWidth: true
                        sourceComponent: OrbisBotPane {
                            controller: host
                            pendingInspectItemId: window.pendingInspectBotItemId
                            onInspectItemConsumed: window.pendingInspectBotItemId = ""
                            onOpenProvidersRequested: window.goAgent("")
                        }
                    }

                    Loader {
                        active: window.page === 8
                        visible: window.page === 8
                        Layout.fillWidth: true
                        sourceComponent: TokenUsagePane {
                            controller: host
                            Component.onCompleted: {
                                selectedRange = window.usageRange
                                selectedAgent = window.usageAgent
                                selectedModel = window.usageModel
                                trendMetric = window.usageTrendMetric
                                detailTab = window.usageDetailTab
                            }
                            onSelectedRangeChanged: window.usageRange = selectedRange
                            onSelectedAgentChanged: window.usageAgent = selectedAgent
                            onSelectedModelChanged: window.usageModel = selectedModel
                            onTrendMetricChanged: window.usageTrendMetric = trendMetric
                            onDetailTabChanged: window.usageDetailTab = detailTab
                        }
                    }

                    ColumnLayout {
                        id: geminiMcpPage
                        objectName: "geminiMcpPage"
                        visible: window.page === 9
                        Layout.fillWidth: true; spacing: 20
                        property bool urlCopied: false
                        property bool codeCopied: false
                        readonly property var allMcpItems: {
                            var raw = (host && host.hostBot && host.hostBot.items && host.hostBot.items.length !== undefined) ? host.hostBot.items : []
                            var matched = []
                            for (var i = 0; i < raw.length; ++i) {
                                var it = raw[i]
                                if (it && it.orchestrator === "gemini_mcp") matched.push(it)
                            }
                            matched.sort(function(a, b) {
                                var rank = function(s) { return s === "needs_you" ? 0 : s === "running" ? 1 : s === "failed" ? 2 : 3 }
                                var dr = rank(a.status) - rank(b.status)
                                if (dr !== 0) return dr
                                return Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0)
                            })
                            return matched
                        }
                        readonly property var mcpDispatchedItems: allMcpItems.slice(0, 8)
                        readonly property int mcpTotalCount: allMcpItems.length
                        readonly property int mcpRunningCount: {
                            var n = 0
                            for (var i = 0; i < allMcpItems.length; ++i) if (allMcpItems[i].status === "running") ++n
                            return n
                        }
                        readonly property int mcpNeedsYouCount: {
                            var n = 0
                            for (var i = 0; i < allMcpItems.length; ++i) if (allMcpItems[i].status === "needs_you") ++n
                            return n
                        }
                        function formatMcpClientTime(ms) {
                            var n = Number(ms || 0)
                            if (!isFinite(n) || n <= 0) return ""
                            return new Date(n).toLocaleString(Qt.locale(), "MM-dd hh:mm")
                        }
                        function mcpTaskStatusText(it) {
                            if (!it) return ""
                            var watched = it.origin === "watched"
                            if (it.status === "needs_you") return "待确认"
                            if (it.status === "running") return watched ? "跟踪中" : "执行中"
                            if (it.status === "failed") return "异常待检"
                            return watched ? "原会话就绪" : "已交卷"
                        }
                        function mcpTaskStatusColor(it) {
                            if (!it) return Theme.inkMuted
                            if (it.status === "needs_you") return Theme.warning
                            if (it.status === "running") return Theme.success
                            if (it.status === "failed") return Theme.danger
                            return Theme.accent
                        }
                        function mcpShortPath(p) {
                            var s = String(p || "").trim()
                            if (!s) return ""
                            var parts = s.replace(/\\/g, "/").replace(/\/+$/, "").split("/")
                            return parts.length >= 2 ? (parts[parts.length - 2] + "/" + parts[parts.length - 1]) : parts[parts.length - 1]
                        }
                        function mcpTaskDetail(it) {
                            if (!it) return ""
                            if (it.status === "needs_you") {
                                var p = (it.pendingAction && it.pendingAction.prompt) ? String(it.pendingAction.prompt) : String(it.pendingPrompt || "")
                                return p.trim() || "等待你的确认"
                            }
                            var act = String(it.activitySummary || "").trim()
                            if (it.status === "running" && act.length > 0) return act
                            var sum = String(it.summary || "").trim()
                            return sum.length > 0 ? sum : act
                        }
                        Timer { id: geminiUrlCopiedTimer; interval: 1800; onTriggered: geminiMcpPage.urlCopied = false }
                        Timer { id: geminiCodeCopiedTimer; interval: 1800; onTriggered: geminiMcpPage.codeCopied = false }

                        Card {
                            objectName: "geminiMcpStatusCard"
                            Layout.fillWidth: true
                            ColumnLayout {
                                anchors.fill: parent; spacing: 18
                                RowLayout {
                                    Layout.fillWidth: true; spacing: 16
                                    NodeDisc {
                                        symbol: "cloud"
                                        lit: host.geminiMcpEnabled && host.geminiMcpState === "ready"
                                    }
                                    ColumnLayout {
                                        Layout.fillWidth: true; spacing: 6
                                        RowLayout {
                                            Layout.fillWidth: true; spacing: 10
                                            Heading { text: "远程连接" }
                                            Rectangle {
                                                implicitHeight: 26
                                                implicitWidth: 5 + mcpStatePillRow.implicitWidth + 12
                                                radius: 13
                                                color: Theme.surfaceLift
                                                Row {
                                                    id: mcpStatePillRow
                                                    x: 5
                                                    anchors.verticalCenter: parent.verticalCenter
                                                    spacing: 2
                                                    StatusDot {
                                                        anchors.verticalCenter: parent.verticalCenter
                                                        diameter: 7
                                                        color: host.geminiMcpState === "ready" ? Theme.success
                                                            : (host.geminiMcpState === "error" || host.geminiMcpState === "ct_alert") ? Theme.danger
                                                            : (host.geminiMcpState === "connecting" || host.geminiMcpState === "issuing_cert") ? Theme.accent
                                                            : Theme.inkFaint
                                                        idle: host.geminiMcpState !== "ready"
                                                            && host.geminiMcpState !== "error"
                                                            && host.geminiMcpState !== "ct_alert"
                                                            && host.geminiMcpState !== "connecting"
                                                            && host.geminiMcpState !== "issuing_cert"
                                                        syncing: host.geminiMcpState === "connecting" || host.geminiMcpState === "issuing_cert"
                                                    }
                                                    Label {
                                                        anchors.verticalCenter: parent.verticalCenter
                                                        font.pixelSize: 12
                                                        font.weight: host.geminiMcpState === "ready" ? Font.DemiBold : Font.Medium
                                                        color: host.geminiMcpState === "ready" ? Theme.success
                                                            : (host.geminiMcpState === "error" || host.geminiMcpState === "ct_alert") ? Theme.danger
                                                            : (host.geminiMcpState === "connecting" || host.geminiMcpState === "issuing_cert") ? Theme.accent
                                                            : Theme.inkMuted
                                                        text: host.geminiMcpState === "ready" ? "已就绪 · TLS 1.3"
                                                            : host.geminiMcpState === "issuing_cert" ? "签发证书中"
                                                            : host.geminiMcpState === "connecting" ? "连接隧道中"
                                                            : host.geminiMcpState === "ct_alert" ? "证书异常"
                                                            : host.geminiMcpState === "error" ? "连接失败"
                                                            : "未开启"
                                                    }
                                                }
                                            }
                                            Item { Layout.fillWidth: true }
                                        }
                                        Label {
                                            text: "允许 Gemini 网页端与手机端通过端到端加密隧道安全调用本机"
                                            color: Theme.inkMuted
                                            font.pixelSize: Theme.label
                                            wrapMode: Text.WordWrap
                                            Layout.fillWidth: true
                                        }
                                        Label {
                                            visible: (host.geminiMcpState === "error" || host.geminiMcpState === "ct_alert") && host.geminiMcpError.length > 0
                                            text: host.geminiMcpError
                                            color: Theme.danger
                                            font.pixelSize: 12
                                            wrapMode: Text.WordWrap
                                            Layout.fillWidth: true
                                        }
                                    }
                                    ActionButton {
                                        objectName: "openGeminiWebFromGuideBtn"
                                        text: "打开 Gemini"
                                        symbol: "open_in_new"
                                        primary: host.geminiMcpState === "ready" && host.geminiMcpAuthorizedClients > 0
                                        onClicked: Qt.openUrlExternally("https://gemini.google.com")
                                    }
                                    AgentLatch {
                                        objectName: "toggleGeminiMcpBtn"
                                        powered: host.geminiMcpEnabled
                                        enabled: host.bridgeReady && !host.busy
                                        onClicked: host.setGeminiMcpEnabled(!host.geminiMcpEnabled)
                                    }
                                }

                                Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline }

                                RowLayout {
                                    Layout.fillWidth: true; spacing: 16
                                    ColumnLayout {
                                        Layout.fillWidth: true; spacing: 5
                                        Label {
                                            text: "管理员权限"
                                            color: Theme.ink; font.pixelSize: Theme.label; font.weight: Font.DemiBold
                                        }
                                        Label {
                                            id: adminStatus
                                            objectName: "geminiMcpAdminStatus"
                                            Layout.fillWidth: true; wrapMode: Text.Wrap; textFormat: Text.PlainText
                                            font.pixelSize: 12
                                            color: host.geminiMcpAdminError ? Theme.danger : host.geminiMcpAdminEnabled ? Theme.success : Theme.inkMuted
                                            text: host.geminiMcpAdminEnabled ? "已开启（管理员） · 仅本次运行有效"
                                                : host.geminiMcpAdminState === "requesting" ? "正在请求系统授权，远程工具切换中…"
                                                : host.geminiMcpAdminState === "stopping" ? "正在关闭管理员权限…"
                                                : host.geminiMcpAdminState === "reauthorize" ? "上次曾开启管理员 · 当前使用普通权限，可打开开关重新授权"
                                                : host.geminiMcpAdminError ? host.geminiMcpAdminError + " · 当前使用普通权限"
                                                : host.geminiMcpState === "ready" ? "未开启 · 使用普通权限" : "未开启 · 连接就绪后可授权"
                                        }
                                        Label {
                                            Layout.fillWidth: true; wrapMode: Text.Wrap
                                            text: "开启后，所有已授权客户端都能以管理员身份执行命令和修改文件，不再逐次询问。切换权限会停止运行中的命令。"
                                            color: Theme.inkMuted; font.pixelSize: 12
                                        }
                                    }
                                    ActionButton {
                                        objectName: "geminiMcpUseStandardBtn"
                                        visible: host.geminiMcpEnabled && (host.geminiMcpAdminState === "error" || host.geminiMcpAdminState === "reauthorize")
                                        text: "使用普通权限"
                                        enabled: host.bridgeReady && !host.busy
                                        onClicked: host.setGeminiMcpAdminEnabled(false)
                                    }
                                    AgentLatch {
                                        objectName: "toggleGeminiMcpAdminBtn"
                                        Accessible.name: "管理员权限"
                                        Accessible.description: adminStatus.text
                                        ToolTip.text: change ? "取消授权" : powered ? "关闭管理员权限" : "请求管理员授权"
                                        powered: host.geminiMcpAdminEnabled
                                        change: host.geminiMcpAdminState === "requesting" ? ({ target: true, withdrawable: true }) : null
                                        enabled: host.bridgeReady && !host.busy && host.geminiMcpEnabled && host.geminiMcpAdminState !== "stopping"
                                            && (powered || !!change || host.geminiMcpState === "ready")
                                        onClicked: {
                                            if (change) host.cancelGeminiMcpAdminAuthorization()
                                            else host.setGeminiMcpAdminEnabled(!powered)
                                        }
                                    }
                                }

                                Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline }

                                RowLayout {
                                    Layout.fillWidth: true; spacing: 16
                                    ColumnLayout {
                                        Layout.fillWidth: true; spacing: 5
                                        Label {
                                            text: "Agent 编排调度"
                                            color: Theme.ink; font.pixelSize: Theme.label; font.weight: Font.DemiBold
                                        }
                                        Label {
                                            id: orchestrationStatus
                                            objectName: "geminiMcpAgentOrchestrationStatus"
                                            Layout.fillWidth: true; wrapMode: Text.Wrap; textFormat: Text.PlainText
                                            font.pixelSize: 12
                                            color: host.geminiMcpAgentOrchestrationEnabled ? Theme.success : Theme.inkMuted
                                            text: host.geminiMcpAgentOrchestrationEnabled
                                                ? "已开启 · 允许调度本机编码 Agent 与工作台任务"
                                                : "未开启 · 仅提供基础文件、命令与桌面工具"
                                        }
                                        Label {
                                            Layout.fillWidth: true; wrapMode: Text.Wrap
                                            text: "开启后，已授权客户端可像 Orbis Bot 一样巡检仓库与配额、在隔离工作树中派发与协同 Claude / Codex / Pi 等本机 Agent，进度同步至工作台。"
                                            color: Theme.inkMuted; font.pixelSize: 12
                                        }
                                    }
                                    AgentLatch {
                                        objectName: "toggleGeminiMcpAgentOrchestrationBtn"
                                        Accessible.name: "Agent 编排调度"
                                        Accessible.description: orchestrationStatus.text
                                        ToolTip.text: powered ? "关闭 Agent 编排调度" : "开启 Agent 编排调度"
                                        powered: host.geminiMcpAgentOrchestrationEnabled
                                        enabled: host.bridgeReady && !host.busy
                                        onClicked: host.setGeminiMcpAgentOrchestrationEnabled(!powered)
                                    }
                                }

                                RowLayout {
                                    visible: host.geminiMcpEnabled && host.geminiMcpUrl.length === 0 && (host.geminiMcpState === "connecting" || host.geminiMcpState === "issuing_cert")
                                    Layout.fillWidth: true; spacing: 10
                                    BusyIndicator { running: visible; Layout.preferredWidth: 16; Layout.preferredHeight: 16 }
                                    Label {
                                        Layout.fillWidth: true
                                        color: Theme.inkMuted
                                        font.pixelSize: 12
                                        wrapMode: Text.WordWrap
                                        text: host.geminiMcpState === "issuing_cert"
                                            ? "正在本机签发 HTTPS 证书，首次约需 10 至 30 秒，就绪后自动显示接入地址。"
                                            : "正在建立端到端加密中继隧道，请稍候…"
                                    }
                                }

                                ColumnLayout {
                                    visible: host.geminiMcpEnabled && host.geminiMcpUrl.length > 0
                                    Layout.fillWidth: true; spacing: 6
                                    Label {
                                        text: "MCP 接入地址"
                                        color: Theme.inkMuted
                                        font.pixelSize: 12
                                        font.weight: Font.DemiBold
                                    }
                                    RowLayout {
                                        Layout.fillWidth: true; spacing: 10
                                        Field {
                                            objectName: "geminiMcpUrlField"
                                            Layout.fillWidth: true
                                            readOnly: true
                                            text: host.geminiMcpUrl
                                        }
                                        ActionButton {
                                            objectName: "copyGeminiMcpUrlBtn"
                                            primary: host.geminiMcpState === "ready" && host.geminiMcpAuthorizedClients === 0
                                            symbol: geminiMcpPage.urlCopied ? "check" : "content_copy"
                                            text: geminiMcpPage.urlCopied ? "已复制" : "复制地址"
                                            onClicked: {
                                                host.copyGeminiMcpUrl()
                                                geminiMcpPage.urlCopied = true
                                                geminiUrlCopiedTimer.restart()
                                            }
                                        }
                                    }
                                }

                                ColumnLayout {
                                    visible: host.geminiMcpEnabled && host.geminiMcpPairingCode.length > 0
                                    Layout.fillWidth: true; spacing: 6
                                    RowLayout {
                                        Layout.fillWidth: true; spacing: 8
                                        Label {
                                            text: "一次性授权码"
                                            color: Theme.inkMuted
                                            font.pixelSize: 12
                                            font.weight: Font.DemiBold
                                        }
                                        Label {
                                            text: "配对成功后自动失效"
                                            color: Theme.inkFaint
                                            font.pixelSize: 12
                                            Layout.fillWidth: true
                                        }
                                    }
                                    RowLayout {
                                        Layout.fillWidth: true; spacing: 10
                                        Field {
                                            objectName: "geminiMcpPairingCodeField"
                                            Layout.fillWidth: true
                                            readOnly: true
                                            text: host.geminiMcpPairingCode
                                            font.features: ({ "tnum": 1 })
                                        }
                                        ActionButton {
                                            objectName: "copyGeminiMcpPairingCodeBtn"
                                            symbol: geminiMcpPage.codeCopied ? "check" : "content_copy"
                                            text: geminiMcpPage.codeCopied ? "已复制" : "复制授权码"
                                            onClicked: {
                                                host.copyGeminiMcpPairingCode()
                                                geminiMcpPage.codeCopied = true
                                                geminiCodeCopiedTimer.restart()
                                            }
                                        }
                                        ActionButton {
                                            objectName: "regenerateGeminiMcpPairingCodeBtn"
                                            symbol: "refresh"
                                            text: "换一个"
                                            onClicked: host.regenerateGeminiMcpPairingCode()
                                        }
                                    }
                                }

                                Rectangle {
                                    objectName: "geminiMcpClientsPanel"
                                    visible: host.geminiMcpEnabled
                                    Layout.fillWidth: true
                                    implicitHeight: authPanelCol.implicitHeight + 28
                                    radius: Theme.radiusMd
                                    color: Qt.alpha(Theme.ink, Theme.dark ? 0.06 : 0.035)
                                    border.width: 1
                                    border.color: Qt.alpha(Theme.hairline, 0.85)
                                    ColumnLayout {
                                        id: authPanelCol
                                        anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top
                                        anchors.margins: 14
                                        spacing: 12
                                        RowLayout {
                                            Layout.fillWidth: true; spacing: 10
                                            SymbolIcon {
                                                name: "shield"
                                                color: host.geminiMcpAuthorizedClients > 0 ? Theme.success : Theme.inkMuted
                                                width: 18; height: 18
                                                Layout.preferredWidth: 18; Layout.preferredHeight: 18
                                                Layout.alignment: Qt.AlignVCenter
                                            }
                                            ColumnLayout {
                                                Layout.fillWidth: true; spacing: 2
                                                RowLayout {
                                                    spacing: 8
                                                    Label {
                                                        text: "已授权客户端"
                                                        color: Theme.ink
                                                        font.pixelSize: Theme.label
                                                        font.weight: Font.DemiBold
                                                    }
                                                    Rectangle {
                                                        visible: host.geminiMcpAuthorizedClients > 0
                                                        implicitHeight: 20
                                                        implicitWidth: Math.max(22, clientCountLbl.implicitWidth + 12)
                                                        radius: 10
                                                        color: Qt.alpha(Theme.success, Theme.dark ? 0.24 : 0.14)
                                                        Label {
                                                            id: clientCountLbl
                                                            anchors.centerIn: parent
                                                            text: String(host.geminiMcpAuthorizedClients)
                                                            color: Theme.success
                                                            font.pixelSize: 12
                                                            font.weight: Font.DemiBold
                                                            font.features: ({ "tnum": 1 })
                                                        }
                                                    }
                                                }
                                                Label {
                                                    objectName: "geminiMcpAuthSummary"
                                                    Layout.fillWidth: true
                                                    color: Theme.inkMuted
                                                    font.pixelSize: 12
                                                    wrapMode: Text.WordWrap
                                                    text: host.geminiMcpAuthorizedClients > 0
                                                        ? ("已授权 " + host.geminiMcpAuthorizedClients + " 个 Gemini 客户端，仅列表中客户端可操作本机")
                                                        : "首次连接需在浏览器授权页输入上方一次性授权码，配对后自动失效"
                                                }
                                            }
                                            ActionButton {
                                                objectName: "newGeminiMcpPairingCodeBtn"
                                                visible: host.geminiMcpPairingCode.length === 0
                                                symbol: "add"
                                                text: "生成新授权码"
                                                onClicked: host.regenerateGeminiMcpPairingCode()
                                            }
                                            ActionButton {
                                                objectName: "revokeGeminiMcpGrantsBtn"
                                                visible: host.geminiMcpAuthorizedClients > 0
                                                danger: true
                                                text: "全部撤销"
                                                onClicked: host.revokeGeminiMcpGrants()
                                            }
                                        }
                                        ColumnLayout {
                                            objectName: "geminiMcpClientsList"
                                            visible: host.geminiMcpClients.length > 0
                                            Layout.fillWidth: true
                                            spacing: 8
                                            Repeater {
                                                model: host.geminiMcpClients
                                                delegate: Rectangle {
                                                    id: clientRow
                                                    required property var modelData
                                                    objectName: "geminiMcpClientRow-" + String(modelData.id || "")
                                                    Layout.fillWidth: true
                                                    implicitHeight: clientRowLayout.implicitHeight + 20
                                                    radius: Theme.radiusSm
                                                    color: Theme.surfaceLift
                                                    border.width: 1
                                                    border.color: Qt.alpha(Theme.hairline, 0.75)
                                                    RowLayout {
                                                        id: clientRowLayout
                                                        anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top
                                                        anchors.leftMargin: 12; anchors.rightMargin: 12
                                                        anchors.topMargin: 10; anchors.bottomMargin: 10
                                                        spacing: 12
                                                        Rectangle {
                                                            Layout.preferredWidth: 32; Layout.preferredHeight: 32
                                                            Layout.alignment: Qt.AlignVCenter
                                                            radius: 16
                                                            color: Qt.alpha(Theme.accent, Theme.dark ? 0.2 : 0.12)
                                                            SymbolIcon {
                                                                anchors.centerIn: parent
                                                                width: 16; height: 16
                                                                name: "cloud"
                                                                color: Theme.accent
                                                            }
                                                        }
                                                        ColumnLayout {
                                                            Layout.fillWidth: true; spacing: 3
                                                            RowLayout {
                                                                Layout.fillWidth: true; spacing: 8
                                                                Label {
                                                                    text: String(clientRow.modelData.name || "Gemini 客户端")
                                                                    color: Theme.ink
                                                                    font.pixelSize: Theme.label
                                                                    font.weight: Font.DemiBold
                                                                    elide: Text.ElideRight
                                                                }
                                                                Rectangle {
                                                                    visible: String(clientRow.modelData.redirectHost || "").length > 0
                                                                    implicitHeight: 20
                                                                    implicitWidth: redirectHostLbl.implicitWidth + 12
                                                                    radius: 10
                                                                    color: Qt.alpha(Theme.ink, Theme.dark ? 0.1 : 0.055)
                                                                    Label {
                                                                        id: redirectHostLbl
                                                                        anchors.centerIn: parent
                                                                        text: String(clientRow.modelData.redirectHost || "")
                                                                        color: Theme.inkMuted
                                                                        font.pixelSize: 12
                                                                    }
                                                                }
                                                                Item { Layout.fillWidth: true }
                                                            }
                                                            Label {
                                                                Layout.fillWidth: true
                                                                color: Theme.inkMuted
                                                                font.pixelSize: 12
                                                                font.features: ({ "tnum": 1 })
                                                                elide: Text.ElideRight
                                                                text: {
                                                                    var parts = []
                                                                    var authAt = geminiMcpPage.formatMcpClientTime(clientRow.modelData.authorizedAt)
                                                                    if (authAt) parts.push("授权于 " + authAt)
                                                                    var usedAt = geminiMcpPage.formatMcpClientTime(clientRow.modelData.lastUsedAt)
                                                                    if (usedAt) parts.push("最近活跃 " + usedAt)
                                                                    return parts.join(" · ") || "已授权"
                                                                }
                                                            }
                                                        }
                                                        ActionButton {
                                                            objectName: "revokeGeminiMcpClientBtn-" + String(clientRow.modelData.id || "")
                                                            danger: true
                                                            implicitHeight: 34
                                                            font.pixelSize: Theme.caption
                                                            text: "撤销"
                                                            onClicked: host.revokeGeminiMcpClient(String(clientRow.modelData.id || ""))
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        Card {
                            id: geminiMcpOrchestrationCard
                            objectName: "geminiMcpOrchestrationCard"
                            visible: host.geminiMcpAgentOrchestrationEnabled || geminiMcpPage.mcpTotalCount > 0
                            Layout.fillWidth: true
                            ColumnLayout {
                                anchors.fill: parent; spacing: 14
                                RowLayout {
                                    Layout.fillWidth: true; spacing: 10
                                    Heading { text: "MCP 编排任务" }
                                    Rectangle {
                                        objectName: "geminiMcpOrchestrationSummaryPill"
                                        implicitHeight: 26
                                        implicitWidth: 5 + mcpOrchPillRow.implicitWidth + 12
                                        radius: 13
                                        color: Theme.surfaceLift
                                        Row {
                                            id: mcpOrchPillRow
                                            x: 5
                                            anchors.verticalCenter: parent.verticalCenter
                                            spacing: 2
                                            StatusDot {
                                                anchors.verticalCenter: parent.verticalCenter
                                                diameter: 7
                                                color: geminiMcpPage.mcpNeedsYouCount > 0 ? Theme.warning
                                                    : geminiMcpPage.mcpRunningCount > 0 ? Theme.success
                                                    : geminiMcpPage.mcpTotalCount > 0 ? Theme.accent
                                                    : Theme.inkFaint
                                                idle: geminiMcpPage.mcpTotalCount === 0
                                                syncing: geminiMcpPage.mcpNeedsYouCount === 0 && geminiMcpPage.mcpRunningCount > 0
                                            }
                                            Label {
                                                objectName: "geminiMcpOrchestrationSummaryText"
                                                anchors.verticalCenter: parent.verticalCenter
                                                font.pixelSize: 12
                                                font.weight: geminiMcpPage.mcpTotalCount > 0 ? Font.DemiBold : Font.Medium
                                                font.features: ({ "tnum": 1 })
                                                color: geminiMcpPage.mcpNeedsYouCount > 0 ? Theme.warning
                                                    : geminiMcpPage.mcpRunningCount > 0 ? Theme.success
                                                    : geminiMcpPage.mcpTotalCount > 0 ? Theme.accent
                                                    : Theme.inkMuted
                                                text: geminiMcpPage.mcpNeedsYouCount > 0 ? (geminiMcpPage.mcpNeedsYouCount + " 项待确认")
                                                    : geminiMcpPage.mcpRunningCount > 0 ? (geminiMcpPage.mcpRunningCount + " 个执行中")
                                                    : geminiMcpPage.mcpTotalCount > 0 ? ("共 " + geminiMcpPage.mcpTotalCount + " 项")
                                                    : "等待派工"
                                            }
                                        }
                                    }
                                    Item { Layout.fillWidth: true }
                                    ActionButton {
                                        objectName: "openWorkbenchFromGeminiMcpBtn"
                                        symbol: "open_in_new"
                                        text: "打开工作台"
                                        primary: geminiMcpPage.mcpNeedsYouCount > 0
                                        implicitHeight: 34
                                        font.pixelSize: Theme.caption
                                        onClicked: window.selectPage(7)
                                    }
                                }

                                Label {
                                    objectName: "geminiMcpOrchestrationEmpty"
                                    visible: geminiMcpPage.mcpDispatchedItems.length === 0
                                    Layout.fillWidth: true
                                    wrapMode: Text.WordWrap
                                    color: Theme.inkMuted
                                    font.pixelSize: 12
                                    text: "尚未收到由 Gemini MCP 派发或跟踪的编码任务。你可以在 Gemini 对话中直接让它巡检仓库、查询订阅配额，或在隔离工作树中并行拉起本机编码 Agent，实时进展与审批会在此处和工作台同步呈现。"
                                }

                                ColumnLayout {
                                    objectName: "geminiMcpTasksList"
                                    visible: geminiMcpPage.mcpDispatchedItems.length > 0
                                    Layout.fillWidth: true
                                    spacing: 8
                                    Repeater {
                                        model: geminiMcpPage.mcpDispatchedItems
                                        delegate: Rectangle {
                                            id: mcpTaskRow
                                            required property var modelData
                                            readonly property int orbisSurfaceLevel: 1
                                            readonly property bool hasSessionTarget: String(modelData.sessionId || "").trim().length > 0
                                                || String(modelData.runtimeId || "").trim().length > 0
                                            readonly property bool hasDiff: modelData.diffAdditions != null || modelData.diffDeletions != null
                                            readonly property string detailText: geminiMcpPage.mcpTaskDetail(modelData)
                                            objectName: "geminiMcpTaskRow-" + String(modelData.id || "")
                                            Layout.fillWidth: true
                                            implicitHeight: mcpTaskRowLayout.implicitHeight + 22
                                            radius: Theme.radiusSm
                                            color: Theme.surfaceLift
                                            border.width: 1
                                            border.color: Qt.alpha(Theme.hairline, 0.7)

                                            RowLayout {
                                                id: mcpTaskRowLayout
                                                anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top
                                                anchors.leftMargin: 14; anchors.rightMargin: 14
                                                anchors.topMargin: 11; anchors.bottomMargin: 11
                                                spacing: 12

                                                AgentMark {
                                                    kind: String(mcpTaskRow.modelData.agentKind || "codex")
                                                    Layout.preferredWidth: 22
                                                    Layout.preferredHeight: 22
                                                    Layout.alignment: Qt.AlignTop
                                                    Layout.topMargin: 2
                                                }

                                                ColumnLayout {
                                                    Layout.fillWidth: true
                                                    Layout.minimumWidth: 0
                                                    spacing: 4

                                                    RowLayout {
                                                        Layout.fillWidth: true
                                                        spacing: 10
                                                        Label {
                                                            text: String(mcpTaskRow.modelData.title || "")
                                                            color: Theme.ink
                                                            font.pixelSize: Theme.label
                                                            font.weight: Font.DemiBold
                                                            elide: Text.ElideRight
                                                            Layout.maximumWidth: 420
                                                        }
                                                        StatusLabel {
                                                            text: geminiMcpPage.mcpTaskStatusText(mcpTaskRow.modelData)
                                                            color: geminiMcpPage.mcpTaskStatusColor(mcpTaskRow.modelData)
                                                            dotColor: geminiMcpPage.mcpTaskStatusColor(mcpTaskRow.modelData)
                                                            idle: mcpTaskRow.modelData.status === "completed" || mcpTaskRow.modelData.status === "failed"
                                                            syncing: mcpTaskRow.modelData.status === "running"
                                                            font.pixelSize: Theme.caption
                                                            font.weight: Font.DemiBold
                                                        }
                                                        Item { Layout.fillWidth: true }
                                                    }

                                                    Flow {
                                                        Layout.fillWidth: true
                                                        spacing: 8
                                                        Label {
                                                            text: AgentCatalog.botDisplayName(String(mcpTaskRow.modelData.agentKind || ""))
                                                            color: Theme.agent(String(mcpTaskRow.modelData.agentKind || "codex"))
                                                            font.pixelSize: Theme.caption
                                                            font.weight: Font.DemiBold
                                                        }
                                                        Label {
                                                            visible: mcpTaskRow.modelData.origin === "watched"
                                                            text: "跟踪会话"
                                                            color: Theme.inkMuted
                                                            font.pixelSize: Theme.caption
                                                        }
                                                        Label {
                                                            text: String(mcpTaskRow.modelData.branch || geminiMcpPage.mcpShortPath(mcpTaskRow.modelData.cwd || ""))
                                                            visible: text.length > 0
                                                            color: Theme.inkMuted
                                                            font.family: Theme.monoFont
                                                            font.pixelSize: Theme.caption
                                                            elide: Text.ElideMiddle
                                                        }
                                                        Label {
                                                            visible: mcpTaskRow.hasDiff
                                                            text: "+" + (mcpTaskRow.modelData.diffAdditions || 0) + " / -" + (mcpTaskRow.modelData.diffDeletions || 0)
                                                            color: Theme.accent
                                                            font.family: Theme.monoFont
                                                            font.pixelSize: Theme.caption
                                                            font.weight: Font.DemiBold
                                                            font.features: ({ "tnum": 1 })
                                                        }
                                                    }

                                                    Label {
                                                        visible: mcpTaskRow.detailText.length > 0
                                                        Layout.fillWidth: true
                                                        text: mcpTaskRow.detailText
                                                        textFormat: Text.PlainText
                                                        color: mcpTaskRow.modelData.status === "needs_you" ? Theme.warning : Theme.inkMuted
                                                        font.pixelSize: 12
                                                        elide: Text.ElideRight
                                                        maximumLineCount: 1
                                                    }
                                                }

                                                ActionButton {
                                                    objectName: "handleGeminiMcpTaskBtn-" + String(mcpTaskRow.modelData.id || "")
                                                    visible: mcpTaskRow.modelData.status === "needs_you"
                                                    primary: true
                                                    compact: true
                                                    pill: true
                                                    implicitHeight: 34
                                                    font.pixelSize: Theme.caption
                                                    text: "去确认"
                                                    onClicked: window.selectPage(7)
                                                }

                                                ActionButton {
                                                    objectName: "openGeminiMcpTaskBtn-" + String(mcpTaskRow.modelData.id || "")
                                                    visible: mcpTaskRow.modelData.status !== "needs_you" && mcpTaskRow.hasSessionTarget
                                                    compact: true
                                                    pill: true
                                                    implicitHeight: 34
                                                    font.pixelSize: Theme.caption
                                                    text: "查看会话"
                                                    onClicked: window.openWorkbenchItemPreview(String(mcpTaskRow.modelData.id || ""))
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        Card {
                            id: geminiMcpGuideCard
                            objectName: "geminiMcpGuideCard"
                            property bool userToggled: false
                            property bool userOpen: false
                            readonly property bool guideExpanded: userToggled ? userOpen : (host.geminiMcpAuthorizedClients === 0)
                            Layout.fillWidth: true
                            ColumnLayout {
                                anchors.fill: parent; spacing: 16
                                RowLayout {
                                    Layout.fillWidth: true; spacing: 10
                                    ColumnLayout {
                                        Layout.fillWidth: true; spacing: 2
                                        Heading { text: "接入指南"; Layout.fillWidth: true }
                                        Label {
                                            text: "6 步完成配对，无需手动配置 OAuth 密钥"
                                            color: Theme.inkMuted
                                            font.pixelSize: 12
                                            Layout.fillWidth: true
                                        }
                                    }
                                    RowTextButton {
                                        objectName: "toggleGeminiMcpGuideBtn"
                                        symbol: "info"
                                        text: geminiMcpGuideCard.guideExpanded ? "收起教程" : "展开教程"
                                        onClicked: {
                                            geminiMcpGuideCard.userOpen = !geminiMcpGuideCard.guideExpanded
                                            geminiMcpGuideCard.userToggled = true
                                        }
                                    }
                                }
                                ColumnLayout {
                                    id: geminiMcpGuidePanel
                                    objectName: "geminiMcpGuidePanel"
                                    visible: geminiMcpGuideCard.guideExpanded
                                    Layout.fillWidth: true; spacing: 16
                                    RowLayout {
                                        Layout.fillWidth: true; spacing: 10
                                        Label {
                                            text: "前置条件"
                                            color: Theme.inkMuted
                                            font.pixelSize: 12
                                            font.weight: Font.DemiBold
                                            Layout.alignment: Qt.AlignVCenter
                                        }
                                        Flow {
                                            Layout.fillWidth: true; spacing: 8
                                            Repeater {
                                                model: ["个人 Google 账号", "界面语言 English", "开启 History", "电脑浏览器添加"]
                                                delegate: Rectangle {
                                                    required property string modelData
                                                    implicitHeight: 26
                                                    implicitWidth: Theme.capsuleWidth(26, prereqLbl.implicitWidth, false, false, 0, 0)
                                                    radius: 13
                                                    color: Theme.surfaceLift
                                                    Label {
                                                        id: prereqLbl
                                                        anchors.centerIn: parent
                                                        text: modelData
                                                        color: Theme.ink
                                                        font.pixelSize: 12
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    GridLayout {
                                        id: geminiStepsGrid
                                        Layout.fillWidth: true
                                        columns: width >= 660 ? 2 : 1
                                        columnSpacing: 12
                                        rowSpacing: 12
                                        Repeater {
                                            model: [
                                                {
                                                    step: "1",
                                                    title: "开启服务并复制地址",
                                                    path: "打开上方开关 → 等待「已就绪」→ 复制地址",
                                                    note: "首次会在本机自动签发 HTTPS 证书，约 10 至 30 秒。"
                                                },
                                                {
                                                    step: "2",
                                                    title: "进入 Gemini 连接器设置",
                                                    path: "Settings → Connected Apps → Custom apps",
                                                    note: "未直接看到入口时，先点 Personal Intelligence。"
                                                },
                                                {
                                                    step: "3",
                                                    title: "粘贴地址并点击 Next",
                                                    path: "Add a custom app → 粘贴 https://.../mcp → Next",
                                                    note: "支持自动注册，无需展开 Advanced features 填密钥。"
                                                },
                                                {
                                                    step: "4",
                                                    title: "输入一次性授权码完成配对",
                                                    path: "核对 Google 回调域名 → 粘贴 8 位授权码 → 允许连接",
                                                    note: "授权码仅用一次，配对后自动作废；接新设备点「生成新授权码」。"
                                                },
                                                {
                                                    step: "5",
                                                    title: "设置工具调用权限",
                                                    path: "侧栏 Customize（未显示先点 More）→ Connectors → Orbis → App actions",
                                                    note: "确认信任后将 App actions 下工具设为 Always allow，减少重复弹窗。"
                                                },
                                                {
                                                    step: "6",
                                                    title: "在任务模式下用 @ 调用本机",
                                                    path: "切换至任务模式 → 对话框输入 @ → 选择本机 Orbis 应用",
                                                    note: "推荐任务模式下通过 @ 调用，支持文件、目录与命令，手机端同步可用。"
                                                }
                                            ]
                                            delegate: Rectangle {
                                                id: stepTile
                                                required property var modelData
                                                required property int index
                                                readonly property bool isStepDone: (index === 0 && host.geminiMcpEnabled && host.geminiMcpState === "ready")
                                                    || (index <= 3 && host.geminiMcpAuthorizedClients > 0)
                                                readonly property bool isStepCurrent: (index === 0 && !host.geminiMcpEnabled)
                                                    || (index === 1 && host.geminiMcpEnabled && host.geminiMcpState === "ready" && host.geminiMcpAuthorizedClients === 0)
                                                Layout.fillWidth: true
                                                Layout.fillHeight: true
                                                implicitHeight: stepTileCol.implicitHeight + 28
                                                radius: Theme.radiusMd
                                                color: isStepCurrent
                                                    ? Qt.alpha(Theme.accent, Theme.dark ? 0.1 : 0.05)
                                                    : Qt.alpha(Theme.ink, Theme.dark ? 0.05 : 0.028)
                                                border.width: 1
                                                border.color: isStepCurrent
                                                    ? Qt.alpha(Theme.accent, 0.45)
                                                    : Qt.alpha(Theme.hairline, 0.85)
                                                ColumnLayout {
                                                    id: stepTileCol
                                                    anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top
                                                    anchors.margins: 14
                                                    spacing: 8
                                                    RowLayout {
                                                        Layout.fillWidth: true; spacing: 8
                                                        Rectangle {
                                                            Layout.preferredWidth: 22; Layout.preferredHeight: 22
                                                            radius: 11
                                                            color: stepTile.isStepDone
                                                                ? Qt.alpha(Theme.success, Theme.dark ? 0.25 : 0.16)
                                                                : Qt.alpha(Theme.accent, Theme.dark ? 0.24 : 0.14)
                                                            SymbolIcon {
                                                                visible: stepTile.isStepDone
                                                                anchors.centerIn: parent
                                                                width: 14; height: 14
                                                                name: "check"
                                                                color: Theme.success
                                                            }
                                                            Label {
                                                                visible: !stepTile.isStepDone
                                                                anchors.centerIn: parent
                                                                text: stepTile.modelData.step
                                                                color: Theme.accent
                                                                font.pixelSize: 12
                                                                font.weight: Font.DemiBold
                                                            }
                                                        }
                                                        Label {
                                                            text: stepTile.modelData.title
                                                            color: Theme.ink
                                                            font.pixelSize: Theme.label
                                                            font.weight: Font.DemiBold
                                                            wrapMode: Text.WordWrap
                                                            Layout.fillWidth: true
                                                        }
                                                    }
                                                    Rectangle {
                                                        Layout.fillWidth: true
                                                        implicitHeight: pathLbl.implicitHeight + 10
                                                        radius: Theme.radiusXs
                                                        color: Qt.alpha(Theme.accent, Theme.dark ? 0.13 : 0.075)
                                                        Label {
                                                            id: pathLbl
                                                            anchors.fill: parent
                                                            anchors.leftMargin: 10; anchors.rightMargin: 10
                                                            anchors.topMargin: 5; anchors.bottomMargin: 5
                                                            text: stepTile.modelData.path
                                                            color: Theme.accent
                                                            font.pixelSize: 12
                                                            font.weight: Font.Medium
                                                            wrapMode: Text.WordWrap
                                                        }
                                                    }
                                                    Label {
                                                        text: stepTile.modelData.note
                                                        color: Theme.inkMuted
                                                        font.pixelSize: 12
                                                        lineHeight: 1.4
                                                        wrapMode: Text.WordWrap
                                                        Layout.fillWidth: true
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline }
                                    GridLayout {
                                        Layout.fillWidth: true
                                        columns: width >= 620 ? 3 : 1
                                        columnSpacing: 14
                                        rowSpacing: 10
                                        Repeater {
                                            model: [
                                                { symbol: "lock", tag: "端到端加密", text: "私钥仅留本机，中继只转发密文，无法查看内容。" },
                                                { symbol: "shield", tag: "随时断连", text: "关开关或退出即断开；点「撤销授权」吊销全部客户端。" },
                                                { symbol: "history", tag: "会话失效", text: "授权页 15 分钟有效，超时请关旧标签页并从 Gemini 重试。" }
                                            ]
                                            delegate: ColumnLayout {
                                                required property var modelData
                                                Layout.fillWidth: true
                                                Layout.alignment: Qt.AlignTop
                                                spacing: 4
                                                RowLayout {
                                                    spacing: 6
                                                    SymbolIcon {
                                                        name: modelData.symbol
                                                        color: Theme.inkMuted
                                                        Layout.preferredWidth: 14; Layout.preferredHeight: 14
                                                    }
                                                    Label {
                                                        text: modelData.tag
                                                        color: Theme.ink
                                                        font.pixelSize: 12
                                                        font.weight: Font.DemiBold
                                                    }
                                                }
                                                Label {
                                                    Layout.fillWidth: true
                                                    text: modelData.text
                                                    color: Theme.inkMuted
                                                    font.pixelSize: 12
                                                    lineHeight: 1.4
                                                    wrapMode: Text.WordWrap
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Item { Layout.preferredHeight: 30 }
                }
            }
        }
    }
    // HOST-UPDATE-PROMPT-01: proactive low-intrusion floating upgrade card across all pages.
    Item {
        id: hostUpdatePromptCard
        objectName: "hostUpdatePromptCard"
        visible: host.hostUpdatePromptVisible
        z: 51
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.margins: 28
        width: 344
        implicitHeight: updatePromptContent.implicitHeight + 36
        height: implicitHeight
        Accessible.role: Accessible.Pane
        Accessible.name: "发现新版本 v" + host.hostUpdateVersion
        Surface {
            anchors.fill: parent; anchors.margins: -14; margin: 14
            cornerRadius: Theme.radiusLg; surface: Theme.surfaceBase; shadowScale: 1.0
        }
        ColumnLayout {
            id: updatePromptContent
            anchors.fill: parent; anchors.margins: 18; spacing: 10
            RowLayout {
                Layout.fillWidth: true; spacing: 8
                SymbolIcon { name: "download"; color: Theme.accent; Layout.preferredWidth: 18; Layout.preferredHeight: 18 }
                Heading { objectName: "hostUpdatePromptTitle"; text: "发现新版本 v" + host.hostUpdateVersion; Layout.fillWidth: true }
                SoftToolButton {
                    objectName: "hostUpdatePromptDismiss"
                    symbol: "close"
                    implicitWidth: 32; implicitHeight: 32
                    enabled: !host.hostUpdating && !host.exiting
                    Accessible.name: "关闭更新提醒"
                    onClicked: host.dismissHostUpdatePrompt()
                }
            }
            Hint {
                objectName: "hostUpdatePromptSummary"
                Layout.fillWidth: true
                text: "当前版本 v" + host.version + "，点击升级将自动校验安装包并完成替换。"
            }
            RowLayout {
                Layout.fillWidth: true; Layout.topMargin: 4; spacing: 8
                ActionButton {
                    objectName: "hostUpdatePromptAction"
                    Layout.fillWidth: true
                    primary: true
                    symbol: "download"
                    loading: host.hostUpdating
                    enabled: !host.hostUpdating && !host.exiting
                    text: host.hostUpdating ? "正在升级…" : "立即升级"
                    onClicked: host.updateHost()
                }
                ActionButton {
                    objectName: "hostUpdatePromptLater"
                    enabled: !host.hostUpdating && !host.exiting
                    text: "稍后"
                    onClicked: host.deferHostUpdatePrompt()
                }
            }
        }
    }
    // HOST-STAR-02: low-intrusion floating GitHub Star prompt once Host is activated, paired and connected.
    Item {
        id: githubStarPromptCard
        objectName: "githubStarPromptCard"
        visible: host.githubStarPromptVisible && !host.hostUpdatePromptVisible
        z: 50
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.margins: 28
        width: 332
        implicitHeight: starPromptContent.implicitHeight + 36
        height: implicitHeight
        Accessible.role: Accessible.Pane
        Accessible.name: host.githubStarPromptCompleted ? "已经为 Orbis 点好 Star" : "在 GitHub 上为 Orbis 点 Star"
        Surface {
            anchors.fill: parent; anchors.margins: -14; margin: 14
            cornerRadius: Theme.radiusLg; surface: Theme.surfaceBase; shadowScale: 1.0
        }
        ColumnLayout {
            id: starPromptContent
            anchors.fill: parent; anchors.margins: 18; spacing: 10
            RowLayout {
                Layout.fillWidth: true; spacing: 8
                SymbolIcon { name: "star.fill"; color: Theme.warning; Layout.preferredWidth: 18; Layout.preferredHeight: 18 }
                Heading { objectName: "githubStarPromptTitle"; text: host.githubStarPromptCompleted ? "感谢支持 Orbis" : "喜欢 Orbis 吗？"; Layout.fillWidth: true }
                SoftToolButton {
                    objectName: "githubStarPromptDismiss"
                    symbol: "close"
                    implicitWidth: 32; implicitHeight: 32
                    enabled: host.githubStarState !== "starring"
                    Accessible.name: "关闭提醒"
                    onClicked: host.dismissGitHubStarPrompt()
                }
            }
            Hint {
                objectName: "githubStarPromptSummary"
                Layout.fillWidth: true
                text: host.githubStarPromptCompleted
                    ? "已在 GitHub 为 Orbis 点好 Star，感谢支持。"
                    : "Orbis 是开源项目，点个 Star 能帮更多开发者发现它。"
            }
            RowLayout {
                Layout.fillWidth: true; Layout.topMargin: 4; spacing: 8
                ActionButton {
                    objectName: "githubStarPromptAction"
                    Layout.fillWidth: true
                    primary: !host.githubStarPromptCompleted
                    symbol: host.githubStarPromptCompleted ? "check"
                        : host.githubStarState === "web" ? "open_in_new"
                        : "star.fill"
                    loading: host.githubStarState === "starring"
                    enabled: host.githubStarState !== "starring" && !host.githubStarPromptCompleted
                    text: host.githubStarPromptCompleted ? "已 Star，感谢支持"
                        : host.githubStarState === "starring" ? "正在 Star…"
                        : host.githubStarState === "web" ? "打开 GitHub"
                        : "Star on GitHub"
                    onClicked: host.starOnGitHub(true)
                }
                ActionButton {
                    objectName: "githubStarPromptLater"
                    visible: !host.githubStarPromptCompleted
                    enabled: host.githubStarState !== "starring"
                    text: "稍后"
                    onClicked: host.deferGitHubStarPrompt()
                }
            }
        }
    }
    // HOST-STAR-03: F3 short-feedback Notice toast (4000ms hold, z-toast: 60) confirming Star completion or already-starred status.
    Item {
        id: githubStarNoticeToast
        objectName: "githubStarNoticeToast"
        visible: host.githubStarNotice.length > 0 && !host.hostUpdatePromptVisible
        z: 60
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.margins: 28
        width: Math.min(368, Math.max(256, starNoticeRow.implicitWidth + 28))
        implicitHeight: Math.max(52, starNoticeRow.implicitHeight + 16)
        height: implicitHeight
        Accessible.role: Accessible.AlertMessage
        Accessible.name: host.githubStarNotice
        Surface {
            anchors.fill: parent; anchors.margins: -12; margin: 12
            cornerRadius: Theme.radiusMd; surface: Theme.surfaceBase; shadowScale: 1.0
        }
        RowLayout {
            id: starNoticeRow
            anchors.fill: parent; anchors.leftMargin: 16; anchors.rightMargin: 8; spacing: 10
            SymbolIcon {
                name: host.githubStarState === "starred" ? "star.fill" : "info"
                color: host.githubStarState === "starred" ? Theme.warning : Theme.inkMuted
                Layout.preferredWidth: 18; Layout.preferredHeight: 18
            }
            Label {
                objectName: "githubStarNoticeLabel"
                text: host.githubStarNotice
                color: Theme.ink
                font.pixelSize: Theme.label
                font.weight: Font.Medium
                wrapMode: Text.Wrap
                Layout.fillWidth: true
            }
            SoftToolButton {
                objectName: "githubStarNoticeDismiss"
                symbol: "close"
                implicitWidth: 32; implicitHeight: 32
                Accessible.name: "关闭提示"
                onClicked: host.dismissGitHubStarNotice()
            }
        }
    }
    // HOST-EXIT-01 / HOST-UPDATE-01 share the same confirmation and asynchronous cleanup.
    SoftDialog {
        id: exitDialog; objectName: "hostExitDialog"; title: "退出 Orbis？"
        anchors.centerIn: parent; modal: true; width: 500
        closePolicy: Popup.CloseOnEscape
        Hint { width: parent.width; text: "手机连接将断开，Host 管理的后台（包括 DeepSeek Web）将关闭，正在运行的任务会中断。" }
        footer: SoftDialogButtons {
            ActionButton { objectName: "cancelHostExit"; text: "取消"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole }
            ActionButton { objectName: "confirmHostExit"; text: "停止并退出"; danger: true; DialogButtonBox.buttonRole: DialogButtonBox.AcceptRole }
            onAccepted: exitDialog.accept(); onRejected: exitDialog.reject()
        }
        onAccepted: host.confirmExit()
        onRejected: host.cancelExit()
    }
    SoftDialog {
        id: installerExitDialog; objectName: "installerExitDialog"; title: "停止后台并安装新版 Host？"
        anchors.centerIn: parent; modal: true; width: 500; closePolicy: Popup.CloseOnEscape
        Hint { width: parent.width; text: "手机连接将断开，Host 管理的后台（包括 DeepSeek Web）将关闭，正在运行的任务会中断。" }
        footer: SoftDialogButtons {
            ActionButton { text: "取消"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole }
            ActionButton { text: "停止并安装"; danger: true; DialogButtonBox.buttonRole: DialogButtonBox.AcceptRole }
            onAccepted: installerExitDialog.accept(); onRejected: installerExitDialog.reject()
        }
        onAccepted: host.confirmExit()
        onRejected: host.cancelExit()
    }
    SoftDialog {
        id: hostUpdateDialog; objectName: "hostUpdateDialog"
        title: host.hostUpdateVersion.length > 0 ? "升级到 Orbis Host v" + host.hostUpdateVersion + "？" : "安装新版 Host？"
        anchors.centerIn: parent; modal: true; width: 500
        closePolicy: Popup.CloseOnEscape
        ColumnLayout { width: parent.width; spacing: 12
            Hint { text: "下载完成后将断开手机连接，停止 Host 管理的后台并退出。DeepSeek Web 中的任务会中断。"; Layout.fillWidth: true }
            Hint { visible: Qt.platform.os === "osx"; text: "退出后将自动校验并替换当前应用，完成后重新打开 Orbis；若安装目录无写入权限则打开更新包。"; Layout.fillWidth: true }
        }
        footer: SoftDialogButtons {
            ActionButton { objectName: "cancelHostUpdate"; text: "取消"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole }
            ActionButton { objectName: "confirmHostUpdate"; text: "下载并更新"; primary: true; DialogButtonBox.buttonRole: DialogButtonBox.AcceptRole }
            onAccepted: hostUpdateDialog.accept(); onRejected: hostUpdateDialog.reject()
        }
        onAccepted: host.confirmHostUpdate()
    }
    SoftDialog {
        id: exitProgressDialog; objectName: "hostExitProgressDialog"; title: "正在停止相关后台…"
        anchors.centerIn: parent; modal: true; width: 420; closePolicy: Popup.NoAutoClose
        RowLayout { width: parent.width; spacing: 12
            BusyIndicator { running: host.exiting }
            Hint { text: "正在保存状态并关闭后台任务"; Layout.fillWidth: true }
        }
    }
    SoftDialog {
        id: appDownloadDialog
        objectName: "appDownloadDialog"
        property string platform: "android"
        title: platform === "ios" ? "Orbis iOS · TestFlight" : "Orbis Android"
        anchors.centerIn: parent
        width: 370
        modal: true
        footer: SoftDialogButtons { ActionButton { text: "关闭"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole } onRejected: appDownloadDialog.reject() }
        ColumnLayout {
            width: parent.width; spacing: 12
            Label { text: appDownloadDialog.platform === "ios" ? "扫描下方二维码加入测试" : "扫描下方二维码下载"; Layout.alignment: Qt.AlignHCenter; color: Theme.inkMuted; font.pixelSize: Theme.label }
            Image {
                objectName: "appDownloadQrImage"
                source: appDownloadDialog.platform === "ios" ? host.iosAppDownloadQr : host.appDownloadQr
                sourceSize.width: 320; sourceSize.height: 320
                Layout.preferredWidth: 320; Layout.preferredHeight: 320
                Layout.alignment: Qt.AlignHCenter
                fillMode: Image.PreserveAspectFit
                smooth: false
                mipmap: false
            }
        }
    }
    SoftDialog {
        id: pairDialog
        title: "用手机扫描二维码"
        anchors.centerIn: parent
        width: 430
        modal: true
        footer: SoftDialogButtons { ActionButton { text: "关闭"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole } onRejected: pairDialog.reject() }
        onRejected: host.cancelPair()
        ColumnLayout {
            width: parent.width; spacing: 16
            Image { source: host.qr; Layout.preferredWidth: 300; Layout.preferredHeight: 300; Layout.alignment: Qt.AlignHCenter }
            Label { text: "二维码将在 " + host.pairSeconds + " 秒后失效"; Layout.alignment: Qt.AlignHCenter; color: Theme.inkMuted }
        }
    }
    SoftDialog {
        // HOST-ACT-16: the always-available activation when this Host ID cannot be restored.
        id: newComputerDialog; title: "作为新电脑激活？"; anchors.centerIn: parent; modal: true; width: 410
        footer: SoftDialogButtons { ActionButton { text: "取消"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole } ActionButton { objectName: "confirmNewComputer"; text: "作为新电脑激活"; danger: true; enabled: host.bridgeReady && !host.busy; DialogButtonBox.buttonRole: DialogButtonBox.AcceptRole } onAccepted: newComputerDialog.accept(); onRejected: newComputerDialog.reject() }
        Label { width: parent.width; text: "已配对的手机需要重新添加。"; wrapMode: Text.WordWrap }
        onAccepted: host.replaceIdentity()
    }
    SoftDialog {
        id: revokeDialog; title: "撤销这台手机的配对？"; anchors.centerIn: parent; modal: true; width: 410
        footer: SoftDialogButtons { ActionButton { text: "取消"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole } ActionButton { text: "撤销配对"; danger: true; DialogButtonBox.buttonRole: DialogButtonBox.AcceptRole } onAccepted: revokeDialog.accept(); onRejected: revokeDialog.reject() }
        Label { width: parent.width; text: "连接会立即失效。"; wrapMode: Text.WordWrap }
        onAccepted: host.revoke(window.revokeId)
    }
    Timer { id: agentFeedbackExpiry; interval: 4000; onTriggered: window.agentFeedback = ({}) }
    Connections {
        target: host
        function onAgentWriteFeedback(kinds, status, revision) {
            if (status === "enabled") return
            window.agentFeedback = {kinds: kinds, status: status, revision: revision}
            agentFeedbackExpiry.restart()
        }
        function onAgentReviewsRequested(kinds, reviews, revision) {
            disableAgentDialog.kinds = kinds
            disableAgentDialog.reviews = reviews
            disableAgentDialog.revision = revision
            disableAgentDialog.open()
        }
        function onPaired() { if (pairDialog.opened) pairDialog.accept() }
    }
    SoftDialog {
        id: disableAgentDialog; objectName: "disableAgentDialog"; anchors.centerIn: parent; modal: true; width: 430
        property var kinds: []
        property var reviews: []
        property double revision: -1
        title: kinds.length > 1 ? "停用 " + kinds.length + " 个 Agent？" : "停用 " + (window.agentRows.find(row => row.kind === kinds[0])?.label || "Agent") + "？"
        contentItem: ScrollView {
            implicitHeight: Math.min(360, reviewDetails.implicitHeight + 6)
            contentWidth: availableWidth
            ColumnLayout {
                id: reviewDetails
                width: parent.width; spacing: 10
                Hint { text: "这些会话将不再同步到 Orbis，电脑上照常运行。"; Layout.fillWidth: true }
                Hint { visible: disableAgentDialog.kinds.length > 1; text: disableAgentDialog.kinds.map(kind => window.agentRows.find(row => row.kind === kind)?.label || kind).join("、"); Layout.fillWidth: true }
                Repeater {
                    model: disableAgentDialog.reviews
                    delegate: ColumnLayout {
                        id: reviewGroup
                        required property var modelData
                        Layout.fillWidth: true; spacing: 4
                        Hint { text: window.agentRows.find(row => row.kind === reviewGroup.modelData.kind)?.label || reviewGroup.modelData.kind; visible: disableAgentDialog.reviews.length > 1; Layout.fillWidth: true }
                        Repeater { model: reviewGroup.modelData.sessions || []; delegate: Label { required property string modelData; text: "• " + modelData; textFormat: Text.PlainText; color: Theme.ink; wrapMode: Text.Wrap; Layout.fillWidth: true } }
                        Hint { visible: reviewGroup.modelData.total > reviewGroup.modelData.sessions.length; text: "另外 " + (reviewGroup.modelData.total - reviewGroup.modelData.sessions.length) + " 个" }
                    }
                }
                Hint { visible: host.agentEnablement.revision !== disableAgentDialog.revision; text: "设置已变化，请重新发起停用。"; color: Theme.warning }
            }
        }
        footer: SoftDialogButtons {
            ActionButton { text: "取消"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole }
            ActionButton { text: "停用"; danger: true; enabled: window.canEditAgent && disableAgentDialog.reviews.length > 0 && host.agentEnablement.revision === disableAgentDialog.revision; DialogButtonBox.buttonRole: DialogButtonBox.AcceptRole }
            onAccepted: disableAgentDialog.accept(); onRejected: disableAgentDialog.reject()
        }
        onAccepted: host.confirmAgentReviews()
        onRejected: host.dismissAgentReviews()
    }
    SoftDialog {
        id: agentProviderConfirm; anchors.centerIn: parent; modal: true; width: 430
        property var profile: null
        property string group: ""
        readonly property bool fresh: !!profile && window.detailProviderGroup === group && window.detailPowered && !window.detailChange && host.providerKind === group && host.providers.some(row => row.id === profile.id && row.name === profile.name && !row.enabled)
        title: "切换到 " + (profile ? profile.name : "") + "？"
        contentItem: Hint { text: "已有会话可能需要重新打开。"; width: parent.width }
        footer: SoftDialogButtons {
            ActionButton { text: "取消"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole }
            ActionButton { text: "切换"; primary: true; enabled: agentProviderConfirm.fresh && !host.busy; DialogButtonBox.buttonRole: DialogButtonBox.AcceptRole }
            onAccepted: agentProviderConfirm.accept(); onRejected: agentProviderConfirm.reject()
        }
        onAccepted: if (fresh && !host.busy) host.switchProvider(profile.id, true)
    }
    SoftDialog {
        id: restartDshDialog; title: "重启 DSH Server？"; anchors.centerIn: parent; modal: true; width: 480
        contentItem: Hint { text: "重启会断开 DSH 网页和相关会话连接，正在生成的回复可能中断。完成后从 Host 重新打开网页工作台。手动配置的外部服务需在原启动位置重启。"; width: parent.width }
        footer: SoftDialogButtons {
            ActionButton { text: "取消"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole }
            ActionButton { text: host.desiredRunning ? "重启并重新连接" : "确认重启"; enabled: host.bridgeReady && !host.busy; danger: true; DialogButtonBox.buttonRole: DialogButtonBox.AcceptRole }
            onAccepted: restartDshDialog.accept(); onRejected: restartDshDialog.reject()
        }
        onAccepted: host.restartDshServer()
    }
    SoftDialog {
        id: agentEntryDialog
        objectName: "agentEntryDialog"
        property string kind: ""
        property string error: ""
        readonly property bool saving: window.activityKinds.indexOf("agentEntry") >= 0
        title: "指定 " + window.agentName(kind) + " 路径"
        anchors.centerIn: parent; modal: true; width: 540
        closePolicy: saving ? Popup.NoAutoClose : Popup.CloseOnEscape | Popup.CloseOnPressOutside
        onOpened: agentEntryPath.forceActiveFocus()
        Connections {
            target: host
            function onAgentEntryFinished(kind, error) {
                if (!agentEntryDialog.visible || agentEntryDialog.kind !== kind) return
                if (error) agentEntryDialog.error = error
                else agentEntryDialog.close()
            }
        }
        ColumnLayout { width: parent.width; spacing: 12
            Hint {
                Layout.fillWidth: true
                readonly property string cli: agentEntryDialog.kind
                text: "在终端运行 " + (Qt.platform.os === "windows" ? "where.exe " : "command -v ") + cli + "，粘贴返回的 CLI 绝对路径。"
            }
            Field { id: agentEntryPath; objectName: "agentEntryPath"; Layout.fillWidth: true; marksProviderDirty: false; placeholderText: "CLI 绝对路径"; enabled: !agentEntryDialog.saving && !host.agentInstalling; onTextEdited: agentEntryDialog.error = "" }
            Hint { visible: !!agentEntryDialog.error; text: agentEntryDialog.error; Layout.fillWidth: true; color: Theme.warning }
        }
        footer: SoftDialogActions {
            Item { Layout.fillWidth: true }
            ActionButton { text: "恢复自动检测"; visible: !!host.agentEntryOverrides[agentEntryDialog.kind]; enabled: host.bridgeReady && !agentEntryDialog.saving && !host.agentInstalling; onClicked: { agentEntryDialog.error = ""; host.selectAgentEntry(agentEntryDialog.kind, "") } }
            ActionButton { text: "取消"; enabled: !agentEntryDialog.saving; onClicked: agentEntryDialog.close() }
            ActionButton { text: "验证并保存"; primary: true; enabled: host.bridgeReady && !agentEntryDialog.saving && !host.agentInstalling && !!agentEntryPath.text.trim(); loading: agentEntryDialog.saving; onClicked: { agentEntryDialog.error = ""; host.selectAgentEntry(agentEntryDialog.kind, agentEntryPath.text.trim()) } }
        }
    }
    component GeminiWebGuidePanel: ColumnLayout {
        id: guideRoot
        property bool inDialog: false
        property bool showHeader: true
        property bool userToggled: false
        property bool userOpen: false
        readonly property bool guideExpanded: !showHeader ? true : (userToggled ? userOpen : !window.geminiWebExtensionOnline())
        readonly property var browser: window.currentGeminiWebBrowser()
        readonly property bool isEdge: browser.kind === "edge"
        readonly property bool extReady: !!(host.geminiWeb && host.geminiWeb.extensionPath)
        spacing: 14

        RowLayout {
            visible: guideRoot.showHeader
            Layout.fillWidth: true
            spacing: 10
            ColumnLayout {
                Layout.fillWidth: true
                spacing: 2
                Heading { text: "接入指南"; Layout.fillWidth: true }
                Label {
                    text: "4 步完成浏览器扩展配对，无需手动配置端口或密钥"
                    color: Theme.inkMuted
                    font.pixelSize: 12
                    wrapMode: Text.WordWrap
                    Layout.fillWidth: true
                }
            }
            RowTextButton {
                objectName: "toggleGeminiWebGuideBtn"
                symbol: "info"
                text: guideRoot.guideExpanded ? "收起教程" : "展开教程"
                onClicked: {
                    guideRoot.userOpen = !guideRoot.guideExpanded
                    guideRoot.userToggled = true
                }
            }
        }

        ColumnLayout {
            objectName: guideRoot.inDialog ? "geminiWebSetupGuidePanel" : "geminiWebGuidePanel"
            visible: guideRoot.guideExpanded
            Layout.fillWidth: true
            spacing: 12

            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Label {
                    text: "前置条件"
                    color: Theme.inkMuted
                    font.pixelSize: 12
                    font.weight: Font.DemiBold
                    Layout.alignment: Qt.AlignVCenter
                }
                Flow {
                    Layout.fillWidth: true
                    spacing: 8
                    Repeater {
                        model: [
                            "Chrome / Edge 浏览器",
                            guideRoot.isEdge ? "开启开发人员模式" : "开启右上角开发者模式",
                            "直接拖入整个文件夹",
                            "已登录 Google 账号"
                        ]
                        delegate: Rectangle {
                            required property string modelData
                            implicitHeight: 26
                            implicitWidth: Theme.capsuleWidth(26, gwPrereqLbl.implicitWidth, false, false, 0, 0)
                            radius: 13
                            color: Qt.alpha(Theme.ink, Theme.dark ? 0.08 : 0.05)
                            border.width: 1
                            border.color: Qt.alpha(Theme.hairline, 0.9)
                            Label {
                                id: gwPrereqLbl
                                anchors.centerIn: parent
                                text: modelData
                                color: Theme.ink
                                font.pixelSize: 12
                            }
                        }
                    }
                }
            }

            RowLayout {
                objectName: guideRoot.inDialog ? "geminiWebSetupBrowserPicker" : "geminiWebGuideBrowserPicker"
                visible: !window.geminiWebExtensionOnline() && window.geminiWebBrowserOptions().length > 1
                Layout.fillWidth: true
                spacing: 10
                Label {
                    text: "目标浏览器"
                    color: Theme.inkMuted
                    font.pixelSize: 12
                    font.weight: Font.DemiBold
                }
                Flow {
                    Layout.fillWidth: true
                    spacing: 8
                    Repeater {
                        model: window.geminiWebBrowserOptions()
                        delegate: ActionButton {
                            required property var modelData
                            objectName: (guideRoot.inDialog ? "geminiWebBrowserOption_" : "geminiWebGuideBrowserOption_") + modelData.kind
                            compact: true
                            text: modelData.label || modelData.shortLabel || modelData.kind
                            primary: modelData.kind === window.effectiveGeminiWebBrowserKind()
                            onClicked: window.selectedGeminiWebBrowser = modelData.kind
                        }
                    }
                }
            }

            GridLayout {
                id: geminiWebStepsGrid
                Layout.fillWidth: true
                columns: width >= 500 ? 2 : 1
                columnSpacing: 12
                rowSpacing: 12

                // Step 1: Open browser extensions page
                Rectangle {
                    id: gwStep1Tile
                    readonly property bool isStepDone: window.geminiWebExtensionOnline() || window.geminiWebSetupOpenedOnce
                    readonly property bool isStepCurrent: !window.geminiWebExtensionOnline() && !window.geminiWebSetupOpenedOnce
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    implicitHeight: gwStep1Col.implicitHeight + 26
                    radius: Theme.radiusMd
                    color: isStepCurrent
                        ? Qt.alpha(Theme.accent, Theme.dark ? 0.10 : 0.05)
                        : Qt.alpha(Theme.ink, Theme.dark ? 0.05 : 0.028)
                    border.width: 1
                    border.color: isStepCurrent
                        ? Qt.alpha(Theme.accent, 0.45)
                        : Qt.alpha(Theme.hairline, 0.85)
                    ColumnLayout {
                        id: gwStep1Col
                        anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top
                        anchors.margins: 13
                        spacing: 8
                        RowLayout {
                            Layout.fillWidth: true; spacing: 8
                            Rectangle {
                                Layout.preferredWidth: 22; Layout.preferredHeight: 22; radius: 11
                                color: gwStep1Tile.isStepDone
                                    ? Qt.alpha(Theme.success, Theme.dark ? 0.25 : 0.16)
                                    : Qt.alpha(Theme.accent, Theme.dark ? 0.24 : 0.14)
                                SymbolIcon {
                                    visible: gwStep1Tile.isStepDone
                                    anchors.centerIn: parent; width: 14; height: 14
                                    name: "check"; color: Theme.success
                                }
                                Label {
                                    visible: !gwStep1Tile.isStepDone
                                    anchors.centerIn: parent; text: "1"
                                    color: Theme.accent; font.pixelSize: 12; font.weight: Font.DemiBold
                                }
                            }
                            Label {
                                text: "打开 " + guideRoot.browser.label + " 扩展页"
                                color: Theme.ink; font.pixelSize: Theme.label; font.weight: Font.DemiBold
                                wrapMode: Text.WordWrap; Layout.fillWidth: true
                            }
                        }
                        Rectangle {
                            Layout.fillWidth: true
                            implicitHeight: gwPath1.implicitHeight + 10
                            radius: Theme.radiusXs
                            color: Qt.alpha(Theme.accent, Theme.dark ? 0.13 : 0.075)
                            Label {
                                id: gwPath1
                                anchors.fill: parent
                                anchors.leftMargin: 10; anchors.rightMargin: 10
                                anchors.topMargin: 5; anchors.bottomMargin: 5
                                text: "点下方打开浏览器 → 顶部地址栏粘贴 " + guideRoot.browser.extensionsUrl + " 回车"
                                color: Theme.accent; font.pixelSize: 12; font.weight: Font.Medium
                                wrapMode: Text.WordWrap
                            }
                        }
                        Label {
                            text: "自动识别系统默认 Chromium 浏览器，点击按钮即自动复制地址并拉起浏览器。"
                            color: Theme.inkMuted; font.pixelSize: 12; lineHeight: 1.35
                            wrapMode: Text.WordWrap; Layout.fillWidth: true
                        }
                        Flow {
                            Layout.fillWidth: true; spacing: 8
                            ActionButton {
                                objectName: guideRoot.inDialog ? "geminiWebSetupOpenBrowser" : "geminiWebGuideOpenBrowser"
                                compact: !guideRoot.inDialog
                                text: "复制地址并打开 " + (guideRoot.browser.shortLabel || guideRoot.browser.label)
                                symbol: "open_in_new"
                                primary: !window.geminiWebExtensionOnline() && !window.geminiWebSetupOpenedOnce
                                enabled: host.bridgeReady && host.desiredRunning
                                onClicked: {
                                    window.geminiWebSetupOpenedOnce = true
                                    host.openGeminiWebExtensionSetup(window.selectedGeminiWebBrowser)
                                }
                            }
                            ActionButton {
                                objectName: guideRoot.inDialog ? "geminiWebSetupCopyUrl" : "geminiWebGuideCopyUrl"
                                compact: !guideRoot.inDialog
                                text: "仅复制 " + guideRoot.browser.extensionsUrl
                                symbol: "content_copy"
                                onClicked: host.copyText(guideRoot.browser.extensionsUrl)
                            }
                        }
                    }
                }

                // Step 2: Turn on top-right Developer Mode toggle (CRITICAL REMINDER)
                Rectangle {
                    id: gwStep2Tile
                    objectName: guideRoot.inDialog ? "geminiWebSetupDevModeCard" : "geminiWebGuideDevModeCard"
                    readonly property bool isStepDone: window.geminiWebExtensionOnline()
                    readonly property bool isStepCurrent: !window.geminiWebExtensionOnline()
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    implicitHeight: gwStep2Col.implicitHeight + 26
                    radius: Theme.radiusMd
                    color: isStepCurrent
                        ? Qt.alpha(Theme.warning, Theme.dark ? 0.13 : 0.08)
                        : Qt.alpha(Theme.ink, Theme.dark ? 0.05 : 0.028)
                    border.width: 1
                    border.color: isStepCurrent
                        ? Qt.alpha(Theme.warning, 0.42)
                        : Qt.alpha(Theme.hairline, 0.85)
                    ColumnLayout {
                        id: gwStep2Col
                        anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top
                        anchors.margins: 13
                        spacing: 8
                        RowLayout {
                            Layout.fillWidth: true; spacing: 8
                            Rectangle {
                                Layout.preferredWidth: 22; Layout.preferredHeight: 22; radius: 11
                                color: gwStep2Tile.isStepDone
                                    ? Qt.alpha(Theme.success, Theme.dark ? 0.25 : 0.16)
                                    : Qt.alpha(Theme.accent, Theme.dark ? 0.24 : 0.14)
                                SymbolIcon {
                                    visible: gwStep2Tile.isStepDone
                                    anchors.centerIn: parent; width: 14; height: 14
                                    name: "check"; color: Theme.success
                                }
                                Label {
                                    visible: !gwStep2Tile.isStepDone
                                    anchors.centerIn: parent; text: "2"
                                    color: Theme.accent; font.pixelSize: 12; font.weight: Font.DemiBold
                                }
                            }
                            Label {
                                objectName: guideRoot.inDialog ? "geminiWebSetupDevModeTitle" : "geminiWebGuideDevModeTitle"
                                text: guideRoot.isEdge ? "开启「开发人员模式」开关" : "开启右上角「开发者模式」"
                                color: Theme.ink; font.pixelSize: Theme.label; font.weight: Font.DemiBold
                                wrapMode: Text.WordWrap; Layout.fillWidth: true
                            }
                            Rectangle {
                                objectName: guideRoot.inDialog ? "geminiWebSetupDevModeBadge" : "geminiWebGuideDevModeBadge"
                                implicitWidth: gwDevBadgeRow.implicitWidth + 16
                                implicitHeight: 26
                                radius: 13
                                color: Theme.surfaceBase
                                border.width: 1
                                border.color: Qt.alpha(Theme.accent, 0.40)
                                RowLayout {
                                    id: gwDevBadgeRow
                                    anchors.centerIn: parent
                                    spacing: 6
                                    Label {
                                        font.pixelSize: 11
                                        font.weight: Font.DemiBold
                                        color: Theme.ink
                                        text: guideRoot.isEdge ? "开发人员模式" : "右上角 · 开发者模式"
                                    }
                                    Rectangle {
                                        implicitWidth: 26; implicitHeight: 14; radius: 7
                                        color: Theme.accent
                                        Rectangle {
                                            width: 10; height: 10; radius: 5
                                            anchors.right: parent.right; anchors.rightMargin: 2
                                            anchors.verticalCenter: parent.verticalCenter
                                            color: "#ffffff"
                                        }
                                    }
                                }
                            }
                        }
                        Rectangle {
                            Layout.fillWidth: true
                            implicitHeight: gwPath2.implicitHeight + 10
                            radius: Theme.radiusXs
                            color: Qt.alpha(Theme.accent, Theme.dark ? 0.13 : 0.075)
                            Label {
                                id: gwPath2
                                anchors.fill: parent
                                anchors.leftMargin: 10; anchors.rightMargin: 10
                                anchors.topMargin: 5; anchors.bottomMargin: 5
                                text: guideRoot.isEdge
                                    ? "扩展页右上角（或左侧栏）→ 打开「开发人员模式」开关"
                                    : "扩展管理页右上角 → 打开「开发者模式」开关"
                                color: Theme.accent; font.pixelSize: 12; font.weight: Font.Medium
                                wrapMode: Text.WordWrap
                            }
                        }
                        Label {
                            text: "必开：未开启该开关时，拖入文件夹不会安装扩展（只会当成普通目录打开）；开启后页面左上角会出现「加载已解压的扩展程序」。"
                            color: Theme.ink; font.pixelSize: 12; lineHeight: 1.35
                            wrapMode: Text.WordWrap; Layout.fillWidth: true
                        }
                    }
                }

                // Step 3: Drag highlighted chrome-extension folder into browser page
                Rectangle {
                    id: gwStep3Tile
                    readonly property bool isStepDone: window.geminiWebExtensionOnline()
                    readonly property bool isStepCurrent: !window.geminiWebExtensionOnline() && window.geminiWebSetupOpenedOnce
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    implicitHeight: gwStep3Col.implicitHeight + 26
                    radius: Theme.radiusMd
                    color: isStepCurrent
                        ? Qt.alpha(Theme.accent, Theme.dark ? 0.10 : 0.05)
                        : Qt.alpha(Theme.ink, Theme.dark ? 0.05 : 0.028)
                    border.width: 1
                    border.color: isStepCurrent
                        ? Qt.alpha(Theme.accent, 0.45)
                        : Qt.alpha(Theme.hairline, 0.85)
                    ColumnLayout {
                        id: gwStep3Col
                        anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top
                        anchors.margins: 13
                        spacing: 8
                        RowLayout {
                            Layout.fillWidth: true; spacing: 8
                            Rectangle {
                                Layout.preferredWidth: 22; Layout.preferredHeight: 22; radius: 11
                                color: gwStep3Tile.isStepDone
                                    ? Qt.alpha(Theme.success, Theme.dark ? 0.25 : 0.16)
                                    : Qt.alpha(Theme.accent, Theme.dark ? 0.24 : 0.14)
                                SymbolIcon {
                                    visible: gwStep3Tile.isStepDone
                                    anchors.centerIn: parent; width: 14; height: 14
                                    name: "check"; color: Theme.success
                                }
                                Label {
                                    visible: !gwStep3Tile.isStepDone
                                    anchors.centerIn: parent; text: "3"
                                    color: Theme.accent; font.pixelSize: 12; font.weight: Font.DemiBold
                                }
                            }
                            Label {
                                text: "拖入已高亮的扩展文件夹"
                                color: Theme.ink; font.pixelSize: Theme.label; font.weight: Font.DemiBold
                                wrapMode: Text.WordWrap; Layout.fillWidth: true
                            }
                        }
                        Rectangle {
                            Layout.fillWidth: true
                            implicitHeight: gwPath3.implicitHeight + 10
                            radius: Theme.radiusXs
                            color: Qt.alpha(Theme.accent, Theme.dark ? 0.13 : 0.075)
                            Label {
                                id: gwPath3
                                anchors.fill: parent
                                anchors.leftMargin: 10; anchors.rightMargin: 10
                                anchors.topMargin: 5; anchors.bottomMargin: 5
                                text: "点「定位扩展文件夹」→ 将选中的 chrome-extension 整个拖入扩展页"
                                color: Theme.accent; font.pixelSize: 12; font.weight: Font.Medium
                                wrapMode: Text.WordWrap
                            }
                        }
                        Label {
                            text: "无需双击点进目录内部；也可点击页面左上角「加载已解压的扩展程序」后粘贴已复制的文件夹路径。"
                            color: Theme.inkMuted; font.pixelSize: 12; lineHeight: 1.35
                            wrapMode: Text.WordWrap; Layout.fillWidth: true
                        }
                        Flow {
                            Layout.fillWidth: true; spacing: 8
                            ActionButton {
                                objectName: guideRoot.inDialog ? "geminiWebSetupRevealFolder" : "geminiWebGuideRevealFolder"
                                compact: !guideRoot.inDialog
                                text: "定位扩展文件夹"
                                symbol: "folder"
                                primary: !window.geminiWebExtensionOnline() && window.geminiWebSetupOpenedOnce
                                enabled: guideRoot.extReady
                                onClicked: host.openGeminiWebExtensionFolder()
                            }
                            ActionButton {
                                objectName: guideRoot.inDialog ? "geminiWebSetupCopyPath" : "geminiWebGuideCopyPath"
                                compact: !guideRoot.inDialog
                                text: "复制文件夹路径"
                                symbol: "content_copy"
                                enabled: guideRoot.extReady
                                onClicked: host.copyGeminiWebExtensionPath()
                            }
                        }
                    }
                }

                // Step 4: Auto-connect & session-start auto-warmup
                Rectangle {
                    id: gwStep4Tile
                    readonly property bool isStepDone: window.geminiWebExtensionOnline()
                    readonly property bool isStepCurrent: window.geminiWebExtensionOnline()
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    implicitHeight: gwStep4Col.implicitHeight + 26
                    radius: Theme.radiusMd
                    color: isStepDone
                        ? Qt.alpha(Theme.success, Theme.dark ? 0.10 : 0.05)
                        : Qt.alpha(Theme.ink, Theme.dark ? 0.05 : 0.028)
                    border.width: 1
                    border.color: isStepDone
                        ? Qt.alpha(Theme.success, 0.42)
                        : Qt.alpha(Theme.hairline, 0.85)
                    ColumnLayout {
                        id: gwStep4Col
                        anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top
                        anchors.margins: 13
                        spacing: 8
                        RowLayout {
                            Layout.fillWidth: true; spacing: 8
                            Rectangle {
                                Layout.preferredWidth: 22; Layout.preferredHeight: 22; radius: 11
                                color: gwStep4Tile.isStepDone
                                    ? Qt.alpha(Theme.success, Theme.dark ? 0.25 : 0.16)
                                    : Qt.alpha(Theme.accent, Theme.dark ? 0.24 : 0.14)
                                SymbolIcon {
                                    visible: gwStep4Tile.isStepDone
                                    anchors.centerIn: parent; width: 14; height: 14
                                    name: "check"; color: Theme.success
                                }
                                Label {
                                    visible: !gwStep4Tile.isStepDone
                                    anchors.centerIn: parent; text: "4"
                                    color: Theme.accent; font.pixelSize: 12; font.weight: Font.DemiBold
                                }
                            }
                            Label {
                                text: "自动回连并在手机 / 工作台对话"
                                color: Theme.ink; font.pixelSize: Theme.label; font.weight: Font.DemiBold
                                wrapMode: Text.WordWrap; Layout.fillWidth: true
                            }
                        }
                        Rectangle {
                            Layout.fillWidth: true
                            implicitHeight: gwPath4.implicitHeight + 10
                            radius: Theme.radiusXs
                            color: Qt.alpha(Theme.accent, Theme.dark ? 0.13 : 0.075)
                            Label {
                                id: gwPath4
                                anchors.fill: parent
                                anchors.leftMargin: 10; anchors.rightMargin: 10
                                anchors.topMargin: 5; anchors.bottomMargin: 5
                                text: "状态变为「桥已就绪 / 已连接」→ 手机或工作台直接发起会话"
                                color: Theme.accent; font.pixelSize: 12; font.weight: Font.Medium
                                wrapMode: Text.WordWrap
                            }
                        }
                        Label {
                            text: "扩展自动读取本机配对配置，无需手动填端口或密钥；起新会话时将自动在后台无感唤醒 Gemini 标签页。"
                            color: Theme.inkMuted; font.pixelSize: 12; lineHeight: 1.35
                            wrapMode: Text.WordWrap; Layout.fillWidth: true
                        }
                    }
                }
            }

            Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline }

            GridLayout {
                Layout.fillWidth: true
                columns: width >= 520 ? 3 : 1
                columnSpacing: 14
                rowSpacing: 10
                Repeater {
                    model: [
                        { symbol: "lock", tag: "本机回环隔离", text: "仅监听 127.0.0.1 随机端口与本地密钥，公网与局域网均无法访问。" },
                        { symbol: "shield", tag: "无感热更新", text: "Host 升级扩展文件后后台自动重载，无需重新拖拽或重填配置。" },
                        { symbol: "open_in_new", tag: "起会话自动唤醒", text: "记住已配对浏览器，新建或恢复会话时后台自动预热标签页。" }
                    ]
                    delegate: ColumnLayout {
                        required property var modelData
                        Layout.fillWidth: true
                        Layout.alignment: Qt.AlignTop
                        spacing: 4
                        RowLayout {
                            spacing: 6
                            SymbolIcon {
                                name: modelData.symbol
                                color: Theme.inkMuted
                                Layout.preferredWidth: 14; Layout.preferredHeight: 14
                            }
                            Label {
                                text: modelData.tag
                                color: Theme.ink
                                font.pixelSize: 12
                                font.weight: Font.DemiBold
                            }
                        }
                        Label {
                            Layout.fillWidth: true
                            text: modelData.text
                            color: Theme.inkMuted
                            font.pixelSize: 12
                            lineHeight: 1.4
                            wrapMode: Text.WordWrap
                        }
                    }
                }
            }
        }
    }
    SoftDialog {
        id: geminiWebSetupDialog
        objectName: "geminiWebSetupDialog"
        title: "Gemini Web 接入指南"
        anchors.centerIn: parent
        modal: true
        width: Math.min(720, window.width - 48)
        Connections {
            target: host
            function onGeminiWebChanged() {
                if (geminiWebSetupDialog.opened && (!host.desiredRunning || window.geminiWebState() === "disabled")) {
                    geminiWebSetupDialog.close()
                }
            }
        }
        footer: SoftDialogActions {
            Item { Layout.fillWidth: true }
            ActionButton {
                objectName: "geminiWebSetupClose"
                text: window.geminiWebExtensionOnline() ? "完成" : "稍后"
                onClicked: geminiWebSetupDialog.close()
            }
            ActionButton {
                objectName: "geminiWebSetupOpenGemini"
                visible: window.geminiWebExtensionOnline()
                text: "打开 Gemini 网页"
                symbol: "open_in_new"
                primary: true
                enabled: host.bridgeReady && host.desiredRunning && !host.busy
                onClicked: {
                    geminiWebSetupDialog.close()
                    host.openAgent("geminiWeb")
                }
            }
        }
        ColumnLayout {
            width: parent.width
            spacing: 12
            Rectangle {
                objectName: "geminiWebSetupLiveBanner"
                Layout.fillWidth: true
                implicitHeight: bannerRow.implicitHeight + 22
                radius: Theme.radiusMd
                color: Qt.alpha(window.geminiWebExtensionOnline() ? Theme.success : Theme.warning, Theme.dark ? 0.16 : 0.10)
                border.width: 1
                border.color: Qt.alpha(window.geminiWebExtensionOnline() ? Theme.success : Theme.warning, 0.28)
                RowLayout {
                    id: bannerRow
                    anchors.fill: parent
                    anchors.leftMargin: 14
                    anchors.rightMargin: 14
                    spacing: 10
                    SymbolIcon {
                        visible: window.geminiWebExtensionOnline()
                        name: "check_circle.fill"
                        color: Theme.success
                    }
                    StatusDot {
                        visible: !window.geminiWebExtensionOnline()
                        color: Theme.warning
                        syncing: true
                    }
                    Label {
                        objectName: "geminiWebSetupStatusLabel"
                        Layout.fillWidth: true
                        wrapMode: Text.WordWrap
                        font.pixelSize: Theme.body
                        font.weight: Font.Medium
                        color: window.geminiWebExtensionOnline() ? Theme.success : Theme.ink
                        text: window.geminiWebExtensionOnline()
                            ? ("已连接 " + window.currentGeminiWebBrowser().label + " 扩展，无需填写端口或密钥")
                            : "正在等待浏览器扩展回连（按下方 4 步拖入文件夹后自动完成配对）"
                    }
                }
            }
            GeminiWebGuidePanel {
                id: geminiWebDialogGuide
                Layout.fillWidth: true
                inDialog: true
                showHeader: false
            }
        }
    }
    SoftDialog {
        id: installDialog; objectName: "agentInstallDialog"; title: (window.installAgentData.installed ? "更新 " : "安装 ") + window.agentName(window.installKind) + " 到最新版本"; anchors.centerIn: parent; modal: true; width: 540
        footer: SoftDialogButtons { ActionButton { text: "取消"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole } ActionButton { objectName: "confirmAgentInstall"; text: (window.installAgentData.installed ? "更新" : "安装") + "到最新版本"; enabled: !host.agentInstalling; primary: true; DialogButtonBox.buttonRole: DialogButtonBox.AcceptRole } onAccepted: installDialog.accept(); onRejected: installDialog.reject() }
        ColumnLayout { width: parent.width; spacing: 12
            Hint { text: "当前 " + (window.installAgentData.version || "未安装") + "，目标 " + (window.installAgentData.recommendedVersion || window.installAgentData.latestVersion || "最新兼容版本"); Layout.fillWidth: true }
            Hint { visible: !!window.installAgentData.compatibilityNote; text: window.installAgentData.compatibilityNote || ""; Layout.fillWidth: true }
            Hint { visible: host.desiredRunning && host.runtimeCount > 0; text: "当前连接与运行中的后台任务不会中断"; Layout.fillWidth: true }
        }
        onAccepted: host.updateAgent(window.installKind)
    }
    SoftDialog {
        id: batchInstallDialog; title: "全部更新到最新版本"; anchors.centerIn: parent; modal: true; width: 540
        footer: SoftDialogButtons { ActionButton { text: "取消"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole } ActionButton { text: "全部更新到最新版本"; primary: true; enabled: !host.agentInstalling; DialogButtonBox.buttonRole: DialogButtonBox.AcceptRole } onAccepted: batchInstallDialog.accept(); onRejected: batchInstallDialog.reject() }
        ColumnLayout { width: parent.width; spacing: 12
            Repeater {
                model: window.batchAgentTargets()
                delegate: Hint {
                    required property var modelData
                    readonly property string targetVer: window.formatVersion(window.agentTargetVersion(modelData.kind))
                    text: window.agentName(modelData.kind) + " → " + (targetVer || "最新兼容版本")
                    Layout.fillWidth: true
                }
            }
            Hint { visible: host.desiredRunning && host.runtimeCount > 0; text: "当前连接与运行中的后台任务不会中断"; Layout.fillWidth: true }
        }
        onAccepted: host.installAllAgents("update")
    }
    SoftDialog {
        id: providerDialog; title: window.providerDraft.create ? "添加供应商" : "编辑供应商"
        anchors.centerIn: parent; modal: true; width: Math.min(900, window.width - 64); height: window.height - 64
        closePolicy: Popup.NoAutoClose
        onOpened: providerFormScroll.contentItem.contentY = 0
        contentItem: ScrollView {
            id: providerFormScroll; objectName: "providerFormScroll"
            clip: true
            contentWidth: availableWidth
            ColumnLayout { width: providerDialog.width - 48; spacing: 14
                ColumnLayout {
                    id: presetSelectorSection
                    visible: !!window.providerDraft.create && window.providerDraft.kind !== "dsh"
                    Layout.fillWidth: true; spacing: 10
                    readonly property var activeFamily: ProviderFlow.familyForPreset(host.providerPresets, window.providerDraft.presetId)
                    readonly property var visibleFamilies: ProviderFlow.presetFamilies(host.providerPresets, window.presetGroupFilter, presetSearch.text)
                    RowLayout { Layout.fillWidth: true; spacing: 8
                        Heading { text: presetExpanded.checked ? "选择知名厂商预设" : (presetSelectorSection.activeFamily ? "当前预设：" + presetSelectorSection.activeFamily.familyName : "当前预设：自定义配置"); font.pixelSize: Theme.body; Layout.fillWidth: true }
                        ActionButton {
                            visible: !!presetSelectorSection.activeFamily && !!presetSelectorSection.activeFamily.websiteUrl
                            text: "获取密钥"; symbol: "open_in_new"
                            onClicked: Qt.openUrlExternally(presetSelectorSection.activeFamily.websiteUrl)
                        }
                        ActionButton { objectName: "togglePresetPicker"; text: presetExpanded.checked ? "收起预设" : "更换厂商"; onClicked: presetExpanded.checked = !presetExpanded.checked }
                    }
                    SoftSwitch { id: presetExpanded; marksProviderDirty: false; visible: false }
                    Flow {
                        visible: !presetExpanded.checked && !!presetSelectorSection.activeFamily && presetSelectorSection.activeFamily.variants.length > 1
                        Layout.fillWidth: true; spacing: 8
                        Repeater {
                            model: presetSelectorSection.activeFamily ? presetSelectorSection.activeFamily.variants : []
                            delegate: ActionButton {
                                required property var modelData
                                text: modelData.variantLabel || modelData.name
                                primary: window.providerDraft.presetId === modelData.id
                                enabled: !host.busy
                                onClicked: window.changePreset(modelData.id)
                            }
                        }
                    }
                    RowLayout {
                        visible: presetExpanded.checked; Layout.fillWidth: true; spacing: 6
                        Repeater {
                            model: [
                                { id: "all", label: "全部" },
                                { id: "official", label: "官方与国际" },
                                { id: "cn_official", label: "国内大厂" },
                                { id: "cloud_router", label: "云与路由" },
                                { id: "local", label: "本地引擎" }
                            ]
                            delegate: ActionButton {
                                required property var modelData
                                text: modelData.label
                                primary: window.presetGroupFilter === modelData.id
                                onClicked: window.presetGroupFilter = modelData.id
                            }
                        }
                        Item { Layout.fillWidth: true }
                    }
                    Field { id: presetSearch; marksProviderDirty: false; visible: presetExpanded.checked; Layout.fillWidth: true; placeholderText: "搜索厂商名称（如 DeepSeek、Kimi、千问、OpenAI、Ollama）" }
                    ScrollView {
                        id: presetPicker; visible: presetExpanded.checked; Layout.fillWidth: true; Layout.preferredHeight: 212; clip: true
                        contentWidth: availableWidth; ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
                        Flow {
                            width: presetPicker.availableWidth; spacing: 8
                            ActionButton {
                                width: Math.max(150, Math.floor((presetPicker.availableWidth - 16) / 3))
                                text: "自定义配置"
                                primary: window.providerDraft.presetId === "custom"
                                enabled: !host.busy
                                onClicked: window.changePreset("custom")
                            }
                            Repeater {
                                model: presetSelectorSection.visibleFamilies
                                delegate: ActionButton {
                                    required property var modelData
                                    width: Math.max(150, Math.floor((presetPicker.availableWidth - 16) / 3))
                                    readonly property bool selectedFamily: !!presetSelectorSection.activeFamily && presetSelectorSection.activeFamily.familyId === modelData.familyId
                                    text: modelData.variants.length > 1 ? modelData.familyName + " · " + modelData.variants.length + " 线路" : modelData.familyName
                                    primary: selectedFamily
                                    enabled: !host.busy
                                    onClicked: window.changePreset(modelData.variants[0].id)
                                }
                            }
                        }
                    }
                    Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline }
                }
                Label { text: "名称"; color: Theme.inkMuted }
                Field { id: providerName; objectName: "providerName"; Layout.fillWidth: true; maximumLength: 80; placeholderText: "例如：工作账号 / 自建 API" }
                Label { text: "供应商标识"; visible: ProviderFlow.ownsKey(window.providerDraft.kind) || providerDetails.checked; color: Theme.inkMuted }
                Field { id: providerKey; visible: ProviderFlow.ownsKey(window.providerDraft.kind) || providerDetails.checked; Layout.fillWidth: true; maximumLength: 128; placeholderText: "custom"; enabled: !ProviderFlow.ownsKey(window.providerDraft.kind) || !!window.providerDraft.create }
                Hint { visible: ProviderFlow.ownsKey(window.providerDraft.kind); text: window.providerDraft.create ? "标识对应 " + ProviderFlow.nativeFile(window.providerDraft.kind) + " 的节点；保存后不可修改。" : "标识固定；修改名称不会更改模型引用。"; Layout.fillWidth: true }
                Label { text: "ChatGPT 登录来源"; visible: window.officialProvider && window.providerDraft.kind === "codex"; color: Theme.inkMuted }
                ProviderComboBox { id: providerAccount; visible: window.officialProvider && window.providerDraft.kind === "codex"; Layout.fillWidth: true; textRole: "label"; valueRole: "id"; model: [] }
                RowLayout { visible: window.officialProvider && window.providerDraft.kind === "codex"; Layout.fillWidth: true
                    ActionButton { text: "管理账号"; enabled: !host.busy; onClicked: { host.oauthAccount("list"); oauthDialog.open() } }
                }
                Hint { visible: window.officialProvider && window.providerDraft.kind === "claude"; text: "使用 Claude Code 已登录的官方订阅账号；请在 CLI 中完成登录。"; Layout.fillWidth: true }
                SoftSwitch { id: providerDetails; marksProviderDirty: false; text: "显示其他信息与高级标识" }
                ColumnLayout { visible: providerDetails.checked; Layout.fillWidth: true; spacing: 8
                    RowLayout { Layout.fillWidth: true
                        ColumnLayout { Layout.fillWidth: true
                            Label { text: "分类"; color: Theme.inkMuted }
                            Field { id: providerCategory; Layout.fillWidth: true; placeholderText: "custom / official / aggregator" }
                        }
                        ColumnLayout { Layout.preferredWidth: 100
                            Label { text: "排序"; color: Theme.inkMuted }
                            Field { id: providerOrder; Layout.fillWidth: true; validator: IntValidator {} }
                        }
                        ColumnLayout { Layout.preferredWidth: 130
                            Label { text: "图标"; color: Theme.inkMuted }
                            Field { id: providerIcon; Layout.fillWidth: true; placeholderText: "图标名称" }
                        }
                    }
                    Field { id: providerWebsite; Layout.fillWidth: true; placeholderText: "供应商网站" }
                    Field { id: providerNotes; Layout.fillWidth: true; placeholderText: "备注"; maximumLength: 4000 }
                }
                SoftSwitch { id: providerAddToLive; text: ProviderFlow.ownsKey(window.providerDraft.kind) ? "保存后立即写入配置启用" : "保存后立即切换启用"; visible: !!window.providerDraft.create }
                RowLayout { visible: window.providerDraft.kind === "codex"; Layout.fillWidth: true
                    SoftSwitch { id: providerCommon; text: "使用 Codex 通用配置" }
                    Item { Layout.fillWidth: true }
                    ActionButton { text: "编辑通用配置"; enabled: !host.busy; onClicked: host.loadCodexPreferences() }
                }
                SoftSwitch { id: advancedProvider; marksProviderDirty: false; objectName: "providerNativeMode"; text: "编辑原生配置（保留全部字段）"; enabled: !host.busy && !window.providerDraft.nativeOnly; onToggled: {
                    var target = checked
                    checked = !target
                    window.setProviderEditorMode(target)
                } }
                Hint { visible: !!window.providerDraft.nativeOnly; text: "原生专有字段或 YAML 标签，只能在原生编辑器修改"; Layout.fillWidth: true }
                ColumnLayout { visible: !advancedProvider.checked; Layout.fillWidth: true; spacing: 12
                    SoftSwitch { id: customEndpointToggle; objectName: "customEndpointToggle"; marksProviderDirty: false; visible: ["codex", "claude"].indexOf(window.providerDraft.kind) >= 0 && window.providerDraft.official === true; text: "配置自定义兼容 API 地址与凭据" }
                    Label { text: "API 地址"; visible: !window.officialProvider; color: Theme.inkMuted }
                    Field { id: providerUrl; objectName: "providerUrl"; visible: !window.officialProvider; Layout.fillWidth: true; placeholderText: "例如 https://api.example.com/v1" }
                    Label { text: "API Key / 凭据"; visible: !window.officialProvider; color: Theme.inkMuted }
                    Field { id: providerApiKey; objectName: "providerApiKey"; visible: !window.officialProvider; Layout.fillWidth: true; placeholderText: "API Key；已有环境变量或密钥库认证会自动保留"; echoMode: TextInput.PasswordEchoOnEdit }
                    Label { text: "默认模型"; visible: !ProviderFlow.ownsKey(window.providerDraft.kind); color: Theme.inkMuted }
                    RowLayout { visible: !ProviderFlow.ownsKey(window.providerDraft.kind); Layout.fillWidth: true; spacing: 12
                        Field { id: providerModel; objectName: "providerDefaultModel"; Layout.fillWidth: true; placeholderText: "填写模型 ID，或从模型列表选择" }
                        ActionButton { objectName: "fetchDefaultModel"; text: host.providerModelsLoading ? "获取中…" : "获取模型列表"; visible: !ProviderFlow.ownsKey(window.providerDraft.kind) && !window.officialProvider; enabled: !host.busy && !host.providerModelsLoading && providerUrl.text.trim().length > 0; onClicked: window.requestProviderModels(-2, "default") }
                    }
                    ColumnLayout { visible: window.providerDraft.kind === "claude"; Layout.fillWidth: true; spacing: 8
                        RowLayout { visible: !window.officialProvider; Layout.fillWidth: true; spacing: 8
                            Label { text: "认证头字段"; color: Theme.inkMuted }
                            ProviderComboBox { id: claudeCredential; Layout.fillWidth: true; model: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"] }
                            ActionButton { text: "同步默认模型到各档"; enabled: providerModel.text.trim().length > 0; onClicked: { var m = providerModel.text.trim(); claudeHaiku.text = m; claudeSonnet.text = m; claudeOpus.text = m; claudeSubagent.text = m; window.providerFormDirty = true } }
                        }
                        RowLayout { Layout.fillWidth: true; spacing: 8
                            Field { id: claudeHaiku; Layout.fillWidth: true; placeholderText: "Haiku 模型 ID（留空使用原生默认）" }
                            ActionButton { visible: !window.officialProvider; text: "选择"; enabled: !host.busy && !host.providerModelsLoading && providerUrl.text.trim().length > 0; onClicked: window.requestProviderModels(-2, "haiku") }
                        }
                        RowLayout { Layout.fillWidth: true; spacing: 8
                            Field { id: claudeSonnet; Layout.fillWidth: true; placeholderText: "Sonnet 模型 ID（留空使用原生默认）" }
                            ActionButton { visible: !window.officialProvider; text: "选择"; enabled: !host.busy && !host.providerModelsLoading && providerUrl.text.trim().length > 0; onClicked: window.requestProviderModels(-2, "sonnet") }
                        }
                        RowLayout { Layout.fillWidth: true; spacing: 8
                            Field { id: claudeOpus; Layout.fillWidth: true; placeholderText: "Opus 模型 ID（留空使用原生默认）" }
                            ActionButton { visible: !window.officialProvider; text: "选择"; enabled: !host.busy && !host.providerModelsLoading && providerUrl.text.trim().length > 0; onClicked: window.requestProviderModels(-2, "opus") }
                        }
                        RowLayout { Layout.fillWidth: true; spacing: 8
                            Field { id: claudeSubagent; Layout.fillWidth: true; placeholderText: "子代理模型 ID（CLAUDE_CODE_SUBAGENT_MODEL，可留空）" }
                            ActionButton { visible: !window.officialProvider; text: "选择"; enabled: !host.busy && !host.providerModelsLoading && providerUrl.text.trim().length > 0; onClicked: window.requestProviderModels(-2, "subagent") }
                        }
                        RowLayout { Layout.fillWidth: true; spacing: 8
                            Label { text: "思考强度"; color: Theme.inkMuted }
                            ProviderComboBox { id: claudeEffort; Layout.fillWidth: true; model: ["", "low", "medium", "high", "max"] }
                        }
                    }
                    RowLayout { visible: window.providerDraft.kind === "codex"; Layout.fillWidth: true
                        Label { text: "思考档位"; color: Theme.inkMuted }
                        ProviderComboBox { id: codexReasoning; objectName: "codexReasoning"; Layout.fillWidth: true; model: ["", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] }
                    }
                    Label { text: "接口格式"; visible: !window.officialProvider; color: Theme.inkMuted }
                    ProviderComboBox { id: providerApi; visible: !window.officialProvider; Layout.fillWidth: true; model: [] }
                    Hint { visible: window.providerDraft.kind === "codex" && !window.officialProvider && providerApi.currentText !== "openai-responses"; text: "启用时将自动开启本机协议转换路由，无需手动配置或重启会话"; Layout.fillWidth: true }
                    SoftSwitch { id: providerProxyDetails; marksProviderDirty: false; text: "接口兼容与推理参数"; visible: window.providerDraft.kind === "codex" && !window.officialProvider }
                    ColumnLayout { visible: window.providerDraft.kind === "codex" && providerProxyDetails.checked; Layout.fillWidth: true; spacing: 8
                        SoftSwitch { id: providerFullUrl; text: "使用完整 API 端点地址" }
                        RowLayout { Layout.fillWidth: true
                            Label { text: "会话缓存路由"; color: Theme.inkMuted }
                            ProviderComboBox { id: providerCache; Layout.fillWidth: true; textRole: "label"; valueRole: "value"; model: [{label:"自动",value:"auto"},{label:"启用",value:"enabled"},{label:"禁用",value:"disabled"}] }
                        }
                        SoftSwitch { id: providerReasoningAuto; text: "自动识别推理参数" }
                        GridLayout { visible: !providerReasoningAuto.checked; columns: 2; Layout.fillWidth: true
                            SoftCheckBox { id: providerThinking; text: "支持思考开关" }
                            SoftCheckBox { id: providerEffort; text: "支持思考档位" }
                            Label { text: "思考开关参数"; color: Theme.inkMuted }
                            ProviderComboBox { id: providerThinkingParam; Layout.fillWidth: true; model: ["thinking", "enable_thinking", "reasoning_split", "none"] }
                            Label { text: "档位参数"; color: Theme.inkMuted }
                            ProviderComboBox { id: providerEffortParam; Layout.fillWidth: true; model: ["reasoning_effort", "reasoning.effort", "none"] }
                            Label { text: "档位映射"; color: Theme.inkMuted }
                            ProviderComboBox { id: providerEffortMode; Layout.fillWidth: true; model: ["passthrough", "deepseek", "low_high", "openrouter", "zen"] }
                        }
                        Label { text: "Chat 兼容参数（JSON）"; color: Theme.inkMuted }
                        SoftTextArea { id: providerChatOptions; Layout.fillWidth: true; Layout.preferredHeight: 64; selectByMouse: true; wrapMode: TextEdit.Wrap; font.family: Qt.platform.os === "osx" ? "Menlo" : "Consolas" }
                        Label { text: "请求覆盖（headers / body）"; color: Theme.inkMuted }
                        SoftTextArea { id: providerRequestOverrides; Layout.fillWidth: true; Layout.preferredHeight: 90; selectByMouse: true; wrapMode: TextEdit.Wrap; font.family: Qt.platform.os === "osx" ? "Menlo" : "Consolas" }
                    }
                    SoftSwitch { id: providerTransportDetails; marksProviderDirty: false; text: "请求头与兼容配置"; visible: !window.officialProvider && (window.providerDraft.kind === "codex" || ProviderFlow.ownsKey(window.providerDraft.kind)) }
                    Label { text: "请求头（JSON 对象）"; visible: providerTransportDetails.visible && providerTransportDetails.checked; color: Theme.inkMuted }
                    SoftTextArea { id: piHeaders; visible: providerTransportDetails.visible && providerTransportDetails.checked; Layout.fillWidth: true; Layout.preferredHeight: 64; selectByMouse: true; wrapMode: TextEdit.Wrap; font.family: Qt.platform.os === "osx" ? "Menlo" : "Consolas" }
                    ColumnLayout { visible: ProviderFlow.ownsKey(window.providerDraft.kind) || window.providerDraft.kind === "dsh" || (window.providerDraft.kind === "codex" && !window.officialProvider); Layout.fillWidth: true; spacing: 8
                        Label { text: "兼容参数（JSON 对象）"; visible: window.providerDraft.kind === "pi" && providerTransportDetails.checked; color: Theme.inkMuted }
                        SoftTextArea { id: piCompat; visible: window.providerDraft.kind === "pi" && providerTransportDetails.checked; Layout.fillWidth: true; Layout.preferredHeight: 64; selectByMouse: true; wrapMode: TextEdit.Wrap; font.family: Qt.platform.os === "osx" ? "Menlo" : "Consolas" }
                        RowLayout { Layout.fillWidth: true
                            Label { text: "模型目录"; color: Theme.inkMuted; font.bold: true }
                            Item { Layout.fillWidth: true }
                            ActionButton { objectName: "fetchCatalogModels"; text: host.providerModelsLoading ? "获取中…" : "获取模型列表"; enabled: !host.busy && !host.providerModelsLoading && providerUrl.text.trim().length > 0; onClicked: window.requestProviderModels(-1) }
                            ActionButton { objectName: "addCatalogModel"; text: "添加模型"; symbol: "add"; enabled: !host.providerModelsLoading; onClicked: window.addProviderModel() }
                        }
                        Repeater { model: window.providerModels
                            delegate: ColumnLayout {
                                id: modelEditor
                                required property var modelData
                                required property int index
                                readonly property bool isPrimaryModel: ProviderFlow.ownsKey(window.providerDraft.kind) ? (window.providerActiveModel ? modelIdField.text === window.providerActiveModel : index === 0) && !!modelIdField.text : providerModel.text === modelIdField.text && !!modelIdField.text
                                property var reasoningMapping: modelData.reasoningEfforts
                                function saveReasoningMapping(value) {
                                    reasoningMapping = value
                                    window.updateProviderModel(index, "reasoningEfforts", value)
                                }
                                Layout.fillWidth: true; spacing: 6
                                RowLayout { Layout.fillWidth: true
                                    Field { id: modelIdField; objectName: "catalogModelId-" + index; Layout.fillWidth: true; text: modelData.id || ""; placeholderText: "模型 ID"; onTextEdited: window.updateProviderModel(index, "id", text) }
                                    ActionButton { objectName: "selectCatalogModel-" + index; text: "从列表选择"; enabled: !host.busy && !host.providerModelsLoading && providerUrl.text.trim().length > 0; onClicked: window.requestProviderModels(index) }
                                    Field { objectName: "catalogModelName-" + index; Layout.fillWidth: true; text: modelData.name || modelIdField.text; placeholderText: "显示名称（默认同模型 ID）"; onTextEdited: window.updateProviderModel(index, "name", text) }
                                    ActionButton { objectName: "setDefaultCatalogModel-" + index; text: modelEditor.isPrimaryModel ? "默认" : "设为默认"; enabled: !!modelIdField.text && !modelEditor.isPrimaryModel; onClicked: window.promoteProviderModel(index) }
                                    ActionButton { objectName: "deleteCatalogModel-" + index; text: "删除"; danger: true; enabled: !host.providerModelsLoading; onClicked: window.deleteProviderModel(index) }
                                }
                                RowLayout { Layout.fillWidth: true
                                    SoftCheckBox { objectName: "catalogModelReasoning-" + index; text: "推理"; visible: (ProviderFlow.ownsKey(window.providerDraft.kind) && window.providerDraft.kind !== "hermes") || window.providerDraft.kind === "codex"; checked: modelData.reasoning === true; onToggled: window.updateProviderModel(index, "reasoning", checked) }
                                    SoftCheckBox { objectName: "catalogModelVision-" + index; text: "图像输入"; checked: Array.isArray(modelData.input) && modelData.input.indexOf("image") >= 0; onToggled: window.updateProviderModel(index, "input", checked ? ["text", "image"] : ["text"]) }
                                    Label { text: "上下文"; color: Theme.inkMuted }
                                    Field { objectName: "catalogModelContext-" + index; Layout.fillWidth: true; text: modelData.contextWindow === undefined ? "" : String(modelData.contextWindow); placeholderText: window.providerDraft.kind === "pi" || window.providerDraft.kind === "codex" ? "128000" : window.providerDraft.kind === "dsh" ? "262144" : "继承原生默认"; inputMethodHints: Qt.ImhDigitsOnly; onTextEdited: window.updateProviderModel(index, "contextWindow", text) }
                                    Label { text: "最大输出"; visible: ProviderFlow.hasMaxTokens(window.providerDraft.kind); color: Theme.inkMuted }
                                    Field { objectName: "catalogModelMaxTokens-" + index; visible: ProviderFlow.hasMaxTokens(window.providerDraft.kind); Layout.fillWidth: true; text: modelData.maxTokens === undefined ? "" : String(modelData.maxTokens); placeholderText: window.providerDraft.kind === "pi" ? "16384" : window.providerDraft.kind === "dsh" ? "32768" : "继承原生默认"; inputMethodHints: Qt.ImhDigitsOnly; onTextEdited: window.updateProviderModel(index, "maxTokens", text) }
                                }
                                SoftTextArea { visible: window.providerDraft.kind === "pi"; Layout.fillWidth: true; Layout.preferredHeight: 58; placeholderText: "思考档位映射（留空使用 Pi 默认值）"; text: modelData.thinkingLevelMap === undefined ? "" : JSON.stringify(modelData.thinkingLevelMap); selectByMouse: true; wrapMode: TextEdit.Wrap; onTextChanged: if (activeFocus) window.updateProviderModel(index, "thinkingLevelMap", text) }
                                ColumnLayout { visible: window.providerDraft.kind === "dsh"; Layout.fillWidth: true; spacing: 6
                                    RowLayout { Layout.fillWidth: true
                                        Label { text: "思考深度映射"; color: Theme.inkMuted }
                                        ProviderComboBox {
                                            objectName: "dshReasoningMode-" + modelEditor.index
                                            Layout.fillWidth: true; textRole: "label"; valueRole: "value"
                                            model: [{label:"自定义映射",value:"custom"},{label:"继承原生能力",value:"inherit"},{label:"不支持推理",value:"disabled"}]
                                            currentIndex: ProviderFlow.reasoningMode(modelEditor.reasoningMapping) === "inherit" ? 1 : ProviderFlow.reasoningMode(modelEditor.reasoningMapping) === "disabled" ? 2 : 0
                                            onActivated: function(selectedIndex) {
                                                var mode = model[selectedIndex].value
                                                modelEditor.saveReasoningMapping(mode === "custom" ? ProviderFlow.defaultReasoningEfforts() : mode === "disabled" ? false : undefined)
                                            }
                                        }
                                        ActionButton { text: "恢复默认"; onClicked: modelEditor.saveReasoningMapping(ProviderFlow.defaultReasoningEfforts()) }
                                    }
                                    Hint { Layout.fillWidth: true; text: "勾选模型支持的档位，在输入框填写 API 对应值。off 留空表示关闭思考；其他档位不能为空。" }
                                    GridLayout { visible: ProviderFlow.reasoningMode(modelEditor.reasoningMapping) === "custom"; Layout.fillWidth: true; columns: 2; columnSpacing: 12
                                        Repeater { model: ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
                                            delegate: RowLayout {
                                                id: effortRow
                                                required property string modelData
                                                property string level: modelData
                                                property bool selected: !!modelEditor.reasoningMapping && Object.prototype.hasOwnProperty.call(modelEditor.reasoningMapping, level)
                                                Layout.fillWidth: true
                                                SoftCheckBox {
                                                    text: effortRow.level; checked: effortRow.selected
                                                    onToggled: modelEditor.saveReasoningMapping(ProviderFlow.editReasoningEffort(modelEditor.reasoningMapping, effortRow.level, effortValue.text || (effortRow.level === "off" ? "" : effortRow.level), checked))
                                                }
                                                Field {
                                                    id: effortValue
                                                    objectName: "dshReasoning-" + modelEditor.index + "-" + effortRow.level
                                                    Layout.fillWidth: true; enabled: effortRow.selected
                                                    text: effortRow.selected && modelEditor.reasoningMapping[effortRow.level] !== null ? String(modelEditor.reasoningMapping[effortRow.level]) : ""
                                                    placeholderText: effortRow.level === "off" ? "留空表示关闭思考" : "API 档位值"
                                                    onTextEdited: modelEditor.saveReasoningMapping(ProviderFlow.editReasoningEffort(modelEditor.reasoningMapping, effortRow.level, text, true))
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                ColumnLayout { visible: advancedProvider.checked; Layout.fillWidth: true; spacing: 10
                    Hint { text: window.providerDraft.kind === "codex" ? "Codex 的 auth.json、config.toml 和其他字段分别编辑，保存时会还原为原生配置对象。" : window.providerDraft.kind === "dsh" ? "DSH 的 patch YAML、环境变量和其他字段分别编辑，保存时会还原为原生配置对象。" : window.providerDraft.kind === "claude" ? "Claude Code：供应商环境变量、模型和认证配置。" : "完整的 " + ProviderFlow.nativeFile(window.providerDraft.kind) + " 供应商节点。"; Layout.fillWidth: true }
                    ColumnLayout { visible: window.providerDraft.kind === "codex"; Layout.fillWidth: true; spacing: 8
                        Label { text: "auth.json（JSON 对象或 null）"; color: Theme.inkMuted }
                        SoftTextArea { id: providerAuthJson; Layout.fillWidth: true; Layout.preferredHeight: 100; selectByMouse: true; wrapMode: TextEdit.Wrap; font.family: Qt.platform.os === "osx" ? "Menlo" : "Consolas" }
                        Label { text: "config.toml（原文）"; color: Theme.inkMuted }
                        SoftTextArea { id: providerConfigToml; Layout.fillWidth: true; Layout.preferredHeight: 250; selectByMouse: true; wrapMode: TextEdit.NoWrap; font.family: Qt.platform.os === "osx" ? "Menlo" : "Consolas" }
                        Label { text: "其他字段（JSON 对象，可留空）"; color: Theme.inkMuted }
                        SoftTextArea { id: codexExtraJson; Layout.fillWidth: true; Layout.preferredHeight: 100; selectByMouse: true; wrapMode: TextEdit.Wrap; font.family: Qt.platform.os === "osx" ? "Menlo" : "Consolas" }
                    }
                    ColumnLayout { visible: window.providerDraft.kind === "dsh"; Layout.fillWidth: true; spacing: 8
                        Label { text: "cordis.patch.yml（原文）"; color: Theme.inkMuted }
                        SoftTextArea { id: providerPatchYaml; Layout.fillWidth: true; Layout.preferredHeight: 220; selectByMouse: true; wrapMode: TextEdit.NoWrap; font.family: Qt.platform.os === "osx" ? "Menlo" : "Consolas" }
                        Label { text: "环境变量（JSON 对象）"; color: Theme.inkMuted }
                        SoftTextArea { id: providerEnvJson; Layout.fillWidth: true; Layout.preferredHeight: 100; selectByMouse: true; wrapMode: TextEdit.Wrap; font.family: Qt.platform.os === "osx" ? "Menlo" : "Consolas" }
                        Label { text: "其他字段（JSON 对象，可留空）"; color: Theme.inkMuted }
                        SoftTextArea { id: dshExtraJson; Layout.fillWidth: true; Layout.preferredHeight: 100; selectByMouse: true; wrapMode: TextEdit.Wrap; font.family: Qt.platform.os === "osx" ? "Menlo" : "Consolas" }
                    }
                    ColumnLayout { visible: window.providerDraft.kind === "claude" || ProviderFlow.ownsKey(window.providerDraft.kind); Layout.fillWidth: true
                        Hint { text: window.providerDraft.kind === "claude" ? "Claude Code：settings.json 中的供应商 env、模型和认证字段。Hooks、权限与共享设置保持不变。" : "完整的 " + ProviderFlow.nativeFile(window.providerDraft.kind) + " 供应商节点。"; Layout.fillWidth: true }
                        SoftTextArea { id: providerJson; Layout.fillWidth: true; Layout.preferredHeight: 230; selectByMouse: true; wrapMode: TextEdit.Wrap; font.family: Qt.platform.os === "osx" ? "Menlo" : "Consolas"; color: Theme.ink }
                    }
                }
                Hint { visible: host.message.length > 0; text: host.message; Layout.fillWidth: true; color: Theme.danger }
                Hint { visible: window.providerFormError.length > 0; text: window.providerFormError; Layout.fillWidth: true; color: Theme.danger }
            }
        }
        footer: SoftDialogActions {
            spacing: 12
            Item { Layout.fillWidth: true }
            ActionButton { text: "取消"; enabled: !host.busy; onClicked: window.requestCloseProviderEditor() }
            ActionButton { text: host.busy ? "保存中…" : "保存"; primary: true; enabled: !host.busy && providerName.text.trim().length > 0; onClicked: {
                window.saveProviderEditor()
            } }
        }
        onClosed: { window.providerFormDirty = false; fetchedModelsDialog.close(); window.fetchedModels = []; window.modelRequestConfig = ""; providerApiKey.text = ""; providerJson.text = ""; providerAuthJson.text = ""; providerConfigToml.text = ""; providerPatchYaml.text = ""; providerEnvJson.text = ""; codexExtraJson.text = ""; dshExtraJson.text = ""; window.providerDraft = ({}) }
    }
    SoftDialog {
        id: changePresetDialog; title: "更换预设？"; anchors.centerIn: parent; modal: true; width: 430
        objectName: "providerChangePresetDialog"
        Label { width: parent.width; text: "更换预设会丢弃当前表单未保存的修改。"; wrapMode: Text.WordWrap }
        standardButtons: Dialog.Cancel | Dialog.Ok
        onAccepted: host.presetProvider(window.pendingPresetId)
    }
    SoftDialog {
        id: discardProviderDialog; title: "放弃修改？"; anchors.centerIn: parent; modal: true; width: 430
        Label { width: parent.width; text: "供应商配置尚未保存。关闭后将丢弃本次修改。"; wrapMode: Text.WordWrap }
        standardButtons: Dialog.Cancel | Dialog.Discard
        onDiscarded: { discardProviderDialog.close(); window.closeProviderEditor() }
    }
    SoftDialog {
        id: oauthDialog; title: "Codex（ChatGPT 账号）"; anchors.centerIn: parent; modal: true; width: 700; height: 560
        contentItem: ScrollView { clip: true; contentWidth: availableWidth
            ColumnLayout { width: oauthDialog.width - 44; spacing: 12
                RowLayout {
                    ActionButton { text: "添加账号"; primary: true; enabled: !host.busy && !window.oauthPending.deviceCode; onClicked: host.oauthAccount("start") }
                    ActionButton { text: "导入本机登录"; enabled: !host.busy; onClicked: host.oauthAccount("import") }
                    ActionButton { text: "刷新"; enabled: !host.busy; onClicked: host.oauthAccount("list") }
                }
                ColumnLayout { visible: !!window.oauthPending.deviceCode; Layout.fillWidth: true
                    Label { text: window.oauthPending.userCode || ""; font.pixelSize: Theme.display; font.bold: true; color: Theme.ink }
                    RowLayout {
                        ActionButton { text: "打开授权页"; onClicked: Qt.openUrlExternally(window.oauthPending.verificationUrl) }
                        ActionButton { text: "取消登录"; enabled: !host.busy; onClicked: { host.oauthAccount("cancel", window.oauthPending.deviceCode); window.oauthPending = ({}) } }
                    }
                }
                Repeater { model: window.oauthAccounts
                    delegate: ColumnLayout { required property var modelData; Layout.fillWidth: true
                        Label { text: (modelData.email || modelData.workspace) + (modelData.isDefault ? "（默认账号）" : ""); color: Theme.ink; font.bold: true }
                        Hint { text: modelData.workspace; Layout.fillWidth: true }
                        RowLayout {
                            ActionButton { text: "设为默认"; enabled: !host.busy && !modelData.isDefault; onClicked: host.oauthAccount("default", modelData.id) }
                            ActionButton { text: "重新登录"; enabled: !host.busy && !window.oauthPending.deviceCode; onClicked: host.oauthAccount("start", modelData.id) }
                            ActionButton { text: "删除账号"; danger: true; enabled: !host.busy; onClicked: { oauthDeleteDialog.accountId = modelData.id; oauthDeleteDialog.open() } }
                        }
                    }
                }
                Hint { text: host.message; visible: text.length > 0; Layout.fillWidth: true; color: Theme.danger }
            }
        }
        standardButtons: Dialog.Close
        onClosed: { if (window.oauthPending.deviceCode) host.oauthAccount("cancel", window.oauthPending.deviceCode); window.oauthPending = ({}) }
    }
    SoftDialog {
        id: oauthDeleteDialog; property string accountId: ""; title: "删除托管账号？"; anchors.centerIn: parent; modal: true; width: 420
        Label { width: parent.width; text: "删除 Host 保存的登录凭据。仍被供应商绑定的账号需要先解除绑定。"; wrapMode: Text.WordWrap }
        standardButtons: Dialog.Cancel | Dialog.Ok
        onAccepted: host.oauthAccount("remove", accountId)
    }
    SoftDialog {
        id: accountRenameDialog; objectName: "accountRenameDialog"; title: "重命名账号"; anchors.centerIn: parent; modal: true; width: 410
        Field { id: accountRenameField; objectName: "accountRenameField"; width: parent.width; maximumLength: 80; marksProviderDirty: false; placeholderText: "账号名称" }
        footer: SoftDialogButtons {
            ActionButton { text: "取消"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole }
            ActionButton { text: "保存"; primary: true; enabled: accountRenameField.text.trim().length > 0; DialogButtonBox.buttonRole: DialogButtonBox.AcceptRole }
            onAccepted: accountRenameDialog.accept()
            onRejected: accountRenameDialog.reject()
        }
        onAccepted: host.renameAccount(window.accountRenameKind, window.accountRenameId, accountRenameField.text.trim())
    }
    SoftDialog {
        id: accountRemoveDialog; objectName: "accountRemoveDialog"; title: "移除账号？"; anchors.centerIn: parent; modal: true; width: 410
        Label { width: parent.width; text: window.accountRemoveLabel ? "将移除「" + window.accountRemoveLabel + "」的登录凭据，已保存的会话会保留。" : "将移除此账号的登录凭据，已保存的会话会保留。"; wrapMode: Text.WordWrap }
        footer: SoftDialogButtons {
            ActionButton { text: "取消"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole }
            ActionButton { text: "移除"; danger: true; DialogButtonBox.buttonRole: DialogButtonBox.AcceptRole }
            onAccepted: accountRemoveDialog.accept()
            onRejected: accountRemoveDialog.reject()
        }
        onAccepted: host.removeAccount(window.accountRemoveKind, window.accountRemoveId)
    }
    Timer {
        interval: Math.max(5000, (window.oauthPending.interval || 8) * 1000); repeat: true; running: (oauthDialog.visible || window.codexAddDrawerOpen) && !!window.oauthPending.deviceCode
        onTriggered: { if (Date.now() >= window.oauthPending.expiresAt) { host.oauthAccount("cancel", window.oauthPending.deviceCode); window.oauthPending = ({}); window.codexAddDrawerOpen = false } else if (!host.busy) host.oauthAccount("poll", window.oauthPending.deviceCode) }
    }
    SoftDialog {
        id: openClawAdminConfirm; objectName: "openClawAdminConfirm"
        title: "请求远程管理员权限"; anchors.centerIn: parent; modal: true; width: 470
        contentItem: ColumnLayout {
            Hint { Layout.fillWidth: true; text: "Host 将向该远程 Gateway 请求管理员权限。请仅对你信任的 Gateway 启用；Gateway 仍可能要求批准。" }
        }
        footer: SoftDialogActions {
            Item { Layout.fillWidth: true }
            ActionButton { text: "取消"; onClicked: openClawAdminConfirm.close() }
            ActionButton { objectName: "confirmOpenClawAdmin"; text: "保存并请求"; primary: true; onClicked: { openClawAdminConfirm.close(); openClawCard.save() } }
        }
    }
    SoftDialog {
        id: openClawNativeDialog; objectName: "openClawNativeDialog"
        title: "OpenClaw Gateway 运行配置"; anchors.centerIn: parent; modal: true
        width: Math.min(window.width - 56, 690); height: Math.min(window.height - 52, 700)
        readonly property bool working: window.activityKinds.indexOf("openClawConfig") >= 0
        readonly property bool canEdit: host.openClawConnection.canEdit === true && host.desiredRunning
        readonly property var rows: host.openClawNative.fields || []
        readonly property bool loaded: canEdit && !!host.openClawNative.ticket && !freshReadRequired
        readonly property string invalidField: {
            for (const row of rows) if (Object.prototype.hasOwnProperty.call(draft, row.key) && valueOf(row) === undefined) return row.label
            return ""
        }
        readonly property var changes: {
            let result = {}
            for (const row of rows) {
                if (!Object.prototype.hasOwnProperty.call(draft, row.key)) continue
                const value = valueOf(row)
                if (value !== undefined && JSON.stringify(value) !== JSON.stringify(row.value)) result[row.key] = value
            }
            return result
        }
        property var draft: ({})
        property bool freshReadRequired: true
        function edit(key, value) { draft = Object.assign({}, draft, { [key]: value }) }
        function valueOf(row) {
            if (!Object.prototype.hasOwnProperty.call(draft, row.key)) return row.value
            const value = draft[row.key]
            if (row.kind === "choice" || row.kind === "flag") return value
            const text = value.trim()
            if (!text) return null
            if (row.kind === "number") {
                const number = Number(text)
                return /^\d+$/.test(text) && number >= row.min && number <= row.max ? number : undefined
            }
            if (row.kind === "models" || row.kind === "tools") {
                return text === "[]" ? [] : text.split(",").map(x => x.trim())
            }
            return text
        }
        function choices(row) {
            if (row.kind === "flag") return [{label: "Gateway 默认", value: null}, {label: "允许", value: true}, {label: "不允许", value: false}]
            const choices = [{label: "Gateway 默认", value: null}]
            for (const key of Object.keys(row.options || {})) choices.push({label: row.options[key], value: key})
            return choices
        }
        function read() {
            freshReadRequired = true
            draft = ({})
            host.readOpenClawNative()
        }
        onAboutToShow: if (canEdit) read()
        onClosed: { draft = ({}); freshReadRequired = true }
        Connections {
            target: host
            function onOpenClawNativeChanged() {
                if (host.openClawNative.ticket) openClawNativeDialog.freshReadRequired = false
            }
        }
        contentItem: ScrollView {
            clip: true; contentWidth: availableWidth
            ColumnLayout {
                width: openClawNativeDialog.availableWidth - 12; spacing: 10
                Hint {
                    visible: !openClawNativeDialog.canEdit; Layout.fillWidth: true
                    text: host.openClawConnection.granted === "admin"
                        ? "此 Gateway 未开放配置接口，或 Host 选择了会话读写。可在 OpenClaw 控制台修改。"
                        : "连接后需获得 Gateway 管理员权限才能修改。可在连接卡申请权限，并在 Gateway 端批准。"
                }
                Hint { visible: openClawNativeDialog.working; Layout.fillWidth: true; text: "正在与 Gateway 通信…" }
                Hint {
                    objectName: "openClawNativeFeedback"
                    visible: !!host.openClawNativeFeedback; Layout.fillWidth: true; text: host.openClawNativeFeedback
                }
                Repeater {
                    model: openClawNativeDialog.loaded ? openClawNativeDialog.rows : []
                    delegate: ColumnLayout {
                        id: clawSetting
                        required property int index
                        required property var modelData
                        readonly property bool choice: modelData.kind === "choice" || modelData.kind === "flag"
                        readonly property var options: choice ? openClawNativeDialog.choices(modelData) : []
                        Layout.fillWidth: true; spacing: 7
                        Heading {
                            visible: clawSetting.index === 0 || clawSetting.modelData.group !== openClawNativeDialog.rows[clawSetting.index - 1].group
                            text: clawSetting.modelData.group; Layout.topMargin: 12; Layout.bottomMargin: 4; Layout.fillWidth: true
                        }
                        RowLayout {
                            Layout.fillWidth: true; spacing: 12
                            Label { text: clawSetting.modelData.label; Layout.preferredWidth: 161; color: Theme.inkMuted }
                            SoftComboBox {
                                objectName: "openClawSetting-" + clawSetting.modelData.key
                                visible: clawSetting.choice && clawSetting.modelData.editable
                                enabled: !host.busy && !openClawNativeDialog.working
                                inModal: true; Layout.fillWidth: true; textRole: "label"; valueRole: "value"
                                Accessible.name: clawSetting.modelData.label
                                model: clawSetting.options
                                currentIndex: Math.max(0, clawSetting.options.findIndex(x => x.value === openClawNativeDialog.valueOf(clawSetting.modelData)))
                                onActivated: function(i) { openClawNativeDialog.edit(clawSetting.modelData.key, clawSetting.options[i].value) }
                            }
                            Field {
                                objectName: "openClawInput-" + clawSetting.modelData.key
                                visible: !clawSetting.choice && clawSetting.modelData.editable
                                enabled: !host.busy && !openClawNativeDialog.working
                                Layout.fillWidth: true; marksProviderDirty: false; maximumLength: 8192
                                Accessible.name: clawSetting.modelData.label
                                inputMethodHints: clawSetting.modelData.kind === "number" ? Qt.ImhDigitsOnly : Qt.ImhNone
                                placeholderText: clawSetting.modelData.placeholder || "Gateway 默认"
                                text: {
                                    const row = clawSetting.modelData
                                    if (Object.prototype.hasOwnProperty.call(openClawNativeDialog.draft, row.key)) return openClawNativeDialog.draft[row.key]
                                    const value = row.value
                                    return value === null ? "" : Array.isArray(value) ? (value.length ? value.join(", ") : "[]") : String(value)
                                }
                                onTextEdited: openClawNativeDialog.edit(clawSetting.modelData.key, text)
                            }
                            Hint { visible: !clawSetting.modelData.editable; Layout.fillWidth: true; text: "此值需在 OpenClaw 控制台修改" }
                        }
                    }
                }
                Hint {
                    visible: openClawNativeDialog.loaded && !!openClawNativeDialog.invalidField; Layout.fillWidth: true
                    color: Theme.warning; text: "请检查「" + openClawNativeDialog.invalidField + "」"
                }
            }
        }
        footer: SoftDialogActions {
            InfoHintButton { id: openClawDefaultsInfo; Accessible.name: "OpenClaw 运行配置说明"; onClicked: openClawDefaultsHelp.open() }
            Item { Layout.fillWidth: true }
            ActionButton { text: "关闭"; enabled: !openClawNativeDialog.working; onClicked: openClawNativeDialog.close() }
            ActionButton { objectName: "readOpenClawNative"; text: "重新读取"; enabled: openClawNativeDialog.canEdit && !host.busy && !openClawNativeDialog.working; onClicked: openClawNativeDialog.read() }
            ActionButton {
                objectName: "applyOpenClawNative"; text: "应用到 Gateway"; primary: true
                enabled: openClawNativeDialog.loaded && !host.busy && !openClawNativeDialog.working && !openClawNativeDialog.invalidField && Object.keys(openClawNativeDialog.changes).length > 0
                onClicked: openClawNativeConfirm.open()
            }
        }
    }
    SoftDialog {
        id: openClawDefaultsHelp; title: "运行配置说明"; anchors.centerIn: parent; modal: true; width: 490
        contentItem: ColumnLayout {
            Hint { Layout.fillWidth: true; text: "留空或选择「Gateway 默认」会移除该项覆盖；工具或备用模型列表填 [] 表示显式空列表。\n高级配置、供应商登录、密钥和渠道操作请在 OpenClaw 控制台完成。" }
        }
        standardButtons: Dialog.Ok
    }
    SoftDialog {
        id: openClawNativeConfirm; objectName: "openClawNativeConfirm"
        title: "应用 Gateway 默认配置"; anchors.centerIn: parent; modal: true; width: 475
        contentItem: ColumnLayout {
            Hint { Layout.fillWidth: true; text: "此修改会影响该 Gateway 的其他客户端。已有的 Agent 单独配置仍优先；部分改动会触发 Gateway 重启。" }
        }
        footer: SoftDialogActions {
            Item { Layout.fillWidth: true }
            ActionButton { text: "取消"; onClicked: openClawNativeConfirm.close() }
            ActionButton {
                objectName: "confirmOpenClawNative"; text: "确认应用"; primary: true
                enabled: openClawNativeDialog.loaded && !host.busy && !openClawNativeDialog.working
                onClicked: { openClawNativeConfirm.close(); host.applyOpenClawNative(openClawNativeDialog.changes) }
            }
        }
    }
    SoftDialog {
        id: codexPreferencesDialog; title: "Codex 通用配置"; anchors.centerIn: parent; modal: true; width: 660; height: 520
        ColumnLayout { width: parent.width; spacing: 12
            SoftTextArea { id: codexCommonText; Layout.fillWidth: true; Layout.preferredHeight: 220; selectByMouse: true; wrapMode: TextEdit.Wrap; font.family: Qt.platform.os === "osx" ? "Menlo" : "Consolas" }
            SoftSwitch { id: preserveCodexLogin; text: "切换第三方供应商时保留官方登录" }
            SoftSwitch { id: codexProxyRouting; text: "启用本地代理热切换路由（运行中会话即时切换上游）" }
            Hint { text: host.message; visible: text.length > 0; Layout.fillWidth: true; color: Theme.danger }
        }
        footer: SoftDialogActions {
            Item { Layout.fillWidth: true }
            ActionButton { text: "取消"; enabled: !host.busy; onClicked: codexPreferencesDialog.reject() }
            ActionButton { text: "保存"; primary: true; enabled: !host.busy; onClicked: host.saveCodexPreferences({ commonConfig: codexCommonText.text, preserveOfficialLogin: preserveCodexLogin.checked, proxyEnabled: codexProxyRouting.checked }) }
        }
    }
    SoftDialog {
        id: providerInfoDialog; anchors.centerIn: parent; modal: true; width: 590; height: 400
        property string infoText: ""
        contentItem: ScrollView { SoftTextArea { text: providerInfoDialog.infoText; readOnly: true; selectByMouse: true; wrapMode: TextEdit.Wrap } }
        standardButtons: Dialog.Ok
    }
    SoftDialog {
        id: fetchedModelsDialog; objectName: "fetchedModelsDialog"; title: window.modelRequestIndex === -2 ? "选择默认模型" : "选择模型"; anchors.centerIn: parent; modal: true; width: 550; height: 490
        contentItem: ScrollView { clip: true; contentWidth: availableWidth
            ColumnLayout { width: fetchedModelsDialog.width - 40; spacing: 8
                Hint { text: window.singleModelSelection ? "选择一个模型，确认后回填当前模型栏。" : "所选模型会加入模型目录，保留已有模型的能力设置。"; Layout.fillWidth: true }
                ButtonGroup { id: discoveredModelGroup }
                Repeater { model: window.fetchedModels
                    SoftCheckBox {
                        required property var modelData; required property int index
                        objectName: "discoveredModel-" + modelData.id; marksProviderDirty: false
                        text: modelData.name === modelData.id ? modelData.id : modelData.name + "（" + modelData.id + "）"
                        checked: modelData.selected; ButtonGroup.group: window.singleModelSelection ? discoveredModelGroup : null
                        onToggled: {
                            if (checked && window.singleModelSelection) window.fetchedModels.forEach(function(model, position) { model.selected = position === index })
                            else window.fetchedModels[index].selected = checked
                        }
                    }
                }
            }
        }
        standardButtons: Dialog.Cancel | Dialog.Ok
        onAccepted: window.acceptDiscoveredModels()
    }
    SoftDialog {
        id: removeProviderDialog; title: "移出供应商？"; anchors.centerIn: parent; modal: true; width: 440
        Label { width: parent.width; text: "仅移除 " + ProviderFlow.nativeFile(host.providerKind) + " 中的节点，卡片和最新配置仍保留。" + (window.isDefaultProvider(window.removeProviderId) ? "\n这是当前的默认供应商。" : ""); wrapMode: Text.WordWrap }
        standardButtons: Dialog.Cancel | Dialog.Ok
        onAccepted: host.switchProvider(window.removeProviderId, false)
    }
    SoftDialog {
        id: deleteProviderDialog; title: "删除供应商？"; anchors.centerIn: parent; modal: true; width: 410
        Label { width: parent.width; text: ProviderFlow.ownsKey(host.providerKind) ? "删除卡片和 " + ProviderFlow.nativeFile(host.providerKind) + " 中的对应供应商。" + (window.isDefaultProvider(window.deleteProviderId) ? "\n这是当前的默认供应商。" : "") : "删除这个未启用的供应商配置。"; wrapMode: Text.WordWrap }
        standardButtons: Dialog.Cancel | Dialog.Ok
        onAccepted: host.removeProvider(window.deleteProviderId)
    }
    SoftDialog {
        id: renameDialog; title: "设备名称"; anchors.centerIn: parent; modal: true; width: 410
        Field { id: deviceNameField; width: parent.width; maximumLength: 80; placeholderText: "例如：我的手机" }
        footer: SoftDialogButtons { ActionButton { text: "取消"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole } ActionButton { text: "保存名称"; primary: true; DialogButtonBox.buttonRole: DialogButtonBox.AcceptRole } onAccepted: renameDialog.accept(); onRejected: renameDialog.reject() }
        onAccepted: host.renameDevice(window.revokeId, deviceNameField.text)
    }
    function syncModalHostState() {
        if (host.exiting) { if (!exitProgressDialog.visible) exitProgressDialog.open() }
        else if (exitProgressDialog.visible) exitProgressDialog.close()
        if (!host.exiting && host.qr.length > 0 && !pairDialog.visible) pairDialog.open()
        if (host.qr.length === 0 && pairDialog.visible) pairDialog.close()
    }
    Component.onCompleted: { syncCustomAgentTheme(); syncModalHostState() }
    Connections {
        target: host
        function onCustomAgentsChanged() { window.syncCustomAgentTheme() }
        function onExitConfirmationRequested() { window.showNormal(); window.raise(); window.requestActivate(); exitDialog.open() }
        function onUpdateConfirmationRequested() { hostUpdateDialog.open() }
        function onInstallerConfirmationRequested() { window.showNormal(); window.raise(); window.requestActivate(); installerExitDialog.open() }
        function onExitReady() { exitProgressDialog.close() }
        function onChanged() { window.syncModalHostState() }
        function onProviderDraftReady(draft) {
            window.loadingProviderDraft = true
            if (!providerDialog.visible) { presetSearch.text = ""; window.presetGroupFilter = "all"; presetExpanded.checked = draft.create === true && (!draft.presetId || draft.presetId === "custom") }
            else presetExpanded.checked = false
            window.providerDraft = draft; host.clearMessage()
            window.providerFormError = ""
            var isOfficialName = !draft.name || /官方|Official|ChatGPT/i.test(draft.name)
            customEndpointToggle.checked = draft.official === true && !draft.create && !isOfficialName
            providerName.text = draft.name
            providerAccount.model = window.accountOptions(draft.accounts || [])
            providerAccount.currentIndex = Math.max(0, providerAccount.indexOfValue(draft.authBinding ? (draft.authBinding.accountId || "$default") : ""))
            providerDetails.checked = false
            providerTransportDetails.checked = false
            providerCategory.text = draft.category || "custom"; providerNotes.text = draft.notes || ""; providerWebsite.text = draft.websiteUrl || ""; providerIcon.text = draft.icon || ""; providerOrder.text = String(draft.sortIndex === undefined ? host.providers.length : draft.sortIndex)
            providerCommon.checked = draft.commonConfigEnabled === true || (!!draft.create && draft.kind === "codex")
            providerAddToLive.checked = !!draft.create
            window.loadProviderFields(draft)
            advancedProvider.checked = draft.nativeOnly === true
            window.providerFormDirty = false
            window.loadingProviderDraft = false
            providerDialog.open()
        }
        function onProviderPreviewReady(draft) {
            if (!providerDialog.visible) return
            window.loadingProviderDraft = true
            window.loadProviderFields(draft)
            var current = window.providerDraft; current.official = draft.official === true; window.providerDraft = Object.assign({}, current)
            advancedProvider.checked = window.providerTargetAdvanced
            window.loadingProviderDraft = false
        }
        function onCodexPreferencesReady(preferences) { codexCommonText.text = preferences.commonConfig; preserveCodexLogin.checked = preferences.preserveOfficialLogin; codexProxyRouting.checked = preferences.proxyEnabled === true; host.clearMessage(); codexPreferencesDialog.open() }
        function onCodexPreferencesSaved() { codexPreferencesDialog.close() }
        function onProviderModelsReady(models) {
            if (!providerDialog.visible) return
            if (window.modelRequestConfig !== window.modelQueryConfig()) { window.providerFormError = "接口或凭据已修改，请重新获取模型列表。"; return }
            var slotText = window.modelRequestSlot === "haiku" ? claudeHaiku.text : window.modelRequestSlot === "sonnet" ? claudeSonnet.text : window.modelRequestSlot === "opus" ? claudeOpus.text : window.modelRequestSlot === "subagent" ? claudeSubagent.text : providerModel.text
            var selectedId = window.singleModelSelection ? (window.modelRequestIndex >= 0 ? window.providerModels[window.modelRequestIndex].id : slotText) : ""
            window.fetchedModels = models.map(function(model) { return {id: model.id, name: model.name, selected: model.id === selectedId} }); fetchedModelsDialog.open()
        }
        function onOauthAccountResult(operation, value) {
            if (operation === "start") window.oauthPending = value
            else if (operation === "poll") { if (!value.pending) { window.oauthPending = ({}); window.codexAddDrawerOpen = false; host.oauthAccount("list") } }
            else if (operation !== "cancel") {
                window.oauthAccounts = value
                if (providerDialog.visible && window.officialProvider) {
                    var selectedAccount = providerAccount.currentValue
                    providerAccount.model = window.accountOptions(value)
                    providerAccount.currentIndex = Math.max(0, providerAccount.indexOfValue(selectedAccount))
                }
            }
        }
        function onProviderInfoReady(title, text) { providerInfoDialog.title = title; providerInfoDialog.infoText = text; providerInfoDialog.open() }
        function onProviderSaved() { providerDialog.close() }
    }
}
