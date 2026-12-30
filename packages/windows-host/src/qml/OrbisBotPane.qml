import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Orbis.Host
import "AgentCatalog.js" as AgentCatalog
import "BotAvatarCatalog.js" as BotAvatarCatalog
import "BotWorkbench.js" as Workbench

Item {
    id: root
    objectName: "orbisBotPane"
    required property var controller
    property string pendingInspectItemId: ""
    signal inspectItemConsumed()
    signal openProvidersRequested()
    readonly property var snapshot: controller && controller.hostBot ? controller.hostBot : ({})
    readonly property var dispatchItems: workbench.visibleItems
    onPendingInspectItemIdChanged: if (pendingInspectItemId.length > 0) Qt.callLater(root.consumePendingInspectItem)
    onDispatchItemsChanged: if (pendingInspectItemId.length > 0) Qt.callLater(root.consumePendingInspectItem)
    property string activeCollabGroupId: ""
    // Repeater delegates are recreated on every live snapshot, even while a worker is running.
    property var expandedGroupIds: []
    property var expandedSettlementIds: []
    property var expandedScheduleIds: ({})
    onLiveBotIdChanged: {
        flushOptimisticDispatchPool()
        optimisticDispatchPool = null
        refreshingDispatchPool = false
        expandedGroupIds = []
        expandedSettlementIds = []
        expandedScheduleIds = ({})
        activeCollabGroupId = ""
        if (confirmEngineSwitchDialog && confirmEngineSwitchDialog.visible) confirmEngineSwitchDialog.close()
        if (botScheduleEditorModal && botScheduleEditorModal.visible) botScheduleEditorModal.close()
    }
    onIsOrbisEngineChanged: {
        if (!isOrbisEngine && modelPickerPopup && modelPickerPopup.visible) modelPickerPopup.close()
    }
    readonly property var activeCollabCard: {
        for (const card of workbench.groups) {
            if (card.group.groupId === activeCollabGroupId) return card
        }
        return null
    }
    readonly property var activeCollabGroup: activeCollabCard ? activeCollabCard.group : null
    readonly property var activeCollabMembers: activeCollabCard ? activeCollabCard.members : []
    readonly property var settledRecords: (snapshot.settledRecords || []).slice().sort(
        (a, b) => (b.settledAt || 0) - (a.settledAt || 0))
    readonly property var deskDigest: snapshot.deskDigest || ({})
    readonly property var externalSessions: deskDigest.externalSessions || []
    readonly property var activityKinds: controller ? (controller.activityKinds || []) : []
    readonly property bool busyWrite: !controller || !controller.bridgeReady || activityKinds.indexOf("bot") >= 0
    readonly property bool reading: activityKinds.indexOf("botRead") >= 0

    property string taskFilter: "all"

    readonly property var avatarCatalog: BotAvatarCatalog.catalog

    readonly property string liveBotId: snapshot.botId || (controller ? controller.selectedBotId : "default") || "default"
    readonly property bool liveIsDefault: snapshot.isDefault !== false && liveBotId === "default"
    readonly property var botList: snapshot.bots || []
    readonly property var botTemplates: snapshot.templates || []
    readonly property var liveProjectDirs: snapshot.projectDirs || []
    readonly property var knownDirectories: snapshot.knownDirectories || []
    readonly property bool liveEnabled: snapshot.enabled !== false
    readonly property string liveName: snapshot.name || "Orbis Bot"
    readonly property string liveSpecialty: snapshot.specialty || "全部工作区"
    readonly property string liveAvatarId: snapshot.avatarId || "mochi"
    readonly property string liveHomeDir: snapshot.homeDir || ""
    readonly property bool receiptPending: Boolean(primaryNeedsYouItem?.pendingAction?.requestId?.startsWith("receipt-")
        && primaryNeedsYouItem.pendingAction.options?.[0]?.id === "resubmit_receipt")
    readonly property bool dockSelection: receiptPending || (primaryNeedsYouItem?.pendingAction?.kind === "approval"
        && primaryNeedsYouItem.pendingAction.options?.[0]?.id === "delegate_mcp_always")
    readonly property bool deliveryPending: Boolean(primaryNeedsYouItem && primaryNeedsYouItem.pendingAction && String(primaryNeedsYouItem.pendingAction.requestId).startsWith("delivery-"))
    readonly property bool liveDelegation: snapshot.allowApprovalDelegation === true
    readonly property var workerPermissionSettings: snapshot.codexWorkerPermissionSettings || []
    property var optimisticDispatchPool: null
    property bool refreshingDispatchPool: false
    readonly property bool poolControlsReady: controller !== null && controller.bridgeReady && loadedRevision >= 0 && !reading
    readonly property var dispatchPoolSnapshot: snapshot.dispatchPool || ({})
    readonly property var rawDispatchPoolAgents: dispatchPoolSnapshot.agents || []
    readonly property var dispatchPoolConfig: optimisticDispatchPool !== null ? optimisticDispatchPool : (dispatchPoolSnapshot.config || ({}))
    readonly property var dispatchPoolAgents: {
        if (optimisticDispatchPool === null || !Array.isArray(optimisticDispatchPool.enabledAgents)) {
            return rawDispatchPoolAgents
        }
        const enabledSet = {}
        for (let i = 0; i < optimisticDispatchPool.enabledAgents.length; ++i) {
            enabledSet[String(optimisticDispatchPool.enabledAgents[i])] = true
        }
        const mapped = []
        for (let j = 0; j < rawDispatchPoolAgents.length; ++j) {
            const a = rawDispatchPoolAgents[j]
            if (!a) continue
            mapped.push(Object.assign({}, a, { enabled: Boolean(enabledSet[String(a.agentKind)]) }))
        }
        return mapped
    }
    readonly property var dispatchPoolDefaultOptions: {
        const opts = [{ value: "", label: "自动择优" }]
        for (let i = 0; i < dispatchPoolAgents.length; ++i) {
            const a = dispatchPoolAgents[i]
            if (a && a.enabled !== false) {
                opts.push({ value: String(a.agentKind), label: root.agentDisplayName(a.agentKind) })
            }
        }
        return opts
    }

    onSnapshotChanged: {
        if (refreshingDispatchPool && rawDispatchPoolAgents.some(a => a && a.models && a.models.length > 0)) {
            refreshingDispatchPool = false
            dispatchPoolRefreshTimeout.stop()
        }
        if (!dispatchPoolSaveTimer.running && !busyWrite && optimisticDispatchPool !== null) {
            optimisticDispatchPool = null
        }
    }

    Timer {
        id: dispatchPoolSaveTimer
        interval: 250
        repeat: false
        onTriggered: root.flushOptimisticDispatchPool()
    }

    Timer {
        id: dispatchPoolRefreshTimeout
        interval: 4500
        repeat: false
        onTriggered: root.refreshingDispatchPool = false
    }
    readonly property bool liveLookAroundEnabled: snapshot.lookAroundEnabled === true
    readonly property int liveLookAroundInterval: Number(snapshot.lookAroundIntervalMinutes || 120)
    readonly property bool liveDocsReady: snapshot.soul !== undefined || snapshot.memory !== undefined
    readonly property string liveModelId: snapshot.modelId ? String(snapshot.modelId) : ""
    readonly property string liveModelLabel: snapshot.modelLabel ? String(snapshot.modelLabel) : ""
    readonly property bool liveModelReady: snapshot.modelReady !== false
    readonly property string liveEngineKind: snapshot.engineKind ? String(snapshot.engineKind) : "orbis"
    readonly property bool isOrbisEngine: liveEngineKind === "orbis"
    readonly property var availableEngines: snapshot.availableEngines && snapshot.availableEngines.length > 0
        ? snapshot.availableEngines
        : [{ kind: "orbis", label: "Orbis Bot", ready: true }]
    readonly property string externalEngineUnavailableReason: {
        if (root.isOrbisEngine) return ""
        const opt = root.activeEngineOption()
        if (opt && opt.ready === false) return opt.reason ? String(opt.reason) : "未就绪"
        return ""
    }
    readonly property string liveThinkingLevel: snapshot.thinkingLevel || ""
    readonly property var supportedThinkingLevels: liveModelReady ? (snapshot.supportedThinkingLevels || []) : []
    readonly property var availableModels: snapshot.availableModels || []
    readonly property var liveSchedules: {
        const raw = snapshot ? snapshot.schedules : null
        if (!raw || raw.length === undefined) return []
        const out = []
        for (let i = 0; i < raw.length; ++i) {
            if (raw[i] && raw[i].id) out.push(raw[i])
        }
        return out
    }
    readonly property int activeSchedulesCount: {
        let n = 0
        for (let i = 0; i < liveSchedules.length; ++i) {
            if (liveSchedules[i].enabled === true) ++n
        }
        return n
    }
    readonly property var availableWorkerAgents: {
        const raw = snapshot ? snapshot.availableAgents : null
        if (!raw || raw.length === undefined || raw.length === 0) return ["codex", "claude"]
        const out = []
        for (let i = 0; i < raw.length; ++i) {
            const k = String(raw[i] || "").trim()
            if (k && out.indexOf(k) < 0) out.push(k)
        }
        return out
    }
    readonly property var candidateScheduleDirs: {
        const out = []
        const scoped = liveProjectDirs || []
        if (scoped.length > 0) {
            for (let i = 0; i < scoped.length; ++i) {
                const d = String(scoped[i] || "").trim()
                if (d && out.indexOf(d) < 0) out.push(d)
            }
            return out
        }
        const known = knownDirectories || []
        for (let i = 0; i < known.length && out.length < 6; ++i) {
            const d = String(known[i] || "").trim()
            if (d && out.indexOf(d) < 0) out.push(d)
        }
        return out
    }

    function isScheduleExpanded(scheduleId) {
        return Boolean(scheduleId && expandedScheduleIds[String(scheduleId)])
    }

    function toggleScheduleExpanded(scheduleId) {
        const key = String(scheduleId || "").trim()
        if (!key) return
        const next = Object.assign({}, expandedScheduleIds)
        if (next[key]) delete next[key]
        else next[key] = true
        expandedScheduleIds = next
    }

    function twoDigits(n) {
        const v = Math.max(0, Math.floor(Number(n) || 0))
        return v < 10 ? ("0" + v) : String(v)
    }

    function scheduleWeekdayLabel(day) {
        const labels = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
        const idx = Math.max(0, Math.min(6, Math.floor(Number(day) || 0)))
        return labels[idx]
    }

    function defaultTimeZone() {
        if (controller && controller.systemTimeZoneId) {
            const tz = String(controller.systemTimeZoneId() || "").trim()
            if (tz.length > 0) return tz
        }
        return "UTC"
    }

    function formatEditableLocalDateTime(epochMs) {
        const ms = Number(epochMs)
        const dt = isFinite(ms) && ms > 0 ? new Date(ms) : new Date(Date.now() + 3600000)
        return dt.getFullYear() + "-" + twoDigits(dt.getMonth() + 1) + "-" + twoDigits(dt.getDate())
            + " " + twoDigits(dt.getHours()) + ":" + twoDigits(dt.getMinutes())
    }

    function parseLocalOnceAt(raw) {
        const s = String(raw || "").trim()
        const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[T\s]+(\d{1,2}):(\d{2})$/)
        if (!m) return NaN
        const year = Number(m[1])
        const month = Number(m[2])
        const day = Number(m[3])
        const hour = Number(m[4])
        const minute = Number(m[5])
        if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) return NaN
        const dt = new Date(year, month - 1, day, hour, minute, 0, 0)
        if (!isFinite(dt.getTime())) return NaN
        if (dt.getFullYear() !== year || (dt.getMonth() + 1) !== month || dt.getDate() !== day) return NaN
        return dt.getTime()
    }

    function formatFriendlyScheduleTime(epochMs) {
        const ms = Number(epochMs)
        if (!isFinite(ms) || ms <= 0) return ""
        const dt = new Date(ms)
        if (!isFinite(dt.getTime())) return ""
        const now = new Date()
        const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
        const targetStart = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime()
        const dayDiff = Math.round((targetStart - todayStart) / 86400000)
        const hm = twoDigits(dt.getHours()) + ":" + twoDigits(dt.getMinutes())
        if (dayDiff === 0) return "今天 " + hm
        if (dayDiff === 1) return "明天 " + hm
        if (dayDiff === -1) return "昨天 " + hm
        if (dt.getFullYear() === now.getFullYear()) {
            return twoDigits(dt.getMonth() + 1) + "-" + twoDigits(dt.getDate()) + " " + hm
        }
        return dt.getFullYear() + "-" + twoDigits(dt.getMonth() + 1) + "-" + twoDigits(dt.getDate()) + " " + hm
    }

    function formatScheduleCadence(sched) {
        if (!sched) return ""
        const preset = String(sched.preset || (sched.triggerKind === "once" ? "once" : "custom"))
        const hh = twoDigits(sched.hour !== undefined && sched.hour !== null ? sched.hour : 9)
        const mm = twoDigits(sched.minute !== undefined && sched.minute !== null ? sched.minute : 0)
        if (preset === "hourly") return "每小时 :" + mm
        if (preset === "daily") return "每天 " + hh + ":" + mm
        if (preset === "weekdays") return "工作日 " + hh + ":" + mm
        if (preset === "weekly") {
            const dow = sched.dayOfWeek !== undefined && sched.dayOfWeek !== null ? sched.dayOfWeek : 1
            return "每" + scheduleWeekdayLabel(dow) + " " + hh + ":" + mm
        }
        if (preset === "once" || sched.triggerKind === "once") {
            const t = formatFriendlyScheduleTime(sched.onceAt)
            return t ? ("单次 " + t) : "单次"
        }
        const expr = String(sched.expression || "").trim()
        return expr.length > 0 ? expr : "自定义 Cron"
    }

    function formatScheduleRowSummary(sched) {
        if (!sched) return ""
        const cadence = formatScheduleCadence(sched)
        if (sched.enabled !== true) {
            return cadence ? (cadence + "  已暂停") : "已暂停"
        }
        const nextStr = formatFriendlyScheduleTime(sched.nextRunAt)
        if (nextStr.length > 0) {
            return cadence ? (cadence + "  下次运行 " + nextStr) : ("下次运行 " + nextStr)
        }
        return cadence
    }

    function scheduleRunStatusText(status) {
        switch (String(status || "")) {
        case "running": return "运行中"
        case "succeeded": return "执行成功"
        case "failed": return "执行失败"
        case "skipped_precheck": return "前置跳过"
        case "missed": return "休眠错过"
        default: return ""
        }
    }

    function scheduleRunStatusColor(status) {
        switch (String(status || "")) {
        case "running": return Theme.accent
        case "succeeded": return Theme.success
        case "failed": return Theme.danger
        case "missed": return Theme.warning
        default: return Theme.inkMuted
        }
    }

    function scheduleBadgeText(sched) {
        if (!sched) return ""
        if (sched.enabled !== true && sched.autoDisabledReason && String(sched.autoDisabledReason).trim().length > 0) {
            return "连续失败已自动暂停"
        }
        const runs = sched.recentRuns && sched.recentRuns.length !== undefined ? sched.recentRuns : []
        const st = sched.lastRunStatus || (runs.length > 0 && runs[0] ? runs[0].status : "")
        return scheduleRunStatusText(st)
    }

    function scheduleBadgeColor(sched) {
        if (!sched) return Theme.inkMuted
        if (sched.enabled !== true && sched.autoDisabledReason && String(sched.autoDisabledReason).trim().length > 0) {
            return Theme.danger
        }
        const runs = sched.recentRuns && sched.recentRuns.length !== undefined ? sched.recentRuns : []
        const st = sched.lastRunStatus || (runs.length > 0 && runs[0] ? runs[0].status : "")
        return scheduleRunStatusColor(st)
    }

    function scheduleActionSummary(sched) {
        if (!sched) return ""
        const kind = String(sched.actionKind || "foreman")
        const singleLine = function(s) {
            return String(s || "").replace(/\s+/g, " ").trim()
        }
        if (kind === "command") {
            const cmd = singleLine(sched.command)
            const dir = sched.cwd ? shortPath(String(sched.cwd)) : ""
            return ["脚本命令", cmd, dir].filter(Boolean).join("  ")
        }
        if (kind === "worker") {
            const ag = sched.agentKind ? agentDisplayName(String(sched.agentKind)) : "自动"
            const wt = sched.worktreeMode === "existing" ? "复用当前目录" : "隔离工作树"
            const p = singleLine(sched.prompt)
            return ["直派工人", ag, wt, p].filter(Boolean).join("  ")
        }
        const p = singleLine(sched.prompt)
        return ["唤醒总管", p].filter(Boolean).join("  ")
    }

    property string loadedBotId: ""
    property int loadedRevision: -1

    readonly property var workbench: Workbench.project(snapshot.items || [], snapshot.collabGroups || [], liveDelegation)
    readonly property int runningCount: workbench.running
    readonly property int needsYouCount: workbench.pending
    readonly property int completedCount: workbench.completed
    readonly property int totalTaskCount: workbench.groups.length + workbench.items.length
    readonly property int activeTaskCount: runningCount + needsYouCount
    readonly property var unwatchedExternalSessions: externalSessions.filter(it => !it.watched && !workbench.runtimes.has(it.runtimeId))
    readonly property var filteredExternalSessions: taskFilter === "done" ? [] : unwatchedExternalSessions
    readonly property var filteredCollabGroups: Workbench.filter(workbench.groups, taskFilter)
    readonly property var filteredDispatchItems: Workbench.filter(workbench.items, taskFilter)
    readonly property bool workbenchEmpty: !workbench.items.length && !workbench.groups.length && !unwatchedExternalSessions.length
    readonly property bool hasSecondaryLaneContent: filteredExternalSessions.length > 0 || settledRecords.length > 0
    readonly property bool sideBySideRoster: root.width >= 760
    readonly property bool splitWorkbenchLanes: workspaceColumn.width >= 780 && hasSecondaryLaneContent && (filteredCollabGroups.length > 0 || filteredDispatchItems.length > 0)
    readonly property string workbenchSummary: {
        const parts = []
        const dispatched = workbench.items.length - workbench.watched
        if (workbench.groups.length) parts.push(workbench.groups.length + " 个协作组")
        if (dispatched) parts.push(dispatched + " 项任务")
        if (workbench.watched) parts.push(workbench.watched + " 项跟踪")
        return parts.join("  ")
    }
    readonly property var primaryNeedsYouItem: {
        return dispatchItems.find(it => Workbench.personalItem(it, liveDelegation) && (it.agentKind !== "claude" || it.pendingAction)) ||
            dispatchItems.find(it => Workbench.personalItem(it, liveDelegation)) ||
            dispatchItems.find(it => it.status === "needs_you") || null
    }
    readonly property bool localClaudeWait: !!primaryNeedsYouItem && primaryNeedsYouItem.agentKind === "claude" && !primaryNeedsYouItem.pendingAction
    readonly property var asyncDecisions: Array.isArray(snapshot.asyncDecisions) ? snapshot.asyncDecisions : []
    property int activeAsyncDecisionIndex: 0
    property var selectedAsyncOptionIds: ({})
    property bool asyncCustomReplyOpen: false
    readonly property var activeAsyncDecision: {
        if (!asyncDecisions || asyncDecisions.length === 0) return null
        const idx = Math.max(0, Math.min(activeAsyncDecisionIndex, asyncDecisions.length - 1))
        return asyncDecisions[idx]
    }

    onAsyncDecisionsChanged: {
        if (!asyncDecisions || asyncDecisions.length === 0) {
            activeAsyncDecisionIndex = 0
            selectedAsyncOptionIds = ({})
            asyncCustomReplyOpen = false
        } else if (activeAsyncDecisionIndex >= asyncDecisions.length) {
            activeAsyncDecisionIndex = asyncDecisions.length - 1
            selectedAsyncOptionIds = ({})
            asyncCustomReplyOpen = false
        }
    }

    function toggleAsyncOption(optId) {
        const next = Object.assign({}, selectedAsyncOptionIds)
        if (next[optId]) delete next[optId]
        else next[optId] = true
        selectedAsyncOptionIds = next
    }

    function selectedAsyncIdsList(decision) {
        if (!decision || !Array.isArray(decision.options)) return []
        const out = []
        for (let i = 0; i < decision.options.length; ++i) {
            const id = String(decision.options[i].id || "")
            if (id && selectedAsyncOptionIds[id]) out.push(id)
        }
        return out
    }

    implicitHeight: studioGrid.implicitHeight
    Layout.fillWidth: true

    function agentDisplayName(kind) {
        return AgentCatalog.botDisplayName(kind)
    }

    function engineDisplayLabel(kind) {
        switch (String(kind || "orbis")) {
        case "claude": return "Claude Code"
        case "codex": return "Codex"
        case "agy": return "Antigravity"
        case "pi": return "Pi"
        default: return "Orbis Bot"
        }
    }

    function engineShortLabel(kind) {
        switch (String(kind || "orbis")) {
        case "claude": return "Claude"
        case "codex": return "Codex"
        case "agy": return "AGY"
        case "pi": return "Pi"
        default: return "Orbis"
        }
    }

    function engineMarkKind(kind) {
        const normalized = String(kind || "orbis")
        return normalized === "orbis" ? "orbisBot" : normalized
    }

    function activeEngineOption() {
        const list = root.availableEngines || []
        for (let i = 0; i < list.length; i += 1) {
            const item = list[i]
            if (item && String(item.kind || "") === root.liveEngineKind) return item
        }
        return null
    }

    function shortPath(path) {
        if (!path) return ""
        const m = path.match(/^\/Users\/[^/]+(\/.*)?$/)
        if (m) return "~" + (m[1] || "")
        return path
    }

    function syncFromSnapshot() {
        const rev = snapshot.revision !== undefined ? Number(snapshot.revision) : -1
        const bid = liveBotId
        if (rev < 0) return
        if (rev === loadedRevision && bid === loadedBotId) return
        loadedBotId = bid
        loadedRevision = rev
    }

    function savePatch(patch) {
        if (busyWrite || loadedRevision < 0) return
        const payload = { botId: liveBotId, expectedRevision: loadedRevision }
        const keys = Object.keys(patch)
        for (let i = 0; i < keys.length; ++i) {
            payload[keys[i]] = patch[keys[i]]
        }
        controller.saveBot(payload)
    }

    function saveWorkerPermission(id, value) {
        if (loadedBotId !== liveBotId || reading) return
        const values = {}
        for (const setting of workerPermissionSettings) {
            const selected = setting.id === id ? value : setting.currentValue
            if (selected) values[setting.id] = selected
        }
        savePatch({ codexWorkerPermissions: values })
    }

    function flushOptimisticDispatchPool() {
        if (dispatchPoolSaveTimer.running) dispatchPoolSaveTimer.stop()
        if (optimisticDispatchPool === null || !controller || loadedRevision < 0) return
        const payload = {
            botId: liveBotId,
            expectedRevision: loadedRevision,
            dispatchPool: optimisticDispatchPool
        }
        controller.saveBot(payload)
    }

    function requestRefreshDispatchPool() {
        if (!controller || refreshingDispatchPool) return
        refreshingDispatchPool = true
        dispatchPoolRefreshTimeout.restart()
        controller.controlBot("refresh_dispatch_pool")
    }

    function buildNextDispatchPool(mutator) {
        if (loadedBotId !== liveBotId || reading || loadedRevision < 0) return
        const cfg = dispatchPoolConfig || ({})
        const enabledAgents = Array.isArray(cfg.enabledAgents)
            ? cfg.enabledAgents.slice()
            : rawDispatchPoolAgents.filter(a => a && a.enabled !== false).map(a => String(a.agentKind))
        const allowedModels = {}
        const rawAllowed = cfg.allowedModels || ({})
        const kinds = Object.keys(rawAllowed)
        for (let i = 0; i < kinds.length; ++i) {
            const k = kinds[i]
            if (Array.isArray(rawAllowed[k])) allowedModels[k] = rawAllowed[k].slice()
        }
        let defaultWorker = cfg.defaultWorker && cfg.defaultWorker.agentKind
            ? Object.assign({}, cfg.defaultWorker)
            : null
        const draft = {
            enabledAgents: enabledAgents,
            allowedModels: allowedModels,
            defaultWorker: defaultWorker
        }
        mutator(draft)
        if (draft.defaultWorker && draft.enabledAgents.indexOf(String(draft.defaultWorker.agentKind)) < 0) {
            draft.defaultWorker = null
        }
        if (draft.defaultWorker && draft.defaultWorker.model) {
            const allowList = draft.allowedModels[draft.defaultWorker.agentKind]
            if (Array.isArray(allowList) && allowList.indexOf(String(draft.defaultWorker.model)) < 0) {
                delete draft.defaultWorker.model
            }
        }
        const out = { enabledAgents: draft.enabledAgents }
        if (Object.keys(draft.allowedModels).length > 0) out.allowedModels = draft.allowedModels
        if (draft.defaultWorker && draft.defaultWorker.agentKind) out.defaultWorker = draft.defaultWorker
        else out.defaultWorker = null
        optimisticDispatchPool = out
        dispatchPoolSaveTimer.restart()
    }

    function toggleDispatchPoolAgent(kind) {
        buildNextDispatchPool(function(draft) {
            const idx = draft.enabledAgents.indexOf(kind)
            if (idx >= 0) draft.enabledAgents.splice(idx, 1)
            else draft.enabledAgents.push(kind)
        })
    }

    function isDispatchPoolModelAllowed(kind, modelId) {
        const rawAllowed = (dispatchPoolConfig && dispatchPoolConfig.allowedModels) || ({})
        const list = rawAllowed[kind]
        if (!Array.isArray(list)) return true
        return list.indexOf(modelId) >= 0
    }

    function hasDispatchPoolModelFilter(kind) {
        const rawAllowed = (dispatchPoolConfig && dispatchPoolConfig.allowedModels) || ({})
        return Array.isArray(rawAllowed[kind])
    }

    function dispatchPoolAgentModelSummary(agentObj) {
        if (!agentObj || agentObj.enabled === false) return "未启用调度"
        const models = agentObj.models || []
        const rawAllowed = (dispatchPoolConfig && dispatchPoolConfig.allowedModels) || ({})
        const list = rawAllowed[agentObj.agentKind]
        if (!Array.isArray(list)) {
            if (models.length === 0 && refreshingDispatchPool) return "正在读取模型…"
            return models.length > 0 ? ("全部模型 (" + models.length + ")") : "全部模型"
        }
        if (list.length === 0) return "未开放模型"
        return models.length > 0 ? ("已选 " + list.length + "/" + models.length + " 个模型") : ("已限定 " + list.length + " 个模型")
    }

    function toggleDispatchPoolModel(agentObj, modelId) {
        if (!agentObj) return
        const kind = String(agentObj.agentKind)
        const allIds = (agentObj.models || []).map(m => String(m.id || "")).filter(id => id.length > 0)
        buildNextDispatchPool(function(draft) {
            const cur = Array.isArray(draft.allowedModels[kind]) ? draft.allowedModels[kind].slice() : allIds.slice()
            const idx = cur.indexOf(modelId)
            if (idx >= 0) cur.splice(idx, 1)
            else cur.push(modelId)
            if (allIds.length > 0 && cur.length === allIds.length) delete draft.allowedModels[kind]
            else draft.allowedModels[kind] = cur
        })
    }

    function resetDispatchPoolAgentModels(kind) {
        buildNextDispatchPool(function(draft) {
            delete draft.allowedModels[kind]
        })
    }

    function setDispatchPoolDefaultAgent(kindOrEmpty) {
        const curKind = (dispatchPoolConfig && dispatchPoolConfig.defaultWorker && dispatchPoolConfig.defaultWorker.agentKind)
            ? String(dispatchPoolConfig.defaultWorker.agentKind)
            : ""
        if ((kindOrEmpty || "") === curKind) return
        buildNextDispatchPool(function(draft) {
            if (!kindOrEmpty) draft.defaultWorker = null
            else draft.defaultWorker = { agentKind: kindOrEmpty }
        })
    }

    function effectiveBotStatus(enabledFlag, st, runCnt, needCnt) {
        if (needCnt > 0) return "needs_you"
        if (runCnt > 0 || (enabledFlag !== false && st === "running")) return "running"
        if (enabledFlag === false) return "offline"
        return "idle"
    }

    function thinkingLabel(level) {
        const labels = { off: "关闭", minimal: "极简", low: "敏捷", medium: "均衡", high: "深入", xhigh: "超深", max: "最大" }
        return labels[level] || level
    }

    function heroModelSummary() {
        if (!liveModelReady) return "未配置模型"
        let base = ""
        if (!liveModelId) {
            base = liveModelLabel ? liveModelLabel : "自动模型"
        } else {
            for (let i = 0; i < availableModels.length; ++i) {
                const item = availableModels[i]
                if (item && item.id === liveModelId) {
                    base = item.label || item.modelId || liveModelId
                    break
                }
            }
            if (!base) base = liveModelLabel || liveModelId
        }
        return liveThinkingLevel && liveThinkingLevel !== "off"
            ? base + "  " + thinkingLabel(liveThinkingLevel)
            : base
    }

    function currentModelSummary() {
        if (!liveModelReady) return "未检测到可用模型凭据"
        if (!liveModelId) {
            return liveModelLabel ? ("自动跟随  " + liveModelLabel) : "自动跟随默认供应商"
        }
        for (let i = 0; i < availableModels.length; ++i) {
            const item = availableModels[i]
            if (item && item.id === liveModelId) {
                const p = item.providerLabel || item.provider || ""
                return (item.label || item.modelId || liveModelId) + (p ? ("  " + p) : "")
            }
        }
        return liveModelLabel || liveModelId
    }

    function statusText() {
        if (!liveEnabled) {
            if (needsYouCount > 0) return needsYouCount + (localClaudeWait || deliveryPending ? " 个等待处理 · MCP" : " 个等待审批 · MCP")
            if (runningCount > 0) return runningCount + " 项进行中 · MCP"
            return "未启用"
        }
        if (needsYouCount > 0) return needsYouCount + (localClaudeWait || deliveryPending ? " 个等待处理" : " 个等待审批")
        if (runningCount > 0) return runningCount + " 项进行中"
        if (snapshot.status === "running") return "思考中"
        if (isOrbisEngine && !liveModelReady) return "等待配置模型"
        if (!isOrbisEngine && externalEngineUnavailableReason.length > 0) return externalEngineUnavailableReason
        return "空闲"
    }

    function statusColor() {
        if (!liveEnabled) {
            if (needsYouCount > 0) return Theme.warning
            if (runningCount > 0) return Theme.success
            return Theme.inkFaint
        }
        if (needsYouCount > 0) return Theme.warning
        if (runningCount > 0 || snapshot.status === "running") return Theme.success
        if (isOrbisEngine && !liveModelReady) return Theme.warning
        if (!isOrbisEngine && externalEngineUnavailableReason.length > 0) return Theme.warning
        return Theme.inkMuted
    }

    function headerScopeCaption() {
        if (!liveEnabled) {
            if (needsYouCount > 0 || runningCount > 0) return "内置总管已暂停 · 外部 MCP 编排任务运行中"
            return "已暂停，不再接管新任务"
        }
        if (isOrbisEngine && !liveModelReady) return "未配置模型，工作台与审批仍可正常使用"
        if (liveProjectDirs.length > 0) return "负责 " + liveProjectDirs.length + " 个项目目录"
        return "全部工作区"
    }

    function rosterSubtitle(bot) {
        const need = bot.id === root.liveBotId ? root.needsYouCount : Number(bot.needsYouCount || 0)
        const run = bot.id === root.liveBotId ? root.runningCount : Number(bot.runningCount || 0)
        if (need > 0) return need + " 项待确认"
        if (run > 0) return run + " 项进行中"
        if (bot.enabled === false) return "已暂停"
        const dirs = bot.projectDirs || []
        if (dirs.length === 1) return pathBasename(dirs[0])
        if (dirs.length === 2) return pathBasename(dirs[0]) + "、" + pathBasename(dirs[1])
        if (dirs.length > 2) return pathBasename(dirs[0]) + " 等 " + dirs.length + " 个目录"
        return "全部工作区"
    }

    function itemStatusLabel(status, isWatched) {
        if (status === "needs_you") return "待确认"
        if (status === "running") return isWatched ? "跟踪中" : "执行中"
        if (status === "failed") return "异常待检"
        return isWatched ? "原会话就绪" : "已交卷"
    }

    function itemStatusColor(status) {
        if (status === "needs_you") return Theme.warning
        if (status === "running") return Theme.success
        if (status === "failed") return Theme.danger
        return Theme.accent
    }

    function pathBasename(p) {
        const s = String(p || "").trim().replace(/[\\/]+$/, "")
        if (!s) return "project"
        const parts = s.split(/[\\/]/)
        return parts[parts.length - 1] || s
    }

    function expandLocalDirPath(rawPath) {
        let s = String(rawPath || "").trim().replace(/^["']+|["']+$/g, "")
        if (!s) return ""
        if (s === "~" || s.indexOf("~/") === 0 || s.indexOf("~\\") === 0) {
            const hm = String(root.liveHomeDir || "").match(/^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)/)
            if (hm && hm[1]) {
                s = hm[1] + s.slice(1)
            }
        }
        if (s.length > 1) s = s.replace(/[\/]+$/, "")
        return s
    }

    function openCreateBotDialog() {
        newBotNameField.text = ""
        createBotPopup.selectedDirs = []
        createBotPopup.selectedAvatarId = "rocket"
        createBotPopup.selectedEngineKind = "orbis"
        createBotPopup.open()
    }

    function consumePendingInspectItem() {
        if (!pendingInspectItemId || snapshot.revision === undefined) return
        const targetId = pendingInspectItemId
        const all = (snapshot.items && snapshot.items.length !== undefined) ? snapshot.items : []
        let target = null
        for (let i = 0; i < all.length; ++i) {
            if (all[i] && all[i].id === targetId) { target = all[i]; break }
        }
        inspectItemConsumed()
        if (target && (String(target.sessionId || "").trim().length > 0 || String(target.runtimeId || "").trim().length > 0)) {
            itemPreview.showItem(target)
        }
    }

    Component.onCompleted: {
        if (controller && controller.bridgeReady && snapshot.revision === undefined) {
            controller.loadBot()
        }
        syncFromSnapshot()
        if (pendingInspectItemId.length > 0) Qt.callLater(root.consumePendingInspectItem)
    }

    Connections {
        target: root.controller
        function onHostBotChanged() {
            root.syncFromSnapshot()
        }
    }

    // ─── Responsive Desktop Master-Detail Bot Studio ─────────────────────────
    GridLayout {
        id: studioGrid
        width: root.width
        columns: root.sideBySideRoster ? 2 : 1
        columnSpacing: 20
        rowSpacing: 20

        // ─── LEFT RAIL: Bot Team Selector ────────────────────────────────────
        Card {
            id: botRosterCard
            objectName: "botFleetBar"
            Layout.preferredWidth: root.sideBySideRoster ? (root.width >= 1080 ? 240 : 216) : -1
            Layout.minimumWidth: 0
            Layout.fillWidth: !root.sideBySideRoster
            Layout.alignment: Qt.AlignTop
            padding: 16

            ColumnLayout {
                id: rosterCol
                anchors.left: parent.left
                anchors.right: parent.right
                spacing: 12

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 8

                    Label {
                        text: "Bot 团队"
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        font.weight: Font.DemiBold
                    }

                    Label {
                        text: String(Math.max(1, root.botList.length))
                        color: Theme.inkMuted
                        font.pixelSize: Theme.caption
                        font.weight: Font.DemiBold
                        font.features: ({ "tnum": 1 })
                    }

                    Item { Layout.fillWidth: true }

                    AbstractButton {
                        id: createBotIconBtn
                        objectName: "createBotBtn"
                        implicitWidth: 32
                        implicitHeight: 32
                        padding: 0
                        hoverEnabled: true
                        enabled: !root.busyWrite && root.controller && root.controller.bridgeReady
                        Accessible.role: Accessible.Button
                        Accessible.name: "新建 Bot"
                        ToolTip.visible: hovered
                        ToolTip.delay: 350
                        ToolTip.text: "新建项目 Bot"
                        HoverHandler { cursorShape: createBotIconBtn.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                        onClicked: root.openCreateBotDialog()
                        background: Surface {
                            anchors.fill: parent
                            anchors.margins: -6
                            margin: 6
                            cornerRadius: 16
                            inset: createBotIconBtn.down
                            hovered: createBotIconBtn.hovered
                            focused: createBotIconBtn.activeFocus
                            disabled: !createBotIconBtn.enabled
                            shadowScale: 0.4
                        }
                        contentItem: Item {
                            SymbolIcon {
                                anchors.centerIn: parent
                                name: "add"
                                color: !createBotIconBtn.enabled ? Theme.inkFaint : (createBotIconBtn.hovered ? Theme.accent : Theme.ink)
                                width: 16
                                height: 16
                            }
                        }
                    }
                }

                // Vertical list on desktop side rail; horizontal wrap on narrow single-column windows
                Flow {
                    id: rosterFlow
                    Layout.fillWidth: true
                    spacing: 8

                    Repeater {
                        model: root.botList
                        delegate: AbstractButton {
                            id: rosterItem
                            required property var modelData
                            readonly property string itemBotId: modelData.id || "default"
                            readonly property bool selected: itemBotId === root.liveBotId
                            readonly property string itemEngineKind: itemBotId === root.liveBotId ? root.liveEngineKind : (modelData.engineKind ? String(modelData.engineKind) : "orbis")
                            readonly property int pendingCount: itemBotId === root.liveBotId ? root.needsYouCount : Number(modelData.needsYouCount || 0)
                            readonly property int activeCount: itemBotId === root.liveBotId ? root.runningCount : Number(modelData.runningCount || 0)
                            readonly property string itemStatus: root.effectiveBotStatus(modelData.enabled, modelData.status, activeCount, pendingCount)
                            objectName: "botChip_" + itemBotId
                            width: root.sideBySideRoster ? rosterFlow.width : Math.min(220, Math.max(168, rosterItemRow.implicitWidth + 28))
                            implicitHeight: 58
                            leftPadding: 10
                            rightPadding: 10
                            topPadding: 0
                            bottomPadding: 0
                            hoverEnabled: true
                            Accessible.role: Accessible.Button
                            Accessible.name: (modelData.name || itemBotId) + (itemEngineKind !== "orbis" ? (" " + root.engineDisplayLabel(itemEngineKind)) : "") + " " + root.rosterSubtitle(modelData)
                            Accessible.selected: selected
                            HoverHandler { cursorShape: Qt.PointingHandCursor }
                            onClicked: if (root.controller) root.controller.selectBot(itemBotId)

                            background: Item {
                                Surface {
                                    anchors.fill: parent
                                    anchors.margins: -6
                                    margin: 6
                                    cornerRadius: Theme.concentricRadius(Theme.radiusLg, botRosterCard.padding, 10)
                                    inset: true
                                    shadowScale: 0.4
                                    opacity: rosterItem.selected || rosterItem.down ? 1 : 0
                                    focused: rosterItem.activeFocus
                                    Behavior on opacity { enabled: Theme.motionEnabled; NumberAnimation { duration: Theme.durSelection; easing.type: Easing.OutCubic } }
                                }
                                Rectangle {
                                    anchors.fill: parent
                                    radius: Theme.concentricRadius(Theme.radiusLg, botRosterCard.padding, 10)
                                    color: !rosterItem.selected && rosterItem.hovered ? Theme.surfaceLift : "transparent"
                                    Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                                }
                            }

                            contentItem: Item {
                                clip: true
                                RowLayout {
                                    id: rosterItemRow
                                    anchors.fill: parent
                                    spacing: 10

                                    OrbisBotAvatar {
                                        Layout.preferredWidth: 38
                                        Layout.preferredHeight: 38
                                        avatarId: modelData.avatarId || "mochi"
                                        status: rosterItem.itemStatus
                                        showStatusDot: true
                                        ringColor: Theme.surfaceBase
                                    }

                                    ColumnLayout {
                                        Layout.fillWidth: true
                                        Layout.minimumWidth: 0
                                        spacing: 2

                                        RowLayout {
                                            Layout.fillWidth: true
                                            Layout.minimumWidth: 0
                                            spacing: 6

                                            Label {
                                                Layout.fillWidth: true
                                                Layout.minimumWidth: 0
                                                text: modelData.name || rosterItem.itemBotId
                                                color: rosterItem.selected ? Theme.accent : Theme.ink
                                                font.pixelSize: Theme.label
                                                font.weight: Font.DemiBold
                                                elide: Text.ElideRight
                                            }

                                            Rectangle {
                                                objectName: "botRosterEngineBadge_" + rosterItem.itemBotId
                                                visible: rosterItem.itemEngineKind !== "orbis"
                                                Layout.preferredWidth: 18
                                                Layout.preferredHeight: 18
                                                Layout.alignment: Qt.AlignVCenter
                                                radius: 6
                                                color: Qt.alpha(Theme.agent(root.engineMarkKind(rosterItem.itemEngineKind)), Theme.dark ? 0.18 : 0.11)

                                                AgentMark {
                                                    anchors.centerIn: parent
                                                    width: 12
                                                    height: 12
                                                    kind: root.engineMarkKind(rosterItem.itemEngineKind)
                                                }
                                            }
                                        }

                                        Label {
                                            Layout.fillWidth: true
                                            Layout.minimumWidth: 0
                                            text: root.rosterSubtitle(modelData)
                                            color: rosterItem.pendingCount > 0 ? Theme.warning
                                                : (rosterItem.activeCount > 0 ? Theme.success : Theme.inkMuted)
                                            font.pixelSize: Theme.caption
                                            elide: Text.ElideRight
                                        }
                                    }

                                    Rectangle {
                                        visible: rosterItem.pendingCount > 0
                                        implicitHeight: 22
                                        implicitWidth: String(rosterItem.pendingCount).length <= 1
                                            ? 22
                                            : Theme.capsuleWidth(22, rosterBadgeLbl.implicitWidth, false, false, 0, 0)
                                        radius: 11
                                        color: Qt.alpha(Theme.warning, Theme.dark ? 0.22 : 0.14)
                                        Label {
                                            id: rosterBadgeLbl
                                            anchors.centerIn: parent
                                            text: String(rosterItem.pendingCount)
                                            color: Theme.warning
                                            font.pixelSize: Theme.caption
                                            font.weight: Font.DemiBold
                                            font.features: ({ "tnum": 1 })
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // ─── RIGHT WORKSPACE: Focused Bot Header + Attention + Multi-Lane Workbench ─
        ColumnLayout {
            id: workspaceColumn
            Layout.fillWidth: true
            Layout.preferredWidth: 1
            Layout.minimumWidth: 0
            Layout.alignment: Qt.AlignTop
            spacing: 20

            // 1. Calm Focused Bot Command Header
            Card {
                id: botHeaderCard
                objectName: "botHeaderCard"
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                padding: 20

                ColumnLayout {
                    id: heroCol
                    anchors.left: parent.left
                    anchors.right: parent.right
                    spacing: 14

                    // Tier 1: Identity, Live Status & Primary Controls
                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 14

                        OrbisBotAvatar {
                            objectName: "botHeaderMascot"
                            Layout.preferredWidth: 54
                            Layout.preferredHeight: 54
                            avatarId: root.liveAvatarId
                            interactive: !root.busyWrite && root.loadedRevision >= 0
                            showStatusDot: true
                            ringColor: Theme.surfaceBase
                            status: root.effectiveBotStatus(root.liveEnabled, root.snapshot.status, root.runningCount, root.needsYouCount)
                            animated: status === "running"
                            onClicked: avatarPickerPopup.open()
                        }

                        ColumnLayout {
                            Layout.fillWidth: true
                            Layout.minimumWidth: 0
                            spacing: 4

                            RowLayout {
                                id: heroTitleRow
                                Layout.fillWidth: true
                                spacing: 10

                                Label {
                                    Layout.maximumWidth: Math.max(
                                        96,
                                        heroTitleRow.width
                                            - statusBadgeWrap.implicitWidth - 10
                                            - (botEngineBadgeBtn.visible ? (botEngineBadgeBtn.implicitWidth + 10) : 0)
                                    )
                                    text: root.liveName
                                    color: Theme.ink
                                    font.pixelSize: Theme.title
                                    font.weight: Font.DemiBold
                                    elide: Text.ElideRight
                                }

                                AbstractButton {
                                    id: botEngineBadgeBtn
                                    objectName: "botEngineBadgeBtn"
                                    readonly property bool engineUnavailable: !root.isOrbisEngine && root.externalEngineUnavailableReason.length > 0
                                    visible: !root.isOrbisEngine
                                    Layout.alignment: Qt.AlignVCenter
                                    implicitHeight: 26
                                    implicitWidth: engineUnavailable ? (botEngineBadgeRow.implicitWidth + 18) : 26
                                    leftPadding: engineUnavailable ? 9 : 0
                                    rightPadding: engineUnavailable ? 9 : 0
                                    hoverEnabled: true
                                    enabled: root.loadedRevision >= 0
                                    Accessible.role: Accessible.Button
                                    Accessible.name: "驱动底座 " + root.engineDisplayLabel(root.liveEngineKind)
                                        + (engineUnavailable ? (" " + root.externalEngineUnavailableReason) : "")
                                    ToolTip.visible: hovered
                                    ToolTip.delay: 300
                                    ToolTip.text: engineUnavailable
                                        ? (root.engineDisplayLabel(root.liveEngineKind) + " · " + root.externalEngineUnavailableReason)
                                        : ("驱动底座：" + root.engineDisplayLabel(root.liveEngineKind))
                                    HoverHandler { cursorShape: botEngineBadgeBtn.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                    onClicked: botSettingsPopup.open()
                                    background: Rectangle {
                                        radius: 13
                                        color: botEngineBadgeBtn.engineUnavailable
                                            ? Qt.alpha(Theme.warning, Theme.dark ? 0.18 : 0.11)
                                            : (botEngineBadgeBtn.down ? Theme.surfaceBase : (botEngineBadgeBtn.hovered ? Theme.surfaceTop : Theme.surfaceLift))
                                        Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                                    }
                                    contentItem: Item {
                                        Row {
                                            id: botEngineBadgeRow
                                            anchors.centerIn: parent
                                            spacing: 5
                                            AgentMark {
                                                anchors.verticalCenter: parent.verticalCenter
                                                kind: root.engineMarkKind(root.liveEngineKind)
                                                width: 14
                                                height: 14
                                                opacity: botEngineBadgeBtn.engineUnavailable ? 0.65 : 1.0
                                            }
                                            Label {
                                                visible: botEngineBadgeBtn.engineUnavailable
                                                anchors.verticalCenter: parent.verticalCenter
                                                text: root.externalEngineUnavailableReason
                                                color: Theme.warning
                                                font.pixelSize: Theme.caption
                                                font.weight: Font.Medium
                                            }
                                        }
                                    }
                                }

                                StatusLabel {
                                    id: statusBadgeWrap
                                    labelObjectName: "botStatusLabel"
                                    text: root.statusText()
                                    color: root.statusColor()
                                    dotColor: root.statusColor()
                                    idle: root.runningCount === 0 && root.needsYouCount === 0 && (!root.liveEnabled || root.snapshot.status !== "running")
                                    syncing: root.needsYouCount === 0 && (root.runningCount > 0 || (root.liveEnabled && root.snapshot.status === "running"))
                                    font.pixelSize: Theme.label
                                    font.weight: Font.DemiBold
                                    font.features: ({ "tnum": 1 })
                                }

                                Item { Layout.fillWidth: true }
                            }

                            Label {
                                Layout.fillWidth: true
                                Layout.minimumWidth: 0
                                text: root.headerScopeCaption()
                                color: root.liveEnabled && root.isOrbisEngine && !root.liveModelReady
                                    ? Theme.warning : Theme.inkMuted
                                font.pixelSize: Theme.caption
                                elide: Text.ElideRight
                                maximumLineCount: 1
                            }
                        }

                        RowLayout {
                            Layout.alignment: Qt.AlignVCenter
                            spacing: 10

                            AgentLatch {
                                objectName: "toggleBotEnabledBtn"
                                powered: root.liveEnabled
                                enabled: !root.busyWrite && root.loadedRevision >= 0
                                Accessible.name: "启用 " + root.liveName
                                onClicked: root.savePatch({ enabled: !root.liveEnabled })
                            }

                            ActionButton {
                                objectName: "resetBotBtn"
                                text: "新对话"
                                compact: true
                                pill: true
                                implicitHeight: 36
                                font.pixelSize: Theme.label
                                enabled: !root.busyWrite && root.loadedRevision >= 0
                                onClicked: confirmResetPopup.open()
                            }

                            AbstractButton {
                                id: openBotSettingsBtn
                                objectName: "openBotSettingsBtn"
                                implicitWidth: 36
                                implicitHeight: 36
                                padding: 0
                                hoverEnabled: true
                                enabled: root.loadedRevision >= 0
                                Accessible.role: Accessible.Button
                                Accessible.name: "Bot 设置"
                                ToolTip.visible: hovered
                                ToolTip.delay: 350
                                ToolTip.text: "Bot 设置"
                                HoverHandler { cursorShape: openBotSettingsBtn.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                onClicked: botSettingsPopup.open()
                                background: Surface {
                                    anchors.fill: parent
                                    anchors.margins: -6
                                    margin: 6
                                    cornerRadius: 18
                                    inset: openBotSettingsBtn.down
                                    hovered: openBotSettingsBtn.hovered
                                    focused: openBotSettingsBtn.activeFocus
                                    disabled: !openBotSettingsBtn.enabled
                                    shadowScale: 0.4
                                }
                                contentItem: Item {
                                    SymbolIcon {
                                        anchors.centerIn: parent
                                        name: "settings"
                                        color: openBotSettingsBtn.hovered ? Theme.accent : Theme.inkMuted
                                        width: 18
                                        height: 18
                                    }
                                }
                            }
                        }
                    }

                    // Tier 2: Quiet Context & Config Strip (Flat nested lift surfaces, zero hard borders)
                    Flow {
                        id: heroMetaFlow
                        Layout.fillWidth: true
                        Layout.minimumWidth: 0
                        spacing: 8

                        Repeater {
                            model: root.liveProjectDirs
                            delegate: AbstractButton {
                                id: projDirChip
                                required property string modelData
                                required property int index
                                objectName: "botProjectDirChip_" + index
                                implicitHeight: 30
                                topPadding: 0
                                bottomPadding: 0
                                leftPadding: Theme.capsuleIconPadding(30, 14)
                                rightPadding: Theme.capsuleTextPadding(30)
                                hoverEnabled: true
                                ToolTip.visible: hovered
                                ToolTip.delay: 350
                                ToolTip.text: root.shortPath(modelData)
                                HoverHandler { cursorShape: Qt.PointingHandCursor }
                                onClicked: if (root.controller) root.controller.openBotPath(modelData)
                                background: Rectangle {
                                    radius: 15
                                    color: projDirChip.down ? Theme.surfaceBase : (projDirChip.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                                    Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                                }
                                contentItem: Row {
                                    spacing: 6
                                    SymbolIcon {
                                        anchors.verticalCenter: parent.verticalCenter
                                        name: "folder"
                                        color: projDirChip.hovered ? Theme.accent : Theme.inkMuted
                                        width: 14
                                        height: 14
                                    }
                                    Label {
                                        anchors.verticalCenter: parent.verticalCenter
                                        text: root.pathBasename(modelData)
                                        color: projDirChip.hovered ? Theme.accent : Theme.ink
                                        font.pixelSize: Theme.caption
                                        font.weight: Font.Medium
                                    }
                                }
                            }
                        }

                        AbstractButton {
                            id: botModelSelectBtn
                            objectName: "botModelSelectBtn"
                            visible: root.isOrbisEngine
                            implicitHeight: 30
                            width: Math.min(implicitWidth, Math.max(140, heroMetaFlow.width))
                            topPadding: 0
                            bottomPadding: 0
                            leftPadding: Theme.capsuleIconPadding(30, 14)
                            rightPadding: Theme.capsuleIconPadding(30, 14)
                            hoverEnabled: true
                            enabled: !root.busyWrite && root.loadedRevision >= 0
                            HoverHandler { cursorShape: botModelSelectBtn.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                            onClicked: modelPickerPopup.open()
                            background: Rectangle {
                                radius: 15
                                color: botModelSelectBtn.down ? Theme.surfaceBase : (botModelSelectBtn.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                                Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                            }
                            contentItem: RowLayout {
                                spacing: 5
                                SymbolIcon {
                                    Layout.preferredWidth: 14
                                    Layout.preferredHeight: 14
                                    name: "tune"
                                    color: !root.liveModelReady ? Theme.warning : (botModelSelectBtn.hovered ? Theme.accent : Theme.inkMuted)
                                }
                                Label {
                                    Layout.fillWidth: true
                                    Layout.minimumWidth: 0
                                    text: root.heroModelSummary()
                                    color: !root.liveModelReady ? Theme.warning : (botModelSelectBtn.hovered ? Theme.ink : Theme.inkMuted)
                                    font.pixelSize: Theme.caption
                                    font.weight: Font.Medium
                                    elide: Text.ElideRight
                                }
                                SymbolIcon {
                                    Layout.preferredWidth: 14
                                    Layout.preferredHeight: 14
                                    name: "keyboard_arrow_down"
                                    color: !root.liveModelReady ? Theme.warning : Theme.inkMuted
                                }
                            }
                        }

                        AbstractButton {
                            id: openBotDocsBtn
                            objectName: "openBotDocsBtn"
                            implicitHeight: 30
                            topPadding: 0
                            bottomPadding: 0
                            leftPadding: Theme.capsuleIconPadding(30, 14)
                            rightPadding: Theme.capsuleTextPadding(30)
                            hoverEnabled: true
                            enabled: root.loadedRevision >= 0 && root.liveDocsReady && !root.reading
                            HoverHandler { cursorShape: openBotDocsBtn.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                            onClicked: botDocsPopup.openEditor()
                            background: Rectangle {
                                radius: 15
                                color: openBotDocsBtn.down ? Theme.surfaceBase : (openBotDocsBtn.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                                Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                            }
                            contentItem: Row {
                                spacing: 6
                                SymbolIcon {
                                    anchors.verticalCenter: parent.verticalCenter
                                    name: "description"
                                    color: openBotDocsBtn.hovered ? Theme.accent : Theme.inkMuted
                                    width: 14
                                    height: 14
                                }
                                Label {
                                    anchors.verticalCenter: parent.verticalCenter
                                    text: "准则与记忆"
                                    color: openBotDocsBtn.hovered ? Theme.ink : Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                    font.weight: Font.Medium
                                }
                            }
                        }

                        AbstractButton {
                            id: openBotSchedulesPillBtn
                            objectName: "openBotSchedulesPillBtn"
                            visible: root.activeSchedulesCount > 0
                            implicitHeight: 30
                            topPadding: 0
                            bottomPadding: 0
                            leftPadding: Theme.capsuleIconPadding(30, 14)
                            rightPadding: Theme.capsuleTextPadding(30)
                            hoverEnabled: true
                            enabled: root.loadedRevision >= 0
                            HoverHandler { cursorShape: openBotSchedulesPillBtn.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                            onClicked: botSettingsPopup.openToSchedules()
                            background: Rectangle {
                                radius: 15
                                color: openBotSchedulesPillBtn.down ? Theme.surfaceBase : (openBotSchedulesPillBtn.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                                Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                            }
                            contentItem: Row {
                                spacing: 6
                                SymbolIcon {
                                    anchors.verticalCenter: parent.verticalCenter
                                    name: "history"
                                    color: openBotSchedulesPillBtn.hovered ? Theme.accent : Theme.inkMuted
                                    width: 14
                                    height: 14
                                }
                                Label {
                                    anchors.verticalCenter: parent.verticalCenter
                                    text: "定时任务 " + root.activeSchedulesCount
                                    color: openBotSchedulesPillBtn.hovered ? Theme.ink : Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                    font.weight: Font.Medium
                                    font.features: ({ "tnum": 1 })
                                }
                            }
                        }

                        Item {
                            visible: root.liveDelegation && root.liveEnabled
                            implicitHeight: 30
                            implicitWidth: delegationMetaRow.implicitWidth + 12
                            Row {
                                id: delegationMetaRow
                                anchors.verticalCenter: parent.verticalCenter
                                anchors.left: parent.left
                                anchors.leftMargin: 4
                                spacing: 5
                                SymbolIcon {
                                    anchors.verticalCenter: parent.verticalCenter
                                    name: "shield"
                                    color: Theme.inkMuted
                                    width: 14
                                    height: 14
                                }
                                Label {
                                    anchors.verticalCenter: parent.verticalCenter
                                    text: "低风险自动审批"
                                    color: Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                }
                            }
                        }
                    }
                }
            }

            // 2. Attention First: 0-Token Decision Dock
            Item {
                id: botDecisionDockCard
                objectName: "botDecisionDockCard"
                visible: root.primaryNeedsYouItem !== null
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                implicitHeight: dockCol.implicitHeight + 36
                readonly property var pendingActionObj: root.primaryNeedsYouItem ? root.primaryNeedsYouItem.pendingAction : null
                readonly property string pendingCommand: pendingActionObj
                    ? String(pendingActionObj.commandPreview || pendingActionObj.command || "").trim()
                    : ""

                WorkbenchOrigin {
                    objectName: "botDecisionOrigin"
                    origin: root.primaryNeedsYouItem
                }

                ColumnLayout {
                    id: dockCol
                    readonly property int orbisSurfaceLevel: 0
                    anchors.fill: parent
                    anchors.margins: 18
                    spacing: 12

                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 8

                        SymbolIcon {
                            name: "warning"
                            color: Theme.warning
                            Layout.preferredWidth: 16
                            Layout.preferredHeight: 16
                        }

                        Label {
                            text: root.localClaudeWait ? "等待电脑端处理" : "需要你确认"
                            color: Theme.warning
                            font.pixelSize: Theme.label
                            font.weight: Font.DemiBold
                        }

                        Rectangle {
                            visible: root.needsYouCount > 1
                            implicitHeight: 22
                            implicitWidth: Theme.capsuleWidth(22, morePendingLbl.implicitWidth, false, false, 0, 0)
                            radius: 11
                            color: Qt.alpha(Theme.warning, Theme.dark ? 0.22 : 0.14)
                            Label {
                                id: morePendingLbl
                                anchors.centerIn: parent
                                text: "+" + (root.needsYouCount - 1)
                                color: Theme.warning
                                font.pixelSize: Theme.caption
                                font.weight: Font.DemiBold
                                font.features: ({ "tnum": 1 })
                            }
                        }

                        Item { Layout.fillWidth: true }

                        RowLayout {
                            visible: root.primaryNeedsYouItem !== null
                            spacing: 6
                            AgentMark {
                                kind: root.primaryNeedsYouItem ? (root.primaryNeedsYouItem.agentKind || "codex") : "codex"
                                Layout.preferredWidth: 16
                                Layout.preferredHeight: 16
                            }
                            Label {
                                text: root.primaryNeedsYouItem ? root.agentDisplayName(root.primaryNeedsYouItem.agentKind) : ""
                                color: root.primaryNeedsYouItem ? Theme.agent(root.primaryNeedsYouItem.agentKind) : Theme.inkMuted
                                font.pixelSize: Theme.caption
                                font.weight: Font.DemiBold
                            }
                            Label {
                                objectName: "botDecisionOrchestratorBadge"
                                visible: Boolean(root.primaryNeedsYouItem && root.primaryNeedsYouItem.orchestrator === "gemini_mcp")
                                text: "Gemini MCP"
                                color: Theme.accent
                                font.pixelSize: Theme.caption
                                font.weight: Font.DemiBold
                            }
                        }
                    }

                    ColumnLayout {
                        Layout.fillWidth: true
                        Layout.minimumWidth: 0
                        spacing: 4

                        Label {
                            text: root.primaryNeedsYouItem ? (root.primaryNeedsYouItem.title || "") : ""
                            color: Theme.ink
                            font.pixelSize: Theme.body
                            font.weight: Font.DemiBold
                            wrapMode: Text.WordWrap
                            maximumLineCount: 2
                            elide: Text.ElideRight
                            Layout.fillWidth: true
                        }

                        Label {
                            text: root.primaryNeedsYouItem
                                ? String((root.primaryNeedsYouItem.pendingAction && root.primaryNeedsYouItem.pendingAction.prompt) || root.primaryNeedsYouItem.pendingPrompt || "等待确认")
                                : ""
                            color: Theme.inkMuted
                            font.pixelSize: Theme.label
                            textFormat: Text.PlainText
                            wrapMode: Text.Wrap
                            Layout.fillWidth: true
                        }
                    }

                    // Optional command preview in recessed ceramic trough
                    Item {
                        visible: botDecisionDockCard.pendingCommand.length > 0
                        Layout.fillWidth: true
                        implicitHeight: dockCmdLbl.implicitHeight + 16
                        Surface {
                            anchors.fill: parent
                            anchors.margins: -6
                            margin: 6
                            cornerRadius: Theme.radiusSm
                            inset: true
                            shadowScale: 0.35
                        }
                        Label {
                            id: dockCmdLbl
                            anchors.fill: parent
                            anchors.margins: 8
                            text: botDecisionDockCard.pendingCommand
                            textFormat: Text.PlainText
                            color: Theme.inkMuted
                            font.family: Theme.monoFont
                            font.pixelSize: Theme.caption
                            wrapMode: Text.WrapAnywhere
                            maximumLineCount: 3
                            elide: Text.ElideRight
                        }
                    }

                    RowLayout {
                        visible: !root.localClaudeWait && !(root.primaryNeedsYouItem?.pendingAction?.kind === "approval"
                                && !root.primaryNeedsYouItem.pendingAction.options?.length)
                        Layout.fillWidth: true
                        spacing: 10
                        Item { Layout.fillWidth: true }

                        ActionButton {
                            objectName: "dockRejectBtn"
                            visible: !root.dockSelection
                            text: root.deliveryPending ? "停止" : "驳回"
                            danger: !root.deliveryPending
                            compact: true
                            pill: true
                            implicitHeight: 38
                            font.pixelSize: Theme.label
                            enabled: !root.busyWrite && root.primaryNeedsYouItem !== null
                            onClicked: {
                                const it = root.primaryNeedsYouItem
                                if (!it) return
                                const reqId = (it.pendingAction && it.pendingAction.requestId) ? it.pendingAction.requestId : ("act-" + it.id)
                                root.controller.respondBotAction(it.id, reqId, "reject", "", "")
                            }
                        }

                        ActionButton {
                            objectName: "dockApproveBtn"
                            visible: !root.deliveryPending
                            text: root.dockSelection ? root.primaryNeedsYouItem.pendingAction.options[0].label : "批准一次"
                            primary: true
                            compact: true
                            pill: true
                            implicitHeight: 38
                            font.pixelSize: Theme.label
                            enabled: !root.busyWrite && root.primaryNeedsYouItem !== null
                            onClicked: {
                                const it = root.primaryNeedsYouItem
                                if (!it) return
                                const reqId = (it.pendingAction && it.pendingAction.requestId) ? it.pendingAction.requestId : ("act-" + it.id)
                                if (root.dockSelection)
                                    root.controller.respondBotAction(it.id, reqId, "select", it.pendingAction.options[0].id, "")
                                else
                                    root.controller.respondBotAction(it.id, reqId, "approve_once", "", "")
                            }
                        }
                    }
                }
            }

            // 2b. Proactive Non-Blocking Async Decision Cards (BOT-DECISION-01)
            Item {
                id: botAsyncDecisionCard
                objectName: "botAsyncDecisionCard"
                visible: root.activeAsyncDecision !== null
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                implicitHeight: asyncDecCol.implicitHeight + 36

                Surface {
                    anchors.fill: parent
                    anchors.margins: -6
                    margin: 6
                    cornerRadius: Theme.radiusMd
                    shadowScale: 0.45
                }

                ColumnLayout {
                    id: asyncDecCol
                    anchors.fill: parent
                    anchors.margins: 18
                    spacing: 12

                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 8

                        Rectangle {
                            width: 8
                            height: 8
                            radius: 4
                            color: Theme.accent
                        }

                        Label {
                            text: root.activeAsyncDecision ? String(root.activeAsyncDecision.title || "") : ""
                            color: Theme.ink
                            font.pixelSize: Theme.body
                            font.weight: Font.DemiBold
                            wrapMode: Text.WordWrap
                            maximumLineCount: 2
                            elide: Text.ElideRight
                            Layout.fillWidth: true
                        }

                        ActionButton {
                            visible: root.asyncDecisions.length > 1
                            text: "<"
                            compact: true
                            pill: true
                            implicitHeight: 28
                            onClicked: {
                                const total = root.asyncDecisions.length
                                root.activeAsyncDecisionIndex = (root.activeAsyncDecisionIndex - 1 + total) % total
                                root.selectedAsyncOptionIds = ({})
                                root.asyncCustomReplyOpen = false
                            }
                        }

                        Label {
                            visible: root.asyncDecisions.length > 1
                            text: (root.activeAsyncDecisionIndex + 1) + "/" + root.asyncDecisions.length
                            color: Theme.accent
                            font.pixelSize: Theme.caption
                            font.weight: Font.DemiBold
                            font.features: ({ "tnum": 1 })
                        }

                        ActionButton {
                            visible: root.asyncDecisions.length > 1
                            text: ">"
                            compact: true
                            pill: true
                            implicitHeight: 28
                            onClicked: {
                                const total = root.asyncDecisions.length
                                root.activeAsyncDecisionIndex = (root.activeAsyncDecisionIndex + 1) % total
                                root.selectedAsyncOptionIds = ({})
                                root.asyncCustomReplyOpen = false
                            }
                        }

                        ActionButton {
                            objectName: "asyncDecisionDismissBtn"
                            text: "暂不处理"
                            compact: true
                            pill: true
                            implicitHeight: 30
                            font.pixelSize: Theme.caption
                            enabled: !root.busyWrite && root.activeAsyncDecision !== null
                            onClicked: {
                                if (!root.activeAsyncDecision) return
                                root.controller.respondBotDecision(String(root.activeAsyncDecision.decisionId || ""), "dismiss", [], "")
                            }
                        }
                    }

                    Label {
                        visible: Boolean(root.activeAsyncDecision && root.activeAsyncDecision.prompt)
                        text: root.activeAsyncDecision ? String(root.activeAsyncDecision.prompt || "") : ""
                        color: Theme.inkMuted
                        font.pixelSize: Theme.label
                        textFormat: Text.PlainText
                        wrapMode: Text.Wrap
                        Layout.fillWidth: true
                    }

                    Label {
                        visible: Boolean(root.activeAsyncDecision && root.activeAsyncDecision.defaultHint)
                        text: root.activeAsyncDecision ? String(root.activeAsyncDecision.defaultHint || "") : ""
                        color: Theme.accent
                        font.pixelSize: Theme.caption
                        textFormat: Text.PlainText
                        elide: Text.ElideRight
                        Layout.fillWidth: true
                    }

                    Flow {
                        visible: !root.asyncCustomReplyOpen && root.activeAsyncDecision !== null
                        Layout.fillWidth: true
                        spacing: 8

                        Repeater {
                            model: root.activeAsyncDecision && Array.isArray(root.activeAsyncDecision.options)
                                ? root.activeAsyncDecision.options
                                : []
                            delegate: ActionButton {
                                required property var modelData
                                readonly property bool isMulti: Boolean(root.activeAsyncDecision && root.activeAsyncDecision.selectionMode === "multi")
                                readonly property bool isPicked: Boolean(root.selectedAsyncOptionIds[String(modelData.id || "")])
                                text: (isMulti ? (isPicked ? "✓ " : "") : "") + String(modelData.label || "")
                                primary: isMulti ? isPicked : (modelData.recommended === true || modelData.tone === "primary")
                                danger: modelData.tone === "danger"
                                compact: true
                                pill: true
                                implicitHeight: 38
                                font.pixelSize: Theme.label
                                enabled: !root.busyWrite && root.activeAsyncDecision !== null
                                onClicked: {
                                    const dec = root.activeAsyncDecision
                                    if (!dec) return
                                    const optId = String(modelData.id || "")
                                    if (isMulti) {
                                        root.toggleAsyncOption(optId)
                                    } else {
                                        root.controller.respondBotDecision(String(dec.decisionId || ""), "select", [optId], "")
                                    }
                                }
                            }
                        }
                    }

                    RowLayout {
                        visible: root.asyncCustomReplyOpen
                        Layout.fillWidth: true
                        spacing: 8

                        TextField {
                            id: asyncDecisionCustomField
                            Layout.fillWidth: true
                            placeholderText: "输入补充说明"
                            onAccepted: asyncDecisionSendBtn.clicked()
                        }

                        ActionButton {
                            id: asyncDecisionSendBtn
                            text: "发送"
                            primary: true
                            compact: true
                            pill: true
                            implicitHeight: 38
                            enabled: !root.busyWrite && asyncDecisionCustomField.text.trim().length > 0 && root.activeAsyncDecision !== null
                            onClicked: {
                                const dec = root.activeAsyncDecision
                                const txt = asyncDecisionCustomField.text.trim()
                                if (!dec || !txt) return
                                root.controller.respondBotDecision(String(dec.decisionId || ""), "custom", [], txt)
                                asyncDecisionCustomField.text = ""
                                root.asyncCustomReplyOpen = false
                            }
                        }
                    }

                    RowLayout {
                        visible: root.activeAsyncDecision !== null && (root.activeAsyncDecision.selectionMode === "multi" || root.activeAsyncDecision.allowCustomInput !== false)
                        Layout.fillWidth: true
                        spacing: 8

                        ActionButton {
                            visible: root.activeAsyncDecision !== null && root.activeAsyncDecision.allowCustomInput !== false
                            text: root.asyncCustomReplyOpen ? "返回选项" : "补充说明"
                            compact: true
                            pill: true
                            implicitHeight: 32
                            font.pixelSize: Theme.caption
                            onClicked: {
                                root.asyncCustomReplyOpen = !root.asyncCustomReplyOpen
                                if (!root.asyncCustomReplyOpen) asyncDecisionCustomField.text = ""
                            }
                        }

                        Item { Layout.fillWidth: true }

                        ActionButton {
                            visible: !root.asyncCustomReplyOpen && root.activeAsyncDecision !== null && root.activeAsyncDecision.selectionMode === "multi"
                            text: "确认选择"
                            primary: true
                            compact: true
                            pill: true
                            implicitHeight: 36
                            enabled: !root.busyWrite && root.selectedAsyncIdsList(root.activeAsyncDecision).length > 0
                            onClicked: {
                                const dec = root.activeAsyncDecision
                                const ids = root.selectedAsyncIdsList(dec)
                                if (!dec || ids.length === 0) return
                                root.controller.respondBotDecision(String(dec.decisionId || ""), "select", ids, "")
                                root.selectedAsyncOptionIds = ({})
                            }
                        }
                    }
                }
            }

            // 2.5. Work Channels & Email Connectors (ADR-0117) — directly on Bot home
            BotConnectorsSection {
                objectName: "botHomeConnectorsSection"
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                controller: root.controller
                snapshot: root.snapshot
                busyWrite: root.busyWrite
                loadedRevision: root.loadedRevision
            }

            // 3. Focused Live Workbench (Adaptive Single or Dual Desktop Lane)
            Pane {
                id: botDispatchCard
                background: null
                objectName: "botDispatchCard"
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                padding: 0

                ColumnLayout {
                    id: dispatchCol
                    anchors.left: parent.left
                    anchors.right: parent.right
                    spacing: 16

                    // Workbench Toolbar: Title + Summary + Recessed Segmented Filter
                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 12

                        ColumnLayout {
                            Layout.fillWidth: true
                            Layout.minimumWidth: 0
                            spacing: 2

                            Label {
                                text: "工作台"
                                color: Theme.ink
                                font.pixelSize: Theme.title
                                font.weight: Font.DemiBold
                            }

                            Label {
                                objectName: "botWorkbenchSummary"
                                text: root.workbenchSummary
                                visible: text.length > 0
                                color: Theme.inkMuted
                                font.pixelSize: Theme.caption
                                font.features: ({ "tnum": 1 })
                                Layout.fillWidth: true
                                wrapMode: Text.WordWrap
                            }
                        }

                        // True Orbis recessed segmented filter trough
                        Item {
                            Layout.preferredHeight: 38
                            Layout.preferredWidth: filterBarRow.implicitWidth + 12
                            Surface {
                                anchors.fill: parent
                                anchors.margins: -6
                                margin: 6
                                cornerRadius: 19
                                inset: true
                                shadowScale: 0.4
                            }
                            RowLayout {
                                id: filterBarRow
                                anchors.centerIn: parent
                                spacing: 4
                                Repeater {
                                    model: [
                                        { id: "all", label: "全部", count: root.totalTaskCount },
                                        { id: "active", label: "进行中", count: root.activeTaskCount },
                                        { id: "done", label: "已结束", count: root.completedCount }
                                    ]
                                    delegate: AbstractButton {
                                        required property var modelData
                                        readonly property bool selected: root.taskFilter === modelData.id
                                        objectName: "botTaskFilter_" + modelData.id
                                        implicitHeight: 30
                                        implicitWidth: Theme.capsuleWidth(30, filterSegRow.implicitWidth, false, false, 0, 0)
                                        padding: 0
                                        hoverEnabled: true
                                        Accessible.role: Accessible.RadioButton
                                        Accessible.name: modelData.label + (modelData.count > 0 ? " " + modelData.count : "")
                                        Accessible.checked: selected
                                        HoverHandler { cursorShape: Qt.PointingHandCursor }
                                        onClicked: root.taskFilter = modelData.id
                                        background: Rectangle {
                                            radius: 15
                                            color: selected ? Theme.surfaceTop : (parent.hovered ? Qt.alpha(Theme.surfaceTop, 0.55) : "transparent")
                                            Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durSelection } }
                                        }
                                        contentItem: Item {
                                            Row {
                                                id: filterSegRow
                                                anchors.centerIn: parent
                                                spacing: 5
                                                Label {
                                                    anchors.verticalCenter: parent.verticalCenter
                                                    text: modelData.label
                                                    color: selected ? Theme.accent : Theme.inkMuted
                                                    font.pixelSize: Theme.caption
                                                    font.weight: selected ? Font.DemiBold : Font.Medium
                                                }
                                                Label {
                                                    visible: modelData.count > 0
                                                    anchors.verticalCenter: parent.verticalCenter
                                                    text: String(modelData.count)
                                                    color: selected ? Theme.accent : Theme.inkFaint
                                                    font.pixelSize: Theme.caption
                                                    font.weight: Font.DemiBold
                                                    font.features: ({ "tnum": 1 })
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Adaptive Two-Lane Grid on Wide Desktop; Single Column on Narrow/Medium
                    GridLayout {
                        id: workbenchLaneGrid
                        Layout.fillWidth: true
                        columns: root.splitWorkbenchLanes ? 2 : 1
                        columnSpacing: 20
                        rowSpacing: 20

                        // PRIMARY LANE: Collaborations + Active & Completed Tasks + Empty State
                        ColumnLayout {
                            Layout.fillWidth: true
                            Layout.preferredWidth: root.splitWorkbenchLanes ? 62 : 1
                            Layout.minimumWidth: 0
                            Layout.alignment: Qt.AlignTop
                            spacing: 14

                            // Collaboration Groups
                            Repeater {
                                model: root.filteredCollabGroups
                                delegate: Card {
                                    id: groupCard
                                    required property var modelData
                                    readonly property var group: modelData.group
                                    readonly property bool showingMembers: root.expandedGroupIds.includes(group.groupId)
                                    readonly property int doneNodes: (group.nodes || []).filter(n => n.status === "completed").length
                                    readonly property int totalNodes: (group.nodes || []).length
                                    objectName: "botCollabGroup_" + (groupCard.group.groupId || "")
                                    Layout.fillWidth: true
                                    padding: 18

                                    ColumnLayout {
                                        id: collabCol
                                        anchors.left: parent.left
                                        anchors.right: parent.right
                                        spacing: 12

                                        // Group Title + Mode + Primary Action
                                        RowLayout {
                                            Layout.fillWidth: true
                                            spacing: 10

                                            Rectangle {
                                                implicitHeight: 24
                                                implicitWidth: Theme.capsuleWidth(24, modeLbl.implicitWidth, false, false, 0, 0)
                                                radius: 12
                                                color: Theme.surfaceTop
                                                Label {
                                                    id: modeLbl
                                                    anchors.centerIn: parent
                                                    text: groupCard.group.mode === "dag" ? "并行分治" : (groupCard.group.mode === "review_loop" ? "写 + 审" : (groupCard.group.mode === "race" ? "双模型比稿" : "自由编排"))
                                                    color: Theme.accent
                                                    font.pixelSize: Theme.caption
                                                    font.weight: Font.DemiBold
                                                }
                                            }

                                            Label {
                                                objectName: "botGroupOrchestrator_" + (groupCard.group.groupId || "")
                                                visible: (groupCard.modelData.members || []).some(m => m && m.orchestrator === "gemini_mcp")
                                                text: "Gemini MCP"
                                                color: Theme.accent
                                                font.pixelSize: Theme.caption
                                                font.weight: Font.DemiBold
                                            }

                                            Label {
                                                text: groupCard.group.title || ""
                                                color: Theme.ink
                                                font.pixelSize: Theme.body
                                                font.weight: Font.DemiBold
                                                wrapMode: Text.WordWrap
                                                maximumLineCount: 2
                                                elide: Text.ElideRight
                                                Layout.fillWidth: true
                                                Layout.minimumWidth: 0
                                            }

                                            Label {
                                                visible: groupCard.totalNodes > 0
                                                text: groupCard.doneNodes + "/" + groupCard.totalNodes
                                                color: Theme.inkMuted
                                                font.pixelSize: Theme.caption
                                                font.weight: Font.DemiBold
                                                font.features: ({ "tnum": 1 })
                                            }

                                            ActionButton {
                                                objectName: "startCollabGroup_" + groupCard.group.groupId
                                                visible: groupCard.group.status === "draft"
                                                enabled: !root.busyWrite
                                                text: "开始执行"
                                                compact: true
                                                pill: true
                                                primary: true
                                                implicitHeight: 34
                                                font.pixelSize: Theme.caption
                                                onClicked: root.controller.controlBot("start_collab_group", "", "", false, groupCard.group.groupId, "")
                                            }

                                            ActionButton {
                                                objectName: "openCollabCanvasBtn_" + (groupCard.group.groupId || "")
                                                text: groupCard.group.status === "draft" ? "调整阵型" : "拓扑画布"
                                                compact: true
                                                pill: true
                                                implicitHeight: 34
                                                font.pixelSize: Theme.caption
                                                onClicked: root.activeCollabGroupId = groupCard.group.groupId
                                            }
                                        }

                                        // Progress & Timestamp
                                        RowLayout {
                                            Layout.fillWidth: true
                                            spacing: 12

                                            Label {
                                                objectName: "botGroupProgress_" + groupCard.group.groupId
                                                Layout.fillWidth: true
                                                Layout.minimumWidth: 0
                                                text: Workbench.progress(groupCard.modelData, root.agentDisplayName)
                                                color: groupCard.modelData.status === "needs_you" ? Theme.warning : Theme.inkMuted
                                                font.pixelSize: Theme.label
                                                wrapMode: Text.WordWrap
                                            }

                                            Label {
                                                objectName: "botGroupTime_" + groupCard.group.groupId
                                                text: Workbench.creationTime(groupCard.group.createdAt, false)
                                                visible: text.length > 0
                                                color: Theme.inkMuted
                                                font.pixelSize: Theme.caption
                                                font.features: ({ "tnum": 1 })
                                            }
                                        }

                                        // Interactive Recessed Mini Topology Strip (visual graph preview)
                                        AbstractButton {
                                            id: miniStripBtn
                                            visible: (groupCard.group.nodes || []).length > 0
                                            Layout.fillWidth: true
                                            implicitHeight: 54
                                            padding: 0
                                            hoverEnabled: true
                                            Accessible.role: Accessible.Button
                                            Accessible.name: "打开协作拓扑画布 " + (groupCard.group.title || "")
                                            HoverHandler { cursorShape: Qt.PointingHandCursor }
                                            onClicked: root.activeCollabGroupId = groupCard.group.groupId

                                            background: Surface {
                                                anchors.fill: parent
                                                anchors.margins: -6
                                                margin: 6
                                                cornerRadius: Theme.radiusSm
                                                inset: true
                                                shadowScale: 0.35
                                                focused: miniStripBtn.activeFocus
                                            }

                                            contentItem: RowLayout {
                                                anchors.fill: parent
                                                anchors.leftMargin: 12
                                                anchors.rightMargin: 12
                                                spacing: 12

                                                Canvas {
                                                    id: miniGraphCanvas
                                                    Layout.fillWidth: true
                                                    Layout.fillHeight: true
                                                    readonly property var gNodes: groupCard.group.nodes || []
                                                    readonly property var gEdges: groupCard.group.edges || []
                                                    readonly property string gMode: groupCard.group.mode || ""
                                                    readonly property string gStatus: groupCard.group.status || ""
                                                    onWidthChanged: requestPaint()
                                                    onHeightChanged: requestPaint()
                                                    onGNodesChanged: requestPaint()
                                                    onGEdgesChanged: requestPaint()
                                                    Connections {
                                                        target: Theme
                                                        function onThemeIdChanged() { miniGraphCanvas.requestPaint() }
                                                    }
                                                    onPaint: {
                                                        const ctx = getContext("2d")
                                                        ctx.clearRect(0, 0, width, height)
                                                        if (!gNodes.length || width < 48) return
                                                        // Resolve effective edges (explicit or synthesized from dependsOn / reworkTarget)
                                                        const byId = {}
                                                        for (let i = 0; i < gNodes.length; ++i) {
                                                            if (gNodes[i] && gNodes[i].nodeId) byId[gNodes[i].nodeId] = gNodes[i]
                                                        }
                                                        let effEdges = gEdges.length > 0 ? gEdges : []
                                                        if (effEdges.length === 0) {
                                                            effEdges = []
                                                            for (let i = 0; i < gNodes.length; ++i) {
                                                                const n = gNodes[i]
                                                                if (!n || !n.nodeId) continue
                                                                const deps = n.dependsOn || []
                                                                for (let di = 0; di < deps.length; ++di) {
                                                                    const depId = String(deps[di] || "")
                                                                    if (!depId || !byId[depId]) continue
                                                                    const src = byId[depId]
                                                                    effEdges.push({
                                                                        fromNodeId: depId,
                                                                        toNodeId: n.nodeId,
                                                                        kind: gMode === "race" ? "race_compete" : "data",
                                                                        active: src.status === "completed" || n.status === "running" || n.status === "completed"
                                                                    })
                                                                }
                                                                const rw = n.reworkTarget
                                                                const rwTarget = typeof rw === "string" ? rw : (rw && (rw.nodeId || rw.targetNodeId) ? String(rw.nodeId || rw.targetNodeId) : "")
                                                                if (rwTarget && byId[rwTarget]) {
                                                                    effEdges.push({
                                                                        fromNodeId: n.nodeId,
                                                                        toNodeId: rwTarget,
                                                                        kind: "review_feedback",
                                                                        active: n.status === "running" || n.status === "needs_you"
                                                                    })
                                                                }
                                                            }
                                                        }
                                                        // Resolve topological layers when node.layer is omitted
                                                        const hasExplicit = gNodes.some(n => n && Number(n.layer || 0) > 0)
                                                        const layerOf = {}
                                                        if (hasExplicit) {
                                                            for (let i = 0; i < gNodes.length; ++i) layerOf[gNodes[i].nodeId] = Math.max(0, Number(gNodes[i].layer || 0))
                                                        } else {
                                                            const incoming = {}
                                                            for (let i = 0; i < gNodes.length; ++i) { layerOf[gNodes[i].nodeId] = 0; incoming[gNodes[i].nodeId] = [] }
                                                            for (let ei = 0; ei < effEdges.length; ++ei) {
                                                                const e = effEdges[ei]
                                                                if (!e || e.kind === "review_feedback") continue
                                                                if (incoming[e.toNodeId] !== undefined && layerOf[e.fromNodeId] !== undefined && e.fromNodeId !== e.toNodeId) {
                                                                    incoming[e.toNodeId].push(e.fromNodeId)
                                                                }
                                                            }
                                                            for (let it = 0; it < gNodes.length; ++it) {
                                                                let changed = false
                                                                for (let i = 0; i < gNodes.length; ++i) {
                                                                    const id = gNodes[i].nodeId
                                                                    const deps = incoming[id] || []
                                                                    let best = layerOf[id]
                                                                    for (let di = 0; di < deps.length; ++di) {
                                                                        const c = layerOf[deps[di]] + 1
                                                                        if (c > best && c < gNodes.length) best = c
                                                                    }
                                                                    if (best !== layerOf[id]) { layerOf[id] = best; changed = true }
                                                                }
                                                                if (!changed) break
                                                            }
                                                        }
                                                        const byLayer = {}
                                                        const layers = []
                                                        let maxPerLayer = 1
                                                        for (let i = 0; i < gNodes.length; ++i) {
                                                            const l = layerOf[gNodes[i].nodeId] || 0
                                                            if (!byLayer[l]) { byLayer[l] = []; layers.push(l) }
                                                            byLayer[l].push(gNodes[i])
                                                            if (byLayer[l].length > maxPerLayer) maxPerLayer = byLayer[l].length
                                                        }
                                                        layers.sort((a, b) => a - b)
                                                        const showPillLabels = maxPerLayer === 1 && layers.length >= 2 && layers.length <= 4 && width >= layers.length * 108
                                                        const pillW = showPillLabels ? Math.min(132, Math.floor((width - 24 - (layers.length - 1) * 28) / layers.length)) : 0
                                                        const pillH = 26
                                                        const pos = {}
                                                        const padX = showPillLabels ? Math.round(pillW / 2 + 8) : 22
                                                        const stepX = layers.length > 1 ? (width - padX * 2) / (layers.length - 1) : 0
                                                        const hasFeedback = effEdges.some(e => e && e.kind === "review_feedback")
                                                        const usableH = hasFeedback ? height - 10 : height
                                                        for (let li = 0; li < layers.length; ++li) {
                                                            const list = byLayer[layers[li]]
                                                            const x = layers.length === 1 ? width / 2 : padX + li * stepX
                                                            const stepY = usableH / (list.length + 1)
                                                            for (let ni = 0; ni < list.length; ++ni) {
                                                                pos[list[ni].nodeId] = { x: x, y: stepY * (ni + 1) }
                                                            }
                                                        }
                                                        // Draw edges
                                                        for (let ei = 0; ei < effEdges.length; ++ei) {
                                                            const e = effEdges[ei]
                                                            const a = pos[e.fromNodeId]
                                                            const b = pos[e.toNodeId]
                                                            if (!a || !b) continue
                                                            ctx.save()
                                                            ctx.beginPath()
                                                            if (e.kind === "review_feedback") {
                                                                ctx.strokeStyle = e.active ? String(Theme.warning) : String(Theme.hairline)
                                                                ctx.lineWidth = 1.5
                                                                ctx.setLineDash([4, 3])
                                                                const sy = a.y + (showPillLabels ? pillH / 2 : 5)
                                                                const ey = b.y + (showPillLabels ? pillH / 2 : 5)
                                                                ctx.moveTo(a.x, sy)
                                                                ctx.quadraticCurveTo((a.x + b.x) / 2, height - 3, b.x, ey)
                                                                ctx.stroke()
                                                            } else {
                                                                const col = e.active ? String(Theme.accent) : String(Theme.hairline)
                                                                ctx.strokeStyle = col
                                                                ctx.fillStyle = col
                                                                ctx.lineWidth = e.active ? 1.8 : 1.3
                                                                const sx = a.x + (showPillLabels ? pillW / 2 : 6)
                                                                const ex = b.x - (showPillLabels ? pillW / 2 : 6)
                                                                const mx = (sx + ex) / 2
                                                                ctx.moveTo(sx, a.y)
                                                                ctx.bezierCurveTo(mx, a.y, mx, b.y, ex - 3, b.y)
                                                                ctx.stroke()
                                                                ctx.beginPath()
                                                                ctx.moveTo(ex, b.y)
                                                                ctx.lineTo(ex - 5, b.y - 3.2)
                                                                ctx.lineTo(ex - 5, b.y + 3.2)
                                                                ctx.closePath()
                                                                ctx.fill()
                                                            }
                                                            ctx.restore()
                                                        }
                                                        // Draw nodes (crisp micro-pills when spacious, clean semantic dots when dense)
                                                        for (let ni = 0; ni < gNodes.length; ++ni) {
                                                            const n = gNodes[ni]
                                                            const pt = pos[n.nodeId]
                                                            if (!pt) continue
                                                            const col = gStatus === "draft" ? String(Theme.accent)
                                                                : (n.status === "completed" ? String(Theme.success)
                                                                : (n.status === "running" ? String(Theme.accent)
                                                                : (n.status === "needs_you" ? String(Theme.warning)
                                                                : ((n.status === "failed" || n.status === "rejected" || n.status === "cancelled") ? String(Theme.danger)
                                                                : String(Theme.inkFaint)))))
                                                            ctx.save()
                                                            if (showPillLabels) {
                                                                const rx = pt.x - pillW / 2
                                                                const ry = pt.y - pillH / 2
                                                                const r = pillH / 2
                                                                ctx.beginPath()
                                                                ctx.moveTo(rx + r, ry)
                                                                ctx.lineTo(rx + pillW - r, ry)
                                                                ctx.arcTo(rx + pillW, ry, rx + pillW, ry + r, r)
                                                                ctx.arcTo(rx + pillW, ry + pillH, rx + pillW - r, ry + pillH, r)
                                                                ctx.lineTo(rx + r, ry + pillH)
                                                                ctx.arcTo(rx, ry + pillH, rx, ry + r, r)
                                                                ctx.arcTo(rx, ry, rx + r, ry, r)
                                                                ctx.closePath()
                                                                ctx.fillStyle = String(Theme.surfaceTop)
                                                                ctx.fill()
                                                                const dotX = rx + 12
                                                                ctx.beginPath()
                                                                ctx.arc(dotX, pt.y, 3.6, 0, Math.PI * 2)
                                                                if (n.status === "queued" || n.status === "skipped") {
                                                                    ctx.strokeStyle = String(Theme.inkFaint)
                                                                    ctx.lineWidth = 1.4
                                                                    ctx.stroke()
                                                                } else {
                                                                    ctx.fillStyle = col
                                                                    ctx.fill()
                                                                }
                                                                ctx.font = "500 12px sans-serif"
                                                                ctx.fillStyle = String(n.status === "skipped" ? Theme.inkFaint : Theme.ink)
                                                                ctx.textBaseline = "middle"
                                                                let label = String(n.title || n.nodeId || "")
                                                                const maxTextW = pillW - 28
                                                                while (label.length > 1 && ctx.measureText(label).width > maxTextW) {
                                                                    label = label.slice(0, -1)
                                                                }
                                                                if (label !== String(n.title || n.nodeId || "") && label.length > 1) {
                                                                    label = label.slice(0, -1) + "…"
                                                                }
                                                                ctx.fillText(label, dotX + 8, pt.y + 0.5)
                                                            } else {
                                                                if (n.status === "running" || n.status === "needs_you") {
                                                                    ctx.beginPath()
                                                                    ctx.arc(pt.x, pt.y, 8, 0, Math.PI * 2)
                                                                    ctx.fillStyle = Qt.alpha(col, 0.2)
                                                                    ctx.fill()
                                                                }
                                                                ctx.beginPath()
                                                                ctx.arc(pt.x, pt.y, 4.5, 0, Math.PI * 2)
                                                                if (n.status === "queued" || n.status === "skipped") {
                                                                    ctx.strokeStyle = String(Theme.inkFaint)
                                                                    ctx.lineWidth = 1.5
                                                                    ctx.stroke()
                                                                } else {
                                                                    ctx.fillStyle = col
                                                                    ctx.fill()
                                                                }
                                                            }
                                                            ctx.restore()
                                                        }
                                                    }
                                                }

                                                RowLayout {
                                                    spacing: 4
                                                    Label {
                                                        text: groupCard.group.status === "draft" ? "调整阵型" : "查看画布"
                                                        color: miniStripBtn.hovered ? Theme.accent : Theme.inkMuted
                                                        font.pixelSize: Theme.caption
                                                        font.weight: Font.DemiBold
                                                    }
                                                    SymbolIcon {
                                                        name: "chevron_right"
                                                        color: miniStripBtn.hovered ? Theme.accent : Theme.inkFaint
                                                        Layout.preferredWidth: 14
                                                        Layout.preferredHeight: 14
                                                    }
                                                }
                                            }
                                        }

                                        // Member Task Disclosure Bar
                                        RowLayout {
                                            visible: groupCard.modelData.members.length > 0
                                            Layout.fillWidth: true
                                            spacing: 8

                                            ActionButton {
                                                objectName: "botMembers_" + groupCard.group.groupId
                                                text: (groupCard.showingMembers ? "收起" : "展开") + "节点任务（" + groupCard.modelData.members.length + "）"
                                                compact: true
                                                pill: true
                                                implicitHeight: 32
                                                font.pixelSize: Theme.caption
                                                onClicked: {
                                                    const gid = groupCard.group.groupId
                                                    root.expandedGroupIds = groupCard.showingMembers
                                                        ? root.expandedGroupIds.filter(id => id !== gid)
                                                        : root.expandedGroupIds.concat([gid])
                                                }
                                            }
                                            Item { Layout.fillWidth: true }
                                        }

                                        // Expanded Member Cards (full-surface clickable for original session & Diff)
                                        ColumnLayout {
                                            visible: groupCard.showingMembers && groupCard.modelData.members.length > 0
                                            Layout.fillWidth: true
                                            spacing: 10
                                            Repeater {
                                                model: groupCard.showingMembers ? groupCard.modelData.members : []
                                                delegate: workbenchItemRow
                                            }
                                        }
                                    }
                                }
                            }

                            // Friendly Empty State
                            Card {
                                objectName: "botWorkbenchEmpty"
                                visible: !root.filteredCollabGroups.length && !root.filteredDispatchItems.length && !root.filteredExternalSessions.length
                                Layout.fillWidth: true
                                padding: 32

                                ColumnLayout {
                                    anchors.left: parent.left
                                    anchors.right: parent.right
                                    spacing: 10

                                    OrbisBotAvatar {
                                        Layout.alignment: Qt.AlignHCenter
                                        Layout.preferredWidth: 56
                                        Layout.preferredHeight: 56
                                        avatarId: root.liveAvatarId
                                        animated: true
                                        opacity: 0.9
                                    }

                                    Label {
                                        Layout.fillWidth: true
                                        horizontalAlignment: Text.AlignHCenter
                                        wrapMode: Text.WordWrap
                                        text: root.workbenchEmpty
                                            ? (root.liveName + " 准备就绪")
                                            : "当前筛选下暂无事项"
                                        color: Theme.ink
                                        font.pixelSize: Theme.body
                                        font.weight: Font.DemiBold
                                    }

                                    Label {
                                        Layout.fillWidth: true
                                        horizontalAlignment: Text.AlignHCenter
                                        wrapMode: Text.WordWrap
                                        text: root.workbenchEmpty
                                            ? "派发跨仓库任务或跟踪电脑会话后，进展与审批将在此汇总"
                                            : "切换筛选查看其他状态的任务"
                                        color: Theme.inkMuted
                                        font.pixelSize: Theme.label
                                    }

                                    ActionButton {
                                        visible: !root.workbenchEmpty && root.taskFilter !== "all"
                                        Layout.alignment: Qt.AlignHCenter
                                        Layout.topMargin: 4
                                        text: "查看全部"
                                        compact: true
                                        pill: true
                                        implicitHeight: 36
                                        font.pixelSize: Theme.caption
                                        onClicked: root.taskFilter = "all"
                                    }
                                }
                            }

                            // Standalone Dispatched & Watched Task Cards
                            Repeater {
                                model: root.filteredDispatchItems
                                delegate: workbenchItemRow
                            }
                        }

                        // SECONDARY LANE: Unwatched External Computer Sessions + Recent Settled Archive
                        ColumnLayout {
                            visible: root.hasSecondaryLaneContent
                            Layout.fillWidth: true
                            Layout.preferredWidth: root.splitWorkbenchLanes ? 38 : 1
                            Layout.minimumWidth: 0
                            Layout.alignment: Qt.AlignTop
                            spacing: 18

                            // External unwatched sessions
                            ColumnLayout {
                                visible: root.filteredExternalSessions.length > 0
                                Layout.fillWidth: true
                                Layout.minimumWidth: 0
                                spacing: 10

                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 8
                                    Label {
                                        text: "电脑其他运行会话"
                                        color: Theme.inkMuted
                                        font.pixelSize: Theme.label
                                        font.weight: Font.DemiBold
                                    }
                                    Label {
                                        text: String(root.filteredExternalSessions.length)
                                        color: Theme.inkFaint
                                        font.pixelSize: Theme.caption
                                        font.features: ({ "tnum": 1 })
                                    }
                                    Item { Layout.fillWidth: true }
                                }

                                Repeater {
                                    model: root.filteredExternalSessions
                                    delegate: Card {
                                        required property var modelData
                                        objectName: "extSession_" + (modelData.runtimeId || "")
                                        Layout.fillWidth: true
                                        padding: 14

                                        RowLayout {
                                            anchors.left: parent.left
                                            anchors.right: parent.right
                                            spacing: 10

                                            AgentMark {
                                                kind: modelData.agentKind || "codex"
                                                Layout.preferredWidth: 20
                                                Layout.preferredHeight: 20
                                            }

                                            ColumnLayout {
                                                Layout.fillWidth: true
                                                Layout.minimumWidth: 0
                                                spacing: 2

                                                Label {
                                                    text: modelData.title || ""
                                                    color: Theme.ink
                                                    font.pixelSize: Theme.label
                                                    font.weight: Font.DemiBold
                                                    elide: Text.ElideRight
                                                    Layout.fillWidth: true
                                                }

                                                Label {
                                                    text: root.agentDisplayName(modelData.agentKind) + "  " + root.shortPath(modelData.cwd || "")
                                                    color: Theme.inkMuted
                                                    font.family: Theme.monoFont
                                                    font.pixelSize: Theme.caption
                                                    elide: Text.ElideMiddle
                                                    Layout.fillWidth: true
                                                }
                                            }

                                            ActionButton {
                                                objectName: "watchSessionBtn_" + (modelData.runtimeId || "")
                                                text: "加入跟踪"
                                                primary: true
                                                compact: true
                                                pill: true
                                                implicitHeight: 34
                                                font.pixelSize: Theme.caption
                                                enabled: !root.busyWrite && Boolean(modelData.runtimeId)
                                                onClicked: root.controller.watchBotSession(modelData.runtimeId, true)
                                            }
                                        }
                                    }
                                }
                            }

                            // Recent settled archive
                            ColumnLayout {
                                visible: root.settledRecords.length > 0
                                Layout.fillWidth: true
                                Layout.minimumWidth: 0
                                spacing: 10

                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 8
                                    Label {
                                        text: "近期结项记录"
                                        color: Theme.inkMuted
                                        font.pixelSize: Theme.label
                                        font.weight: Font.DemiBold
                                    }
                                    Label {
                                        text: String(root.settledRecords.length)
                                        color: Theme.inkFaint
                                        font.pixelSize: Theme.caption
                                        font.features: ({ "tnum": 1 })
                                    }
                                    Item { Layout.fillWidth: true }
                                }

                                Repeater {
                                    model: root.settledRecords
                                    delegate: Item {
                                        id: receipt
                                        required property var modelData
                                        readonly property string key: modelData.id || ""
                                        readonly property bool expanded: root.expandedSettlementIds.includes(key)
                                        readonly property string summary: modelData.summary || ""
                                        objectName: "settledRow_" + key
                                        Layout.fillWidth: true
                                        Layout.minimumWidth: 0
                                        implicitHeight: receiptContent.implicitHeight + 24

                                        Rectangle {
                                            anchors.fill: parent
                                            radius: Theme.radiusMd
                                            color: Theme.surfaceLift
                                        }

                                        ColumnLayout {
                                            id: receiptContent
                                            readonly property int orbisSurfaceLevel: 1
                                            anchors.fill: parent
                                            anchors.margins: 12
                                            spacing: 6

                                            RowLayout {
                                                Layout.fillWidth: true
                                                spacing: 8
                                                ColumnLayout {
                                                    Layout.fillWidth: true
                                                    Layout.minimumWidth: 0
                                                    spacing: 3
                                                    Label {
                                                        objectName: "settledTitle_" + receipt.key
                                                        Layout.fillWidth: true
                                                        Layout.minimumWidth: 0
                                                        text: receipt.modelData.title || receipt.key
                                                        textFormat: Text.PlainText
                                                        color: Theme.ink
                                                        font.pixelSize: Theme.body
                                                        font.weight: Font.DemiBold
                                                        wrapMode: Text.Wrap
                                                        maximumLineCount: receipt.expanded ? 2147483647 : 1
                                                        elide: receipt.expanded ? Text.ElideNone : Text.ElideRight
                                                    }
                                                    Label {
                                                        objectName: "settledMeta_" + receipt.key
                                                        Layout.fillWidth: true
                                                        Layout.minimumWidth: 0
                                                        text: {
                                                            const r = receipt.modelData
                                                            const fields = [r.delivery ? "已合并" : r.finding ? "调研结论" : "已结项"]
                                                            if (r.worktreeCleaned === true) fields.push("工作树已清理")
                                                            const date = new Date(Number(r.settledAt))
                                                            if (r.settledAt > 0 && isFinite(date.getTime()))
                                                                fields.push(Qt.formatDateTime(date, "yyyy-MM-dd hh:mm"))
                                                            return fields.join("  ")
                                                        }
                                                        textFormat: Text.PlainText
                                                        color: Theme.inkMuted
                                                        font.pixelSize: Theme.caption
                                                        font.features: ({ "tnum": 1 })
                                                        wrapMode: Text.Wrap
                                                    }
                                                }
                                                ActionButton {
                                                    objectName: "settledToggle_" + receipt.key
                                                    text: receipt.expanded ? "收起" : "展开"
                                                    compact: true
                                                    pill: true
                                                    implicitHeight: 30
                                                    font.pixelSize: Theme.caption
                                                    onClicked: root.expandedSettlementIds = receipt.expanded
                                                        ? root.expandedSettlementIds.filter(id => id !== receipt.key)
                                                        : root.expandedSettlementIds.concat([receipt.key])
                                                }
                                            }
                                            Label {
                                                objectName: "settledSummary_" + receipt.key
                                                Layout.fillWidth: true
                                                Layout.minimumWidth: 0
                                                visible: receipt.summary.trim().length > 0
                                                text: receipt.summary
                                                color: Theme.inkMuted
                                                font.pixelSize: Theme.label
                                                textFormat: Text.PlainText
                                                wrapMode: Text.Wrap
                                                maximumLineCount: receipt.expanded ? 2147483647 : 2
                                                elide: receipt.expanded ? Text.ElideNone : Text.ElideRight
                                            }
                                            Label {
                                                objectName: "settledDetails_" + receipt.key
                                                Layout.fillWidth: true
                                                Layout.minimumWidth: 0
                                                visible: receipt.expanded
                                                text: {
                                                    if (!receipt.expanded) return ""
                                                    const r = receipt.modelData
                                                    const fields = [receipt.key]
                                                    if (r.delivery) {
                                                        const d = r.delivery
                                                        fields.push(d.target + "@" + d.commit, d.base + " → " + d.head, d.checks, d.review)
                                                    } else if (r.finding) {
                                                        fields.push(r.finding.source + " @ " + r.finding.base)
                                                    }
                                                    return fields.filter(Boolean).join("\n")
                                                }
                                                color: Theme.inkMuted
                                                font.family: Theme.monoFont
                                                font.pixelSize: Theme.caption
                                                textFormat: Text.PlainText
                                                wrapMode: Text.Wrap
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Task Card Delegate (BOT-CARD-01: full raised surface opens original session & Diff preview)
                    Component {
                        id: workbenchItemRow
                        Item {
                            id: itemCard
                            required property var modelData
                            readonly property bool isWatched: modelData.origin === "watched"
                            readonly property bool needsYou: modelData.status === "needs_you"
                            readonly property bool isRunningItem: modelData.status === "running"
                            readonly property bool hasPrompt: (!root.primaryNeedsYouItem || root.primaryNeedsYouItem.id !== modelData.id) && Boolean(modelData.pendingPrompt && String(modelData.pendingPrompt).trim().length > 0)
                            readonly property string itemSummary: String((isRunningItem && !isWatched && modelData.activitySummary) || modelData.summary || "")
                            readonly property bool hasSummary: itemSummary.trim().length > 0
                            readonly property bool hasDiff: modelData.diffAdditions != null || modelData.diffDeletions != null
                            objectName: "botItem_" + (modelData.id || "")
                            Layout.fillWidth: true
                            Layout.minimumWidth: 0
                            implicitHeight: itemCol.implicitHeight + 32

                            WorkbenchOrigin {
                                id: itemOrigin
                                objectName: "botItemHit_" + itemCard.modelData.id
                                origin: itemCard.modelData
                            }

                            ColumnLayout {
                                id: itemCol
                                readonly property int orbisSurfaceLevel: itemOrigin.background.orbisSurfaceLevel
                                anchors.fill: parent
                                anchors.margins: 16
                                spacing: 10

                                // Tier 1: AgentMark + Readable 2-Line Title + Pure Semantic StatusLabel
                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 12

                                    AgentMark {
                                        kind: modelData.agentKind || "codex"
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
                                                text: modelData.title || ""
                                                color: Theme.ink
                                                font.pixelSize: Theme.body
                                                font.weight: Font.DemiBold
                                                wrapMode: Text.WordWrap
                                                maximumLineCount: 2
                                                elide: Text.ElideRight
                                                Layout.fillWidth: true
                                                Layout.minimumWidth: 0
                                            }

                                            StatusLabel {
                                                Layout.alignment: Qt.AlignTop
                                                Layout.topMargin: 2
                                                text: root.itemStatusLabel(modelData.status, isWatched)
                                                color: root.itemStatusColor(modelData.status)
                                                dotColor: root.itemStatusColor(modelData.status)
                                                idle: modelData.status === "completed" || modelData.status === "failed"
                                                syncing: modelData.status === "running"
                                                font.pixelSize: Theme.caption
                                                font.weight: Font.DemiBold
                                            }
                                        }

                                        // Quiet Context Line: Agent Name (brand ink) + Watched/Round + Branch/Path + Diff
                                        Flow {
                                            Layout.fillWidth: true
                                            spacing: 8

                                            Label {
                                                text: root.agentDisplayName(modelData.agentKind)
                                                color: Theme.agent(modelData.agentKind)
                                                font.pixelSize: Theme.caption
                                                font.weight: Font.DemiBold
                                            }

                                            Label {
                                                objectName: "botItemOrchestrator_" + (modelData.id || "")
                                                visible: modelData.orchestrator === "gemini_mcp"
                                                text: "Gemini MCP"
                                                color: Theme.accent
                                                font.pixelSize: Theme.caption
                                                font.weight: Font.DemiBold
                                            }

                                            Label {
                                                visible: isWatched
                                                text: "跟踪会话"
                                                color: Theme.inkMuted
                                                font.pixelSize: Theme.caption
                                            }

                                            Label {
                                                visible: modelData.round > 1
                                                text: "第 " + modelData.round + " 轮"
                                                color: Theme.inkMuted
                                                font.pixelSize: Theme.caption
                                                font.features: ({ "tnum": 1 })
                                            }

                                            Label {
                                                text: modelData.branch || root.shortPath(modelData.cwd || "")
                                                color: Theme.inkMuted
                                                font.family: Theme.monoFont
                                                font.pixelSize: Theme.caption
                                                elide: Text.ElideMiddle
                                            }

                                            Label {
                                                visible: hasDiff
                                                text: "+" + (modelData.diffAdditions || 0) + " / -" + (modelData.diffDeletions || 0)
                                                color: Theme.accent
                                                font.family: Theme.monoFont
                                                font.pixelSize: Theme.caption
                                                font.weight: Font.DemiBold
                                                font.features: ({ "tnum": 1 })
                                            }
                                        }
                                    }
                                }

                                // Tier 2: Inline Prompt OR Live Activity / Final Result
                                Rectangle {
                                    visible: hasPrompt
                                    Layout.fillWidth: true
                                    implicitHeight: promptRow.implicitHeight + 16
                                    radius: Theme.radiusSm
                                    color: Qt.alpha(Theme.warning, Theme.dark ? 0.16 : 0.10)
                                    RowLayout {
                                        id: promptRow
                                        anchors.fill: parent
                                        anchors.margins: 10
                                        spacing: 8
                                        SymbolIcon {
                                            name: "warning"
                                            color: Theme.warning
                                            Layout.preferredWidth: 16
                                            Layout.preferredHeight: 16
                                        }
                                        Label {
                                            text: String(modelData.pendingPrompt || "")
                                            color: Theme.ink
                                            font.pixelSize: Theme.label
                                            wrapMode: Text.WordWrap
                                            Layout.fillWidth: true
                                        }
                                    }
                                }

                                Label {
                                    visible: hasSummary && !hasPrompt
                                    text: itemSummary
                                    color: modelData.status === "completed" ? Theme.ink : Theme.inkMuted
                                    font.pixelSize: Theme.label
                                    wrapMode: Text.WordWrap
                                    maximumLineCount: 3
                                    elide: Text.ElideRight
                                    Layout.fillWidth: true
                                    Layout.leftMargin: 34
                                }

                                // Tier 3: Quiet Timestamp + On-Demand Activity Log + Relevant Controls
                                RowLayout {
                                    Layout.fillWidth: true
                                    Layout.leftMargin: 34
                                    spacing: 8

                                    Label {
                                        objectName: "botItemTime_" + modelData.id
                                        text: Workbench.creationTime(modelData.createdAt, isWatched)
                                        visible: text.length > 0
                                        color: Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        font.features: ({ "tnum": 1 })
                                    }

                                    ActionButton {
                                        id: activityToggle
                                        readonly property var lines: modelData && modelData.activityLog || []
                                        property bool expanded: false
                                        visible: lines.length > 0
                                        text: (expanded ? "收起活动" : "任务活动") + " (" + lines.length + ")"
                                        compact: true
                                        pill: true
                                        implicitHeight: 30
                                        font.pixelSize: Theme.caption
                                        onClicked: expanded = !expanded
                                    }

                                    Item { Layout.fillWidth: true }

                                    ActionButton {
                                        visible: Boolean(modelData.cwd)
                                        text: "目录"
                                        symbol: "folder"
                                        compact: true
                                        pill: true
                                        implicitHeight: 30
                                        font.pixelSize: Theme.caption
                                        onClicked: root.controller.openBotPath(modelData.cwd)
                                    }

                                    ActionButton {
                                        objectName: "unwatchBotItem_" + (modelData.id || "")
                                        visible: isWatched && isRunningItem && Boolean(modelData.runtimeId)
                                        text: "取消跟踪"
                                        compact: true
                                        pill: true
                                        implicitHeight: 30
                                        font.pixelSize: Theme.caption
                                        enabled: !root.busyWrite
                                        onClicked: root.controller.watchBotSession(modelData.runtimeId, false)
                                    }

                                    ActionButton {
                                        objectName: "stopBotItem_" + (modelData.id || "")
                                        visible: !isWatched && isRunningItem
                                        text: "停止"
                                        danger: true
                                        compact: true
                                        pill: true
                                        implicitHeight: 30
                                        font.pixelSize: Theme.caption
                                        enabled: !root.busyWrite
                                        onClicked: root.controller.controlBot("stop_worker", modelData.id, "", false)
                                    }
                                }

                                // Collapsible Technical Activity Log in Recessed Ceramic Trough
                                Item {
                                    visible: activityToggle.visible && activityToggle.expanded
                                    Layout.fillWidth: true
                                    Layout.leftMargin: 34
                                    implicitHeight: itemActivityLogLbl.implicitHeight + 16
                                    Surface {
                                        anchors.fill: parent
                                        anchors.margins: -6
                                        margin: 6
                                        cornerRadius: Theme.radiusSm
                                        inset: true
                                        shadowScale: 0.35
                                    }
                                    Label {
                                        id: itemActivityLogLbl
                                        anchors.fill: parent
                                        anchors.margins: 8
                                        text: Array.prototype.join.call(activityToggle.lines, "\n")
                                        textFormat: Text.PlainText
                                        color: Theme.inkMuted
                                        font.family: Theme.monoFont
                                        font.pixelSize: Theme.caption
                                        wrapMode: Text.WordWrap
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // ─── Bot Provider & Model Picker Popup ───────────────────────────────────
    Popup {
        id: modelPickerPopup
        objectName: "botModelPickerPopup"
        parent: Overlay.overlay
        x: parent ? Math.round((parent.width - width) / 2) : 0
        y: parent ? Math.round((parent.height - height) / 2) : 0
        width: Math.min(480, parent ? parent.width - 56 : 480)
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.34) }
        background: Surface {
            anchors.fill: parent; anchors.margins: -16; margin: 16
            cornerRadius: Theme.radiusXl; shadowScale: 1; surface: Theme.surfaceBase; floatsOverModal: true
        }
        contentItem: ColumnLayout {
            readonly property int orbisSurfaceLevel: 0
            spacing: 14

            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Label {
                    text: "Bot 模型"
                    font.pixelSize: Theme.title
                    font.weight: Font.DemiBold
                    color: Theme.ink
                    Layout.fillWidth: true
                }
                ActionButton {
                    text: "管理供应商"
                    compact: true
                    pill: true
                    implicitHeight: 34
                    font.pixelSize: Theme.caption
                    onClicked: {
                        modelPickerPopup.close()
                        root.openProvidersRequested()
                    }
                }
                ActionButton {
                    text: "关闭"
                    compact: true
                    pill: true
                    implicitHeight: 34
                    font.pixelSize: Theme.caption
                    onClicked: modelPickerPopup.close()
                }
            }

            Flickable {
                id: modelListFlick
                Layout.fillWidth: true
                Layout.preferredHeight: Math.min(modelListCol.implicitHeight, 360)
                contentWidth: width
                contentHeight: modelListCol.implicitHeight
                clip: true
                boundsBehavior: Flickable.StopAtBounds
                ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }

                ColumnLayout {
                    id: modelListCol
                    width: modelListFlick.width
                    spacing: 8

                    AbstractButton {
                        id: autoModelOpt
                        readonly property bool chosen: root.liveModelId === ""
                        objectName: "botModelOption_auto"
                        Layout.fillWidth: true
                        implicitHeight: 56
                        leftPadding: 14
                        rightPadding: 14
                        hoverEnabled: true
                        HoverHandler { cursorShape: Qt.PointingHandCursor }
                        onClicked: {
                            root.savePatch({ modelId: null })
                            modelPickerPopup.close()
                        }
                        background: Item {
                            Surface {
                                anchors.fill: parent; anchors.margins: -6; margin: 6
                                cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.4
                                opacity: autoModelOpt.chosen || autoModelOpt.down ? 1 : 0
                                focused: autoModelOpt.activeFocus
                            }
                            Rectangle {
                                anchors.fill: parent; radius: Theme.radiusMd
                                color: autoModelOpt.chosen ? "transparent" : (autoModelOpt.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                            }
                        }
                        contentItem: RowLayout {
                            spacing: 10
                            ColumnLayout {
                                Layout.fillWidth: true
                                Layout.minimumWidth: 0
                                spacing: 2
                                Label {
                                    Layout.fillWidth: true
                                    text: "自动跟随默认供应商"
                                    color: autoModelOpt.chosen ? Theme.accent : Theme.ink
                                    font.pixelSize: Theme.label
                                    font.weight: Font.DemiBold
                                    elide: Text.ElideRight
                                }
                                Label {
                                    Layout.fillWidth: true
                                    text: root.liveModelLabel ? ("当前生效：" + root.liveModelLabel) : "使用电脑端默认可用模型"
                                    color: Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                    elide: Text.ElideRight
                                }
                            }
                            SymbolIcon {
                                visible: autoModelOpt.chosen
                                name: "check"
                                color: Theme.accent
                                Layout.preferredWidth: 16
                                Layout.preferredHeight: 16
                            }
                        }
                    }

                    Repeater {
                        model: root.availableModels
                        delegate: AbstractButton {
                            id: modelOptBtn
                            required property var modelData
                            readonly property string optId: modelData.id || ""
                            readonly property bool chosen: optId.length > 0 && root.liveModelId === optId
                            objectName: "botModelOption_" + optId
                            Layout.fillWidth: true
                            implicitHeight: 56
                            leftPadding: 14
                            rightPadding: 14
                            hoverEnabled: true
                            HoverHandler { cursorShape: Qt.PointingHandCursor }
                            onClicked: {
                                if (optId.length > 0) root.savePatch({ modelId: optId })
                                modelPickerPopup.close()
                            }
                            background: Item {
                                Surface {
                                    anchors.fill: parent; anchors.margins: -6; margin: 6
                                    cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.4
                                    opacity: modelOptBtn.chosen || modelOptBtn.down ? 1 : 0
                                    focused: modelOptBtn.activeFocus
                                }
                                Rectangle {
                                    anchors.fill: parent; radius: Theme.radiusMd
                                    color: modelOptBtn.chosen ? "transparent" : (modelOptBtn.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                                }
                            }
                            contentItem: RowLayout {
                                spacing: 10
                                ColumnLayout {
                                    Layout.fillWidth: true
                                    Layout.minimumWidth: 0
                                    spacing: 2
                                    Label {
                                        Layout.fillWidth: true
                                        text: modelData.label || modelData.modelId || optId
                                        color: modelOptBtn.chosen ? Theme.accent : Theme.ink
                                        font.pixelSize: Theme.label
                                        font.weight: Font.DemiBold
                                        elide: Text.ElideRight
                                    }
                                    Label {
                                        Layout.fillWidth: true
                                        text: (modelData.providerLabel || modelData.provider || "") + (modelData.modelId ? ("  " + modelData.modelId) : "")
                                        color: Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        elide: Text.ElideRight
                                    }
                                }
                                SymbolIcon {
                                    visible: modelOptBtn.chosen
                                    name: "check"
                                    color: Theme.accent
                                    Layout.preferredWidth: 16
                                    Layout.preferredHeight: 16
                                }
                            }
                        }
                    }

                    Label {
                        visible: root.availableModels.length === 0
                        Layout.fillWidth: true
                        Layout.topMargin: 8
                        Layout.bottomMargin: 4
                        wrapMode: Text.WordWrap
                        text: "暂未检测到可用模型凭据。点击右上角管理供应商，配置 Claude、Codex、DeepSeek 等供应商后会自动同步。"
                        color: Theme.inkMuted
                        font.pixelSize: Theme.caption
                    }
                }
            }
        }
    }

    // ─── Avatar Quick Picker Popup ───────────────────────────────────────────
    Popup {
        id: avatarPickerPopup
        objectName: "avatarPickerPopup"
        parent: Overlay.overlay
        x: parent ? Math.round((parent.width - width) / 2) : 0
        y: parent ? Math.round((parent.height - height) / 2) : 0
        width: Math.min(440, parent ? parent.width - 56 : 440)
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.34) }
        background: Surface {
            anchors.fill: parent; anchors.margins: -16; margin: 16
            cornerRadius: Theme.radiusXl; shadowScale: 1; surface: Theme.surfaceBase; floatsOverModal: true
        }
        contentItem: ColumnLayout {
            readonly property int orbisSurfaceLevel: 0
            spacing: 16

            RowLayout {
                Layout.fillWidth: true
                Label {
                    text: "选择 " + root.liveName + " 的头像"
                    font.pixelSize: Theme.title
                    font.weight: Font.DemiBold
                    color: Theme.ink
                    Layout.fillWidth: true
                }
                ActionButton {
                    text: "关闭"
                    compact: true
                    pill: true
                    implicitHeight: 34
                    font.pixelSize: Theme.caption
                    onClicked: avatarPickerPopup.close()
                }
            }

            GridLayout {
                Layout.fillWidth: true
                columns: 4
                columnSpacing: 12
                rowSpacing: 12

                Repeater {
                    model: root.avatarCatalog
                    delegate: AbstractButton {
                        id: avatarOptionBtn
                        required property var modelData
                        readonly property bool chosen: root.liveAvatarId === modelData.id
                        Layout.fillWidth: true
                        implicitHeight: 92
                        padding: 0
                        hoverEnabled: true
                        HoverHandler { cursorShape: Qt.PointingHandCursor }
                        onClicked: {
                            root.savePatch({ avatarId: modelData.id })
                            avatarPickerPopup.close()
                        }
                        background: Item {
                            Surface {
                                anchors.fill: parent; anchors.margins: -6; margin: 6
                                cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.4
                                opacity: avatarOptionBtn.chosen || avatarOptionBtn.down ? 1 : 0
                                focused: avatarOptionBtn.activeFocus
                            }
                            Rectangle {
                                anchors.fill: parent; radius: Theme.radiusMd
                                color: avatarOptionBtn.chosen ? "transparent" : (avatarOptionBtn.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                            }
                        }
                        contentItem: Item {
                            ColumnLayout {
                                anchors.centerIn: parent
                                spacing: 6
                                OrbisBotAvatar {
                                    Layout.alignment: Qt.AlignHCenter
                                    Layout.preferredWidth: 50
                                    Layout.preferredHeight: 50
                                    avatarId: modelData.id
                                    animated: avatarOptionBtn.chosen || avatarOptionBtn.hovered
                                }
                                Label {
                                    Layout.alignment: Qt.AlignHCenter
                                    text: modelData.label
                                    color: avatarOptionBtn.chosen ? Theme.accent : Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                    font.weight: avatarOptionBtn.chosen ? Font.DemiBold : Font.Normal
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // ─── Confirmation Popup for Resetting Conversation ───────────────────────
    Popup {
        id: confirmResetPopup
        objectName: "confirmResetBotPopup"
        parent: Overlay.overlay
        x: parent ? Math.round((parent.width - width) / 2) : 0
        y: parent ? Math.round((parent.height - height) / 2) : 0
        width: 400
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.34) }
        background: Surface {
            anchors.fill: parent; anchors.margins: -16; margin: 16
            cornerRadius: Theme.radiusXl; shadowScale: 1; surface: Theme.surfaceBase; floatsOverModal: true
        }
        contentItem: ColumnLayout {
            readonly property int orbisSurfaceLevel: 0
            spacing: 16
            Label {
                text: "开启新的 " + root.liveName + " 对话"
                font.pixelSize: Theme.title
                font.weight: Font.DemiBold
                color: Theme.ink
                wrapMode: Text.Wrap
                Layout.fillWidth: true
            }
            Label {
                text: "旧对话上下文归档保留，准则与长期记忆继续生效。"
                font.pixelSize: Theme.body
                color: Theme.inkMuted
                wrapMode: Text.Wrap
                Layout.fillWidth: true
            }
            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Item { Layout.fillWidth: true }
                ActionButton {
                    objectName: "cancelResetBotBtn"
                    text: "取消"
                    implicitHeight: 40
                    onClicked: confirmResetPopup.close()
                }
                ActionButton {
                    objectName: "confirmResetBotBtn"
                    text: "确认开启"
                    primary: true
                    implicitHeight: 40
                    onClicked: {
                        confirmResetPopup.close()
                        root.controller.resetBotSession()
                    }
                }
            }
        }
    }

    // ─── Structured Desktop Original Session & Diff Inspector ────────────────
    Popup {
        id: itemPreview
        objectName: "botItemPreview"
        parent: Overlay.overlay
        x: parent ? Math.round((parent.width - width) / 2) : 0
        y: parent ? Math.round((parent.height - height) / 2) : 0
        width: Math.min(Math.max(460, (parent ? parent.width : 920) - 56), 860)
        height: Math.min(Math.max(440, (parent ? parent.height : 680) - 56), 620)
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.34) }
        background: Surface {
            anchors.fill: parent; anchors.margins: -16; margin: 16
            cornerRadius: Theme.radiusXl; shadowScale: 1; surface: Theme.surfaceBase; floatsOverModal: true
        }

        property int generation: 0
        property string botId: ""
        property string itemId: ""
        property string itemTitle: ""
        property string itemAgentKind: "codex"
        property string itemOrchestrator: ""
        property string itemCwd: ""
        property string sessionId: ""
        property string runtimeId: ""
        property string content: ""
        property bool loadingPreview: false
        property bool unavailable: false
        property var previewMessages: []
        property string previewDiff: ""
        property int activeTab: 0

        function showItem(item) {
            ++generation
            botId = root.liveBotId
            itemId = item.id
            itemTitle = item.title || item.id || ""
            itemAgentKind = item.agentKind || "codex"
            itemOrchestrator = item.orchestrator || ""
            itemCwd = item.cwd || ""
            sessionId = item.sessionId || ""
            runtimeId = item.runtimeId || ""
            loadingPreview = true
            unavailable = false
            previewMessages = []
            previewDiff = ""
            activeTab = 0
            content = "正在读取原会话…"
            open()
            root.controller.readBotItemPreview(itemId, generation)
        }

        onClosed: {
            ++generation
            content = ""
            itemId = ""
            itemTitle = ""
            itemOrchestrator = ""
            itemCwd = ""
            sessionId = ""
            runtimeId = ""
            loadingPreview = false
            unavailable = false
            previewMessages = []
            previewDiff = ""
        }

        Connections {
            target: root.controller
            function onHostBotChanged() {
                if (itemPreview.visible && (itemPreview.botId !== root.liveBotId || !root.dispatchItems.some(
                    it => it.id === itemPreview.itemId && (it.sessionId || "") === itemPreview.sessionId &&
                        (itemPreview.sessionId || it.runtimeId === itemPreview.runtimeId)))) itemPreview.close()
            }
            function onBotItemPreviewReady(generation, itemId, preview) {
                if (itemPreview.generation !== generation || itemPreview.itemId !== itemId || itemPreview.botId !== root.liveBotId) return
                itemPreview.loadingPreview = false
                if (!preview.sessionId || (itemPreview.sessionId && preview.sessionId !== itemPreview.sessionId)) {
                    itemPreview.unavailable = true
                    itemPreview.previewMessages = []
                    itemPreview.previewDiff = ""
                    itemPreview.content = "原会话暂不可用"
                    return
                }
                itemPreview.unavailable = false
                const rawMessages = preview.messages || []
                itemPreview.previewMessages = rawMessages
                itemPreview.previewDiff = String(preview.diff || "")
                const messages = rawMessages.map(m => (m.role === "user" ? "用户" : "助手") + "\n" + m.text)
                itemPreview.content = (itemPreview.sessionId || preview.sessionId || "") + "\n\n"
                    + (messages.join("\n\n") || "暂无可预览的会话消息")
                    + "\n\n最近一次已记录的 Diff（预览）\n" + (itemPreview.previewDiff || "暂无可用的 Diff")
                if (rawMessages.length === 0 && itemPreview.previewDiff.trim().length > 0) {
                    itemPreview.activeTab = 1
                }
            }
        }

        contentItem: ColumnLayout {
            readonly property int orbisSurfaceLevel: 0
            spacing: 14

            RowLayout {
                Layout.fillWidth: true
                spacing: 12

                AgentMark {
                    kind: itemPreview.itemAgentKind
                    Layout.preferredWidth: 24
                    Layout.preferredHeight: 24
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    spacing: 2
                    Label {
                        text: itemPreview.itemTitle || "原会话与 Diff"
                        color: Theme.ink
                        font.pixelSize: Theme.title
                        font.weight: Font.DemiBold
                        elide: Text.ElideRight
                        Layout.fillWidth: true
                    }
                    Label {
                        visible: itemPreview.sessionId.length > 0
                        text: root.agentDisplayName(itemPreview.itemAgentKind)
                            + (itemPreview.itemOrchestrator === "gemini_mcp" ? " · Gemini MCP" : "")
                            + "  " + itemPreview.sessionId
                        color: Theme.inkMuted
                        font.family: Theme.monoFont
                        font.pixelSize: Theme.caption
                        elide: Text.ElideMiddle
                        Layout.fillWidth: true
                    }
                }

                ActionButton {
                    visible: itemPreview.itemCwd.length > 0
                    text: "目录"
                    symbol: "folder"
                    compact: true
                    pill: true
                    implicitHeight: 36
                    font.pixelSize: Theme.caption
                    onClicked: root.controller.openBotPath(itemPreview.itemCwd)
                }

                ActionButton {
                    text: "关闭"
                    compact: true
                    pill: true
                    implicitHeight: 36
                    font.pixelSize: Theme.caption
                    onClicked: itemPreview.close()
                }
            }

            // Segmented Switch: Conversation vs Diff
            RowLayout {
                visible: !itemPreview.loadingPreview && !itemPreview.unavailable
                Layout.fillWidth: true
                spacing: 10

                Item {
                    Layout.preferredHeight: 38
                    Layout.preferredWidth: previewTabRow.implicitWidth + 12
                    Surface {
                        anchors.fill: parent; anchors.margins: -6; margin: 6
                        cornerRadius: 19; inset: true; shadowScale: 0.4
                    }
                    RowLayout {
                        id: previewTabRow
                        anchors.centerIn: parent
                        spacing: 4
                        Repeater {
                            model: [
                                { idx: 0, label: "近期消息", count: itemPreview.previewMessages.length },
                                { idx: 1, label: "改动 Diff", count: itemPreview.previewDiff.trim().length > 0 ? 1 : 0 }
                            ]
                            delegate: AbstractButton {
                                required property var modelData
                                readonly property bool selected: itemPreview.activeTab === modelData.idx
                                implicitHeight: 30
                                implicitWidth: Theme.capsuleWidth(30, pTabLbl.implicitWidth, false, false, 0, 0)
                                padding: 0
                                hoverEnabled: true
                                HoverHandler { cursorShape: Qt.PointingHandCursor }
                                onClicked: itemPreview.activeTab = modelData.idx
                                background: Rectangle {
                                    radius: 15
                                    color: selected ? Theme.surfaceTop : (parent.hovered ? Qt.alpha(Theme.surfaceTop, 0.5) : "transparent")
                                }
                                contentItem: Label {
                                    id: pTabLbl
                                    horizontalAlignment: Text.AlignHCenter
                                    verticalAlignment: Text.AlignVCenter
                                    text: modelData.idx === 0 && modelData.count > 0 ? (modelData.label + " (" + modelData.count + ")") : modelData.label
                                    color: selected ? Theme.accent : Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                    font.weight: selected ? Font.DemiBold : Font.Medium
                                    font.features: ({ "tnum": 1 })
                                }
                            }
                        }
                    }
                }
                Item { Layout.fillWidth: true }
            }

            // Body: Loading / Unavailable / Conversation / Diff
            Item {
                Layout.fillWidth: true
                Layout.fillHeight: true

                Surface {
                    anchors.fill: parent
                    anchors.margins: -8
                    margin: 8
                    cornerRadius: Theme.radiusMd
                    inset: true
                    shadowScale: 0.4
                }

                // Loading or Unavailable State
                ColumnLayout {
                    visible: itemPreview.loadingPreview || itemPreview.unavailable
                    anchors.centerIn: parent
                    spacing: 10
                    StatusDot {
                        Layout.alignment: Qt.AlignHCenter
                        color: itemPreview.unavailable ? Theme.warning : Theme.accent
                        idle: itemPreview.unavailable
                        syncing: itemPreview.loadingPreview
                    }
                    Label {
                        Layout.alignment: Qt.AlignHCenter
                        text: itemPreview.loadingPreview ? "正在读取原会话…" : "原会话暂不可用"
                        color: Theme.inkMuted
                        font.pixelSize: Theme.body
                    }
                }

                // Tab 0: Structured Conversation View
                Flickable {
                    id: msgPreviewFlick
                    visible: !itemPreview.loadingPreview && !itemPreview.unavailable && itemPreview.activeTab === 0
                    anchors.fill: parent
                    anchors.margins: 12
                    contentWidth: width
                    contentHeight: msgPreviewCol.implicitHeight
                    clip: true
                    boundsBehavior: Flickable.StopAtBounds
                    ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }

                    ColumnLayout {
                        id: msgPreviewCol
                        width: msgPreviewFlick.width
                        spacing: 12

                        Label {
                            visible: itemPreview.previewMessages.length === 0
                            Layout.fillWidth: true
                            Layout.topMargin: 24
                            horizontalAlignment: Text.AlignHCenter
                            text: "暂无可预览的会话消息"
                            color: Theme.inkMuted
                            font.pixelSize: Theme.label
                        }

                        Repeater {
                            model: itemPreview.previewMessages
                            delegate: Rectangle {
                                required property var modelData
                                readonly property bool isUser: modelData.role === "user"
                                Layout.fillWidth: true
                                implicitHeight: msgEntryCol.implicitHeight + 20
                                radius: Theme.radiusSm
                                color: isUser ? Theme.surfaceBase : Theme.surfaceLift

                                ColumnLayout {
                                    id: msgEntryCol
                                    anchors.fill: parent
                                    anchors.margins: 10
                                    spacing: 4
                                    Label {
                                        text: isUser ? "用户" : root.agentDisplayName(itemPreview.itemAgentKind)
                                        color: isUser ? Theme.inkMuted : Theme.agent(itemPreview.itemAgentKind)
                                        font.pixelSize: Theme.caption
                                        font.weight: Font.DemiBold
                                    }
                                    TextEdit {
                                        Layout.fillWidth: true
                                        text: String(modelData.text || "")
                                        textFormat: TextEdit.PlainText
                                        readOnly: true
                                        selectByMouse: true
                                        wrapMode: TextEdit.Wrap
                                        color: Theme.ink
                                        font.pixelSize: Theme.body
                                    }
                                }
                            }
                        }
                    }
                }

                // Tab 1: Semantic Diff Preview
                Flickable {
                    id: diffPreviewFlick
                    visible: !itemPreview.loadingPreview && !itemPreview.unavailable && itemPreview.activeTab === 1
                    anchors.fill: parent
                    anchors.margins: 12
                    contentWidth: width
                    contentHeight: diffPreviewCol.implicitHeight
                    clip: true
                    boundsBehavior: Flickable.StopAtBounds
                    ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }

                    ColumnLayout {
                        id: diffPreviewCol
                        width: diffPreviewFlick.width
                        spacing: 2

                        Label {
                            visible: itemPreview.previewDiff.trim().length === 0
                            Layout.fillWidth: true
                            Layout.topMargin: 24
                            horizontalAlignment: Text.AlignHCenter
                            text: "暂无可用的 Diff"
                            color: Theme.inkMuted
                            font.pixelSize: Theme.label
                        }

                        Repeater {
                            model: itemPreview.previewDiff.trim().length > 0 ? itemPreview.previewDiff.split("\n") : []
                            delegate: Label {
                                required property string modelData
                                readonly property bool isAdd: modelData.startsWith("+") && !modelData.startsWith("+++")
                                readonly property bool isDel: modelData.startsWith("-") && !modelData.startsWith("---")
                                readonly property bool isHunk: modelData.startsWith("@@") || modelData.startsWith("diff ")
                                Layout.fillWidth: true
                                text: modelData
                                textFormat: Text.PlainText
                                font.family: Theme.monoFont
                                font.pixelSize: Theme.caption
                                wrapMode: Text.WrapAnywhere
                                color: isAdd ? Theme.success : isDel ? Theme.danger : isHunk ? Theme.accent : Theme.ink
                            }
                        }
                    }
                }
            }
        }
    }

    OrbisBotCollabCanvas {
        group: root.activeCollabGroup
        members: root.activeCollabMembers
        connected: root.controller && root.controller.bridgeReady
        onCloseRequested: root.activeCollabGroupId = ""
        onControlRequested: function(action, gid, nid) {
            if (root.controller) {
                root.controller.controlBot(action, "", "", false, gid, nid)
            }
        }
        onOpenItemRequested: function(item) {
            if (item) itemPreview.showItem(item)
        }
    }

    // A sibling behind the controls: nested buttons keep their own pointer and keyboard actions.
    component WorkbenchOrigin: Button {
        id: hit
        anchors.fill: parent
        required property var origin
        readonly property bool hasTarget: !!origin && !!origin.id &&
            (String(origin.sessionId || "").trim().length > 0 || String(origin.runtimeId || "").trim().length > 0)
        enabled: hasTarget && root.controller && root.controller.bridgeReady
        hoverEnabled: enabled
        Accessible.ignored: !hasTarget
        Accessible.name: hasTarget ? "查看原会话与 Diff：" + origin.title : ""
        HoverHandler { cursorShape: hit.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
        onClicked: if (enabled) itemPreview.showItem(origin)
        contentItem: Item {}
        background: Surface {
            anchors.fill: parent
            anchors.margins: -14
            margin: 14
            cornerRadius: containerSurface ? Theme.concentricRadius(Theme.radiusLg, 14, 10) : Theme.radiusLg
            inset: hit.down
            hovered: hit.hovered
            focused: hit.activeFocus
        }
    }

    // ─── Multi-Directory Scope Selector (Create & Per-Bot Settings) ──────────
    component BotProjectDirsEditor: ColumnLayout {
        id: dirsEditor
        property string idPrefix: "create"
        property var selectedDirs: []
        property bool allowUnrestricted: false
        property bool showSuggestions: false
        property bool controlsEnabled: true
        signal dirsEdited(var nextDirs)
        signal firstDirPicked(string folderName)

        readonly property var unselectedKnownDirs: {
            const out = []
            const known = root.knownDirectories || []
            const chosen = dirsEditor.selectedDirs || []
            for (let i = 0; i < known.length && out.length < 6; ++i) {
                if (chosen.indexOf(known[i]) < 0) out.push(known[i])
            }
            return out
        }

        Layout.fillWidth: true
        spacing: 10

        function addDirs(rawList) {
            if (!rawList || !rawList.length) return
            const next = (dirsEditor.selectedDirs || []).slice()
            const wasEmpty = next.length === 0
            let changed = false
            let firstAdded = ""
            for (let i = 0; i < rawList.length; ++i) {
                const d = root.expandLocalDirPath(rawList[i])
                if (!d || next.indexOf(d) >= 0) continue
                if (next.length >= 16) break
                next.push(d)
                if (!firstAdded) firstAdded = d
                changed = true
            }
            if (!changed) return
            if (wasEmpty && firstAdded) {
                dirsEditor.firstDirPicked(root.pathBasename(firstAdded))
            }
            dirsEditor.dirsEdited(next)
        }

        function toggleDir(rawDir) {
            const d = root.expandLocalDirPath(rawDir)
            if (!d) return
            const next = (dirsEditor.selectedDirs || []).slice()
            const idx = next.indexOf(d)
            if (idx >= 0) {
                next.splice(idx, 1)
                dirsEditor.dirsEdited(next)
            } else {
                if (next.length >= 16) return
                const wasEmpty = next.length === 0
                next.push(d)
                if (wasEmpty) {
                    dirsEditor.firstDirPicked(root.pathBasename(d))
                }
                dirsEditor.dirsEdited(next)
            }
        }

        function removeDir(rawDir) {
            const d = String(rawDir || "").trim()
            if (!d) return
            const next = (dirsEditor.selectedDirs || []).filter(function(item) { return item !== d })
            if (next.length !== (dirsEditor.selectedDirs || []).length) {
                dirsEditor.dirsEdited(next)
            }
        }

        RowLayout {
            Layout.fillWidth: true
            spacing: 8

            Label {
                objectName: dirsEditor.idPrefix + "DirCountBadge"
                text: dirsEditor.selectedDirs.length > 0
                    ? ("负责目录 (" + dirsEditor.selectedDirs.length + ")")
                    : "负责目录"
                font.pixelSize: Theme.label
                font.weight: Font.DemiBold
                color: Theme.inkMuted
                font.features: ({ "tnum": 1 })
            }

            Item { Layout.fillWidth: true }

            ActionButton {
                objectName: dirsEditor.idPrefix + "BrowseBotDirsBtn"
                text: "添加目录"
                symbol: "add"
                compact: true
                pill: true
                implicitHeight: 32
                font.pixelSize: Theme.caption
                enabled: dirsEditor.controlsEnabled && root.controller !== null
                onClicked: {
                    if (!root.controller) return
                    const seed = dirsEditor.selectedDirs.length > 0 ? dirsEditor.selectedDirs[dirsEditor.selectedDirs.length - 1] : ""
                    const picked = root.controller.pickBotDirectories(seed)
                    if (picked && picked.length > 0) {
                        dirsEditor.addDirs(picked)
                    }
                }
            }
        }

        Label {
            visible: dirsEditor.selectedDirs.length === 0
            Layout.fillWidth: true
            text: dirsEditor.allowUnrestricted ? "全部工作区" : "尚未选择目录，点击右上角可一次多选"
            color: Theme.inkMuted
            font.pixelSize: Theme.caption
            wrapMode: Text.WordWrap
        }

        Flow {
            visible: dirsEditor.selectedDirs.length > 0
            Layout.fillWidth: true
            spacing: 8

            Repeater {
                model: dirsEditor.selectedDirs
                delegate: Rectangle {
                    id: selectedDirChip
                    required property string modelData
                    required property int index
                    objectName: dirsEditor.idPrefix + "SelectedDir_" + index
                    implicitHeight: 32
                    implicitWidth: Math.min(dirsEditor.width, selectedChipRow.implicitWidth + selectedChipRow.anchors.leftMargin + selectedChipRow.anchors.rightMargin)
                    radius: 16
                    color: Theme.surfaceTop

                    RowLayout {
                        id: selectedChipRow
                        anchors.verticalCenter: parent.verticalCenter
                        anchors.left: parent.left
                        anchors.leftMargin: Theme.capsuleIconPadding(32, 14)
                        anchors.right: parent.right
                        anchors.rightMargin: 5
                        spacing: 6

                        SymbolIcon {
                            name: "folder"
                            color: Theme.accent
                            Layout.preferredWidth: 14
                            Layout.preferredHeight: 14
                        }

                        Label {
                            text: root.pathBasename(modelData)
                            font.pixelSize: Theme.caption
                            font.weight: Font.DemiBold
                            color: Theme.accent
                            elide: Text.ElideRight
                            Layout.maximumWidth: Math.max(80, dirsEditor.width - 78)
                        }

                        AbstractButton {
                            id: removeDirIconBtn
                            objectName: dirsEditor.idPrefix + "RemoveDirBtn_" + index
                            implicitWidth: 22
                            implicitHeight: 22
                            padding: 0
                            hoverEnabled: true
                            enabled: dirsEditor.controlsEnabled
                            Accessible.name: "移除目录 " + root.pathBasename(modelData)
                            ToolTip.visible: removeDirIconBtn.hovered
                            ToolTip.delay: 350
                            ToolTip.text: root.shortPath(modelData)
                            HoverHandler { cursorShape: Qt.PointingHandCursor }
                            onClicked: dirsEditor.removeDir(modelData)
                            background: Rectangle {
                                radius: 11
                                color: removeDirIconBtn.hovered ? Qt.alpha(Theme.danger, 0.16) : "transparent"
                            }
                            contentItem: Item {
                                SymbolIcon {
                                    anchors.centerIn: parent
                                    name: "close"
                                    color: removeDirIconBtn.hovered ? Theme.danger : Theme.accent
                                    width: 12
                                    height: 12
                                }
                            }
                        }
                    }
                }
            }
        }

        Flow {
            visible: dirsEditor.showSuggestions && dirsEditor.unselectedKnownDirs.length > 0
            Layout.fillWidth: true
            spacing: 8

            Repeater {
                model: dirsEditor.unselectedKnownDirs
                delegate: AbstractButton {
                    id: dirSuggestChip
                    required property string modelData
                    objectName: dirsEditor.idPrefix + "KnownDir_" + root.pathBasename(modelData)
                    implicitHeight: 30
                    topPadding: 0
                    bottomPadding: 0
                    leftPadding: Theme.capsuleIconPadding(30, 13)
                    rightPadding: Theme.capsuleTextPadding(30)
                    hoverEnabled: true
                    enabled: dirsEditor.controlsEnabled
                    ToolTip.visible: dirSuggestChip.hovered
                    ToolTip.delay: 350
                    ToolTip.text: root.shortPath(modelData)
                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                    onClicked: dirsEditor.toggleDir(modelData)
                    background: Rectangle {
                        radius: 15
                        color: dirSuggestChip.hovered ? Theme.surfaceTop : Theme.surfaceLift
                    }
                    contentItem: Row {
                        spacing: 5
                        SymbolIcon {
                            anchors.verticalCenter: parent.verticalCenter
                            name: "add"
                            color: dirSuggestChip.hovered ? Theme.accent : Theme.inkMuted
                            width: 13
                            height: 13
                        }
                        Label {
                            anchors.verticalCenter: parent.verticalCenter
                            text: root.pathBasename(modelData)
                            color: dirSuggestChip.hovered ? Theme.ink : Theme.inkMuted
                            font.pixelSize: Theme.caption
                            font.weight: Font.Medium
                        }
                    }
                }
            }
        }
    }

    // ─── Multi-Engine Selector (Create & Per-Bot Settings, aligned with SessionDraft icon row) ───
    component BotEnginePicker: ColumnLayout {
        id: enginePicker
        property string idPrefix: "createBot"
        property string selectedEngineKind: "orbis"
        property bool controlsEnabled: true
        property color titleColor: Theme.inkMuted
        property int titleWeight: Font.DemiBold
        signal engineSelected(string kind)

        readonly property var selectedOption: {
            const list = root.availableEngines || []
            for (let i = 0; i < list.length; i++) {
                if (list[i] && String(list[i].kind || "") === enginePicker.selectedEngineKind) return list[i]
            }
            return null
        }
        readonly property bool selectedUnavailable: !!selectedOption && selectedOption.ready === false
        readonly property string selectedLabel: selectedOption && selectedOption.label
            ? String(selectedOption.label)
            : root.engineDisplayLabel(enginePicker.selectedEngineKind)
        readonly property string selectedReason: selectedOption && selectedOption.reason
            ? String(selectedOption.reason)
            : ""
        readonly property color selectedTint: selectedUnavailable
            ? Theme.inkMuted
            : (enginePicker.selectedEngineKind === "orbis"
                ? Theme.accent
                : Theme.agent(root.engineMarkKind(enginePicker.selectedEngineKind)))

        objectName: enginePicker.idPrefix + "EnginePicker"
        Layout.fillWidth: true
        spacing: 6

        Label {
            text: "驱动底座"
            color: enginePicker.titleColor
            font.pixelSize: Theme.label
            font.weight: enginePicker.titleWeight
        }

        RowLayout {
            Layout.fillWidth: true
            spacing: 8

            Flow {
                Layout.fillWidth: true
                spacing: 4

                Repeater {
                    model: root.availableEngines
                    delegate: AbstractButton {
                        id: engineOptBtn
                        required property var modelData
                        readonly property string optKind: modelData && modelData.kind ? String(modelData.kind) : "orbis"
                        readonly property bool optReady: !modelData || modelData.ready !== false
                        readonly property string optLabel: modelData && modelData.label ? String(modelData.label) : root.engineDisplayLabel(optKind)
                        readonly property string optReason: modelData && modelData.reason ? String(modelData.reason) : ""
                        readonly property bool chosen: enginePicker.selectedEngineKind === optKind
                        objectName: enginePicker.idPrefix + "EngineOpt_" + optKind
                        width: 44
                        height: 44
                        implicitWidth: 44
                        implicitHeight: 44
                        padding: 0
                        hoverEnabled: true
                        enabled: enginePicker.controlsEnabled && optReady
                        Accessible.role: Accessible.Button
                        Accessible.name: optLabel + (!optReady && optReason.length > 0 ? (" " + optReason) : "")
                        Accessible.checked: chosen
                        ToolTip.visible: hovered
                        ToolTip.delay: 250
                        ToolTip.text: !optReady && optReason.length > 0 ? (optLabel + " · " + optReason) : optLabel
                        HoverHandler { cursorShape: engineOptBtn.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                        onClicked: {
                            if (engineOptBtn.enabled && engineOptBtn.optReady && !engineOptBtn.chosen) {
                                enginePicker.engineSelected(engineOptBtn.optKind)
                            }
                        }

                        background: Item {
                            Surface {
                                visible: engineOptBtn.chosen || engineOptBtn.down
                                anchors.centerIn: parent
                                width: 36 + 12
                                height: 36 + 12
                                margin: 6
                                cornerRadius: 18
                                inset: true
                                focused: engineOptBtn.activeFocus
                                shadowScale: 0.4
                            }
                            Rectangle {
                                visible: !engineOptBtn.chosen && engineOptBtn.hovered && engineOptBtn.enabled
                                anchors.centerIn: parent
                                width: 36
                                height: 36
                                radius: 18
                                color: Qt.alpha(Theme.ink, Theme.dark ? 0.08 : 0.05)
                            }
                        }

                        contentItem: Item {
                            AgentMark {
                                anchors.centerIn: parent
                                kind: root.engineMarkKind(engineOptBtn.optKind)
                                tint: engineOptBtn.chosen && engineOptBtn.optReady
                                    ? (engineOptBtn.optKind === "orbis" ? Theme.accent : Theme.agent(root.engineMarkKind(engineOptBtn.optKind)))
                                    : Theme.inkFaint
                                width: 20
                                height: 20
                                opacity: engineOptBtn.chosen
                                    ? (engineOptBtn.optReady ? 1.0 : 0.6)
                                    : (engineOptBtn.optReady ? (engineOptBtn.hovered ? 0.72 : 0.42) : 0.25)
                            }
                        }
                    }
                }
            }

            Label {
                text: enginePicker.selectedLabel
                color: enginePicker.selectedTint
                font.pixelSize: Theme.label
                font.weight: Font.DemiBold
                elide: Text.ElideRight
                horizontalAlignment: Text.AlignRight
                Layout.alignment: Qt.AlignVCenter
            }
        }

        Label {
            visible: enginePicker.selectedUnavailable && enginePicker.selectedReason.length > 0
            Layout.fillWidth: true
            text: enginePicker.selectedReason
            color: Theme.inkMuted
            font.pixelSize: Theme.caption
            wrapMode: Text.WordWrap
        }
    }

    // ─── Studio Create Project Bot Popup ─────────────────────────────────────
    Popup {
        id: createBotPopup
        objectName: "createBotPopup"
        property var selectedDirs: []
        property string selectedAvatarId: "rocket"
        property string selectedEngineKind: "orbis"
        parent: Overlay.overlay
        x: parent ? Math.round((parent.width - width) / 2) : 0
        y: parent ? Math.round((parent.height - height) / 2) : 0
        width: parent ? Math.min(parent.width - 56, 520) : 520
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.34) }
        background: Surface {
            anchors.fill: parent; anchors.margins: -16; margin: 16
            cornerRadius: Theme.radiusXl; shadowScale: 1; surface: Theme.surfaceBase; floatsOverModal: true
        }

        function toggleDir(dir) { createDirsEditor.toggleDir(dir) }
        function addDir(dir) { createDirsEditor.addDirs([dir]) }
        function addDirs(list) { createDirsEditor.addDirs(list) }

        contentItem: ColumnLayout {
            readonly property int orbisSurfaceLevel: 0
            spacing: 16

            RowLayout {
                Layout.fillWidth: true
                spacing: 14

                OrbisBotAvatar {
                    Layout.preferredWidth: 52
                    Layout.preferredHeight: 52
                    avatarId: createBotPopup.selectedAvatarId
                    animated: true
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 3
                    Label {
                        text: newBotNameField.text.trim().length > 0 ? newBotNameField.text.trim() : "新建项目 Bot"
                        font.pixelSize: Theme.title
                        font.weight: Font.DemiBold
                        color: Theme.ink
                        elide: Text.ElideRight
                        Layout.fillWidth: true
                    }
                    Label {
                        text: "绑定一个或多个项目目录，隔离上下文与记忆"
                        font.pixelSize: Theme.caption
                        color: Theme.inkMuted
                        Layout.fillWidth: true
                    }
                }
            }

            Flickable {
                id: createScrollFlick
                Layout.fillWidth: true
                Layout.preferredHeight: Math.min(
                    createScrollCol.implicitHeight + 12,
                    createBotPopup.parent ? Math.max(280, createBotPopup.parent.height - 220) : 540
                )
                contentWidth: width
                contentHeight: createScrollCol.implicitHeight + 12
                clip: true
                boundsBehavior: Flickable.StopAtBounds
                ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }

                ColumnLayout {
                    id: createScrollCol
                    readonly property int orbisSurfaceLevel: 0
                    x: 6
                    y: 6
                    width: Math.max(0, createScrollFlick.width - 12)
                    spacing: 16

                    BotProjectDirsEditor {
                        id: createDirsEditor
                        idPrefix: "create"
                        selectedDirs: createBotPopup.selectedDirs
                        allowUnrestricted: false
                        showSuggestions: true
                        controlsEnabled: !root.busyWrite
                        onDirsEdited: function(nextDirs) { createBotPopup.selectedDirs = nextDirs }
                        onFirstDirPicked: function(folderName) {
                            if (!newBotNameField.text.trim()) {
                                newBotNameField.text = folderName
                            }
                        }
                    }

                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 6
                        Label {
                            text: "项目名称"
                            font.pixelSize: Theme.label
                            font.weight: Font.DemiBold
                            color: Theme.inkMuted
                        }
                        TextField {
                            id: newBotNameField
                            objectName: "newBotNameField"
                            Layout.fillWidth: true
                            implicitHeight: 46
                            placeholderText: "留空则按首个负责目录自动命名"
                            color: Theme.ink
                            placeholderTextColor: Theme.inkMuted
                            font.pixelSize: Theme.body
                            leftPadding: 14
                            rightPadding: 14
                            background: Surface {
                                anchors.fill: parent; anchors.margins: -6; margin: 6
                                cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.4
                                focused: newBotNameField.activeFocus
                            }
                        }
                    }

                    BotEnginePicker {
                        idPrefix: "createBot"
                        selectedEngineKind: createBotPopup.selectedEngineKind
                        controlsEnabled: !root.busyWrite
                        onEngineSelected: function(kind) {
                            if (kind) createBotPopup.selectedEngineKind = kind
                        }
                    }

                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 8
                        Label {
                            text: "头像"
                            font.pixelSize: Theme.label
                            font.weight: Font.DemiBold
                            color: Theme.inkMuted
                        }
                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 8
                            Repeater {
                                model: root.avatarCatalog
                                delegate: AbstractButton {
                                    id: createAvBtn
                                    required property var modelData
                                    readonly property bool chosen: createBotPopup.selectedAvatarId === modelData.id
                                    Layout.fillWidth: true
                                    implicitHeight: 54
                                    padding: 0
                                    hoverEnabled: true
                                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                                    onClicked: createBotPopup.selectedAvatarId = modelData.id
                                    background: Surface {
                                        anchors.fill: parent; anchors.margins: -6; margin: 6
                                        cornerRadius: Theme.radiusSm; inset: true; shadowScale: 0.4
                                        opacity: createAvBtn.chosen ? 1 : 0
                                        focused: createAvBtn.activeFocus
                                    }
                                    contentItem: OrbisBotAvatar {
                                        anchors.centerIn: parent
                                        width: 42
                                        height: 42
                                        avatarId: modelData.id
                                        animated: createAvBtn.chosen || createAvBtn.hovered
                                        interactive: false
                                    }
                                }
                            }
                        }
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Item { Layout.fillWidth: true }
                ActionButton {
                    text: "取消"
                    implicitHeight: 40
                    onClicked: createBotPopup.close()
                }
                ActionButton {
                    objectName: "confirmCreateBotBtn"
                    text: "创建项目 Bot"
                    primary: true
                    enabled: createBotPopup.selectedDirs.length > 0 && !root.busyWrite
                    implicitHeight: 40
                    onClicked: {
                        if (root.controller) {
                            root.controller.createBot(newBotNameField.text, "", "", "", createBotPopup.selectedAvatarId, createBotPopup.selectedDirs, createBotPopup.selectedEngineKind)
                        }
                        createBotPopup.close()
                    }
                }
            }
        }
    }

    // ─── Confirmation Popup for Deleting Non-Default Bot ─────────────────────
    Popup {
        id: confirmDeleteBotPopup
        objectName: "confirmDeleteBotPopup"
        parent: Overlay.overlay
        x: parent ? Math.round((parent.width - width) / 2) : 0
        y: parent ? Math.round((parent.height - height) / 2) : 0
        width: 400
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.34) }
        background: Surface {
            anchors.fill: parent; anchors.margins: -16; margin: 16
            cornerRadius: Theme.radiusXl; shadowScale: 1; surface: Theme.surfaceBase; floatsOverModal: true
        }
        contentItem: ColumnLayout {
            readonly property int orbisSurfaceLevel: 0
            spacing: 16
            Label {
                text: "删除 " + root.liveName + "？"
                font.pixelSize: Theme.title
                font.weight: Font.DemiBold
                color: Theme.ink
                Layout.fillWidth: true
            }
            Label {
                text: "将移除该 Bot 的独立配置、准则与长期记忆目录，不影响电脑上的代码仓库与其他会话。"
                font.pixelSize: Theme.body
                color: Theme.inkMuted
                wrapMode: Text.Wrap
                Layout.fillWidth: true
            }
            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Item { Layout.fillWidth: true }
                ActionButton {
                    text: "取消"
                    implicitHeight: 40
                    onClicked: confirmDeleteBotPopup.close()
                }
                ActionButton {
                    objectName: "confirmDeleteBotBtn"
                    text: "确认删除"
                    danger: true
                    implicitHeight: 40
                    onClicked: {
                        if (root.controller) root.controller.deleteBot(root.liveBotId)
                        confirmDeleteBotPopup.close()
                    }
                }
            }
        }
    }

    // ─── Per-Bot SOUL.md & MEMORY.md Workbench Popup ─────────────────────────
    Popup {
        id: botDocsPopup
        objectName: "botDocsPopup"
        parent: Overlay.overlay
        x: parent ? Math.round((parent.width - width) / 2) : 0
        y: parent ? Math.round((parent.height - height) / 2) : 0
        width: parent ? Math.min(parent.width - 56, 780) : 780
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.34) }

        property string activeDocKey: "soul"
        readonly property int activeDocTab: activeDocKey === "soul" ? 0 : (activeDocKey === "memory" ? 1 : 2)
        readonly property string activeTopicName: activeDocKey.indexOf("topic:") === 0 ? activeDocKey.slice(6) : ""
        property string draftSoul: ""
        property string draftMemory: ""
        property string savedSoul: ""
        property string savedMemory: ""
        property var topicNames: []
        property var savedTopics: ({})
        property var draftTopics: ({})
        property int draftTopicsVersion: 0
        property string loadedBotId: ""
        property int loadedRevision: -1
        readonly property bool anyTopicDirty: {
            void draftTopicsVersion
            for (let i = 0; i < topicNames.length; i++) {
                const t = topicNames[i]
                const draftVal = draftTopics[t] !== undefined ? draftTopics[t] : (savedTopics[t] || "")
                if (draftVal !== (savedTopics[t] || "")) return true
            }
            return false
        }
        readonly property bool docsDirty: loadedRevision >= 0 && (draftSoul !== savedSoul || draftMemory !== savedMemory || anyTopicDirty)
        readonly property string activeTopicDraft: {
            void draftTopicsVersion
            if (!activeTopicName) return ""
            return draftTopics[activeTopicName] !== undefined ? draftTopics[activeTopicName] : (savedTopics[activeTopicName] || "")
        }
        readonly property string homeDir: root.liveHomeDir

        function isTopicDirty(topic) {
            void draftTopicsVersion
            if (!topic) return false
            const draftVal = draftTopics[topic] !== undefined ? draftTopics[topic] : (savedTopics[topic] || "")
            return draftVal !== (savedTopics[topic] || "")
        }

        function setTopicDraft(topic, text) {
            if (!topic) return
            const next = Object.assign({}, draftTopics)
            next[topic] = text
            draftTopics = next
            draftTopicsVersion += 1
        }

        function docTabModel() {
            void draftTopicsVersion
            const tabs = [
                { key: "soul", id: "soul", label: "SOUL.md", dirty: draftSoul !== savedSoul },
                { key: "memory", id: "memory", label: "MEMORY.md", dirty: draftMemory !== savedMemory }
            ]
            for (let i = 0; i < topicNames.length; i++) {
                const t = topicNames[i]
                const draftVal = draftTopics[t] !== undefined ? draftTopics[t] : (savedTopics[t] || "")
                tabs.push({
                    key: "topic:" + t,
                    id: "topic_" + t,
                    label: t + ".md",
                    dirty: draftVal !== (savedTopics[t] || "")
                })
            }
            return tabs
        }

        function syncFromSnapshot(forceReset) {
            const rev = root.loadedRevision
            const bid = root.liveBotId
            if (rev < 0 || !bid) return
            if (!forceReset && !root.liveDocsReady) return
            const botSwitched = loadedBotId.length > 0 && loadedBotId !== bid
            const nextSoul = root.snapshot.soul || ""
            const nextMemory = root.snapshot.memory || ""
            const rawTopics = root.snapshot.memoryTopics || []
            const nextTopicNames = []
            const nextSavedTopics = {}
            for (let i = 0; i < rawTopics.length; i++) {
                const item = rawTopics[i]
                if (!item || typeof item.topic !== "string" || !item.topic) continue
                nextTopicNames.push(item.topic)
                nextSavedTopics[item.topic] = typeof item.content === "string" ? item.content : ""
            }

            if (forceReset || botSwitched || loadedRevision < 0) {
                draftSoul = nextSoul
                draftMemory = nextMemory
                draftTopics = Object.assign({}, nextSavedTopics)
                if (botSwitched || (activeTopicName && nextSavedTopics[activeTopicName] === undefined)) {
                    activeDocKey = "soul"
                }
            } else {
                // Preserve per-document local edits while refreshing untouched files.
                if (draftSoul === savedSoul) draftSoul = nextSoul
                if (draftMemory === savedMemory) draftMemory = nextMemory
                const nextDraftTopics = {}
                for (let i = 0; i < nextTopicNames.length; i++) {
                    const t = nextTopicNames[i]
                    const prevDraft = draftTopics[t]
                    const prevSaved = savedTopics[t]
                    const wasDirty = prevDraft !== undefined && prevSaved !== undefined && prevDraft !== prevSaved
                    nextDraftTopics[t] = wasDirty ? prevDraft : nextSavedTopics[t]
                }
                draftTopics = nextDraftTopics
                if (activeTopicName && nextSavedTopics[activeTopicName] === undefined) {
                    activeDocKey = "memory"
                }
            }
            savedSoul = nextSoul
            savedMemory = nextMemory
            topicNames = nextTopicNames
            savedTopics = nextSavedTopics
            draftTopicsVersion += 1
            loadedBotId = bid
            loadedRevision = rev
        }

        function openEditor() {
            syncFromSnapshot(true)
            open()
            // Re-read latest disk files in case SOUL.md / MEMORY.md / memory/*.md were edited externally.
            if (root.controller) root.controller.loadBot(root.liveBotId)
        }

        function saveDocs() {
            if (root.busyWrite || root.loadedRevision < 0 || !docsDirty || !root.controller) return
            const payload = {
                botId: loadedBotId || root.liveBotId,
                expectedRevision: root.loadedRevision
            }
            if (draftSoul !== savedSoul) payload.soul = draftSoul
            if (draftMemory !== savedMemory) payload.memory = draftMemory
            const topicPatches = []
            for (let i = 0; i < topicNames.length; i++) {
                const t = topicNames[i]
                const draftVal = draftTopics[t] !== undefined ? draftTopics[t] : (savedTopics[t] || "")
                if (draftVal !== (savedTopics[t] || "")) {
                    topicPatches.push({ topic: t, content: draftVal })
                }
            }
            if (topicPatches.length > 0) payload.memoryTopics = topicPatches
            if (payload.soul === undefined && payload.memory === undefined && !payload.memoryTopics) return
            root.controller.saveBot(payload)
        }

        function deleteActiveTopic() {
            if (root.busyWrite || root.loadedRevision < 0 || !activeTopicName || !root.controller) return
            const targetTopic = activeTopicName
            activeDocKey = "memory"
            root.controller.saveBot({
                botId: loadedBotId || root.liveBotId,
                expectedRevision: root.loadedRevision,
                memoryTopics: [{ topic: targetTopic, content: null }]
            })
        }

        function discardDocs() {
            draftSoul = savedSoul
            draftMemory = savedMemory
            draftTopics = Object.assign({}, savedTopics)
            draftTopicsVersion += 1
        }

        Connections {
            target: root.controller
            function onHostBotChanged() {
                if (botDocsPopup.visible || botDocsPopup.loadedRevision >= 0) {
                    botDocsPopup.syncFromSnapshot(false)
                }
            }
        }

        Shortcut {
            sequences: [StandardKey.Save]
            enabled: botDocsPopup.visible && botDocsPopup.docsDirty && !root.busyWrite
            onActivated: botDocsPopup.saveDocs()
        }

        background: Surface {
            anchors.fill: parent; anchors.margins: -16; margin: 16
            cornerRadius: Theme.radiusXl; shadowScale: 1; surface: Theme.surfaceBase; floatsOverModal: true
        }

        contentItem: ColumnLayout {
            readonly property int orbisSurfaceLevel: 0
            spacing: 14

            RowLayout {
                Layout.fillWidth: true
                spacing: 12

                OrbisBotAvatar {
                    Layout.preferredWidth: 40
                    Layout.preferredHeight: 40
                    avatarId: root.liveAvatarId
                    status: root.effectiveBotStatus(root.liveEnabled, root.snapshot.status, root.runningCount, root.needsYouCount)
                    showStatusDot: false
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    spacing: 2

                    Label {
                        objectName: "botDocsTitleLabel"
                        Layout.fillWidth: true
                        text: root.liveName + " 准则与记忆"
                        color: Theme.ink
                        font.pixelSize: Theme.title
                        font.weight: Font.DemiBold
                        elide: Text.ElideRight
                    }

                    Label {
                        objectName: "botDocsHomeDirLabel"
                        Layout.fillWidth: true
                        text: (root.liveIsDefault ? "主 Bot 独立目录  " : "项目 Bot 独立目录  ") + root.shortPath(botDocsPopup.homeDir)
                        color: Theme.inkMuted
                        font.family: Theme.monoFont
                        font.pixelSize: Theme.caption
                        elide: Text.ElideMiddle
                    }
                }

                ActionButton {
                    objectName: "openBotDocsHomeDirBtn"
                    text: "目录"
                    symbol: "folder"
                    compact: true
                    pill: true
                    implicitHeight: 36
                    font.pixelSize: Theme.caption
                    enabled: botDocsPopup.homeDir.length > 0 && root.controller !== null
                    onClicked: root.controller.openBotPath(botDocsPopup.homeDir)
                }

                ActionButton {
                    objectName: "openDocExternalBtn"
                    text: "外部打开"
                    symbol: "open_in_new"
                    compact: true
                    pill: true
                    implicitHeight: 36
                    font.pixelSize: Theme.caption
                    enabled: botDocsPopup.homeDir.length > 0 && root.controller !== null
                    onClicked: {
                        const fileName = botDocsPopup.activeDocKey === "soul"
                            ? "SOUL.md"
                            : (botDocsPopup.activeDocKey === "memory"
                                ? "MEMORY.md"
                                : "memory/" + botDocsPopup.activeTopicName + ".md")
                        root.controller.openBotPath(botDocsPopup.homeDir + "/" + fileName)
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                Flickable {
                    Layout.fillWidth: true
                    Layout.preferredHeight: 40
                    contentWidth: popupDocTabContainer.width
                    contentHeight: 40
                    clip: true
                    boundsBehavior: Flickable.StopAtBounds
                    flickableDirection: Flickable.HorizontalFlick

                    Item {
                        id: popupDocTabContainer
                        height: 40
                        width: popupDocTabRow.implicitWidth + 12
                        Surface {
                            anchors.fill: parent
                            anchors.margins: -6
                            margin: 6
                            cornerRadius: 20
                            inset: true
                            shadowScale: 0.4
                        }
                        RowLayout {
                            id: popupDocTabRow
                            anchors.centerIn: parent
                            spacing: 4
                            Repeater {
                                model: botDocsPopup.docTabModel()
                                delegate: AbstractButton {
                                    required property var modelData
                                    readonly property bool selected: botDocsPopup.activeDocKey === modelData.key
                                    objectName: "botDocTab_" + modelData.id
                                    implicitHeight: 32
                                    implicitWidth: Theme.capsuleWidth(32, popupDocPillRow.implicitWidth, false, modelData.dirty, 0, 6)
                                    padding: 0
                                    hoverEnabled: true
                                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                                    onClicked: botDocsPopup.activeDocKey = modelData.key
                                    background: Rectangle {
                                        radius: 16
                                        color: selected ? Theme.surfaceTop : (parent.hovered ? Qt.alpha(Theme.surfaceTop, 0.5) : "transparent")
                                    }
                                    contentItem: Item {
                                        Row {
                                            id: popupDocPillRow
                                            anchors.centerIn: parent
                                            anchors.horizontalCenterOffset: Theme.capsuleOpticalShift(32, false, modelData.dirty)
                                            spacing: 6
                                            Label {
                                                anchors.verticalCenter: parent.verticalCenter
                                                text: modelData.label
                                                color: selected ? Theme.accent : Theme.inkMuted
                                                font.pixelSize: Theme.label
                                                font.weight: selected ? Font.DemiBold : Font.Medium
                                            }
                                            Rectangle {
                                                visible: modelData.dirty
                                                anchors.verticalCenter: parent.verticalCenter
                                                width: 6
                                                height: 6
                                                radius: 3
                                                color: Theme.warning
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                Label {
                    text: (botDocsPopup.activeDocTab === 0
                        ? botDocsPopup.draftSoul.length
                        : (botDocsPopup.activeDocTab === 1
                            ? botDocsPopup.draftMemory.length
                            : botDocsPopup.activeTopicDraft.length)) + " 字符"
                    color: Theme.inkMuted
                    font.pixelSize: Theme.caption
                    font.features: ({ "tnum": 1 })
                }
            }

            StackLayout {
                Layout.fillWidth: true
                Layout.preferredHeight: 360
                currentIndex: botDocsPopup.activeDocTab

                ScrollView {
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    clip: true
                    background: Surface {
                        anchors.fill: parent
                        anchors.margins: -8
                        margin: 8
                        cornerRadius: Theme.radiusMd
                        inset: true
                        focused: popupSoulEditor.activeFocus
                    }
                    TextArea {
                        id: popupSoulEditor
                        objectName: "botSoulEditor"
                        text: botDocsPopup.draftSoul
                        onTextChanged: if (text !== botDocsPopup.draftSoul) botDocsPopup.draftSoul = text
                        wrapMode: TextArea.Wrap
                        selectByMouse: true
                        leftPadding: 18; rightPadding: 18; topPadding: 14; bottomPadding: 14
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        background: null
                        placeholderText: "SOUL.md"
                        placeholderTextColor: Theme.inkFaint
                    }
                }

                ScrollView {
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    clip: true
                    background: Surface {
                        anchors.fill: parent
                        anchors.margins: -8
                        margin: 8
                        cornerRadius: Theme.radiusMd
                        inset: true
                        focused: popupMemoryEditor.activeFocus
                    }
                    TextArea {
                        id: popupMemoryEditor
                        objectName: "botMemoryEditor"
                        text: botDocsPopup.draftMemory
                        onTextChanged: if (text !== botDocsPopup.draftMemory) botDocsPopup.draftMemory = text
                        wrapMode: TextArea.Wrap
                        selectByMouse: true
                        leftPadding: 18; rightPadding: 18; topPadding: 14; bottomPadding: 14
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        background: null
                        placeholderText: "MEMORY.md"
                        placeholderTextColor: Theme.inkFaint
                    }
                }

                ScrollView {
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    clip: true
                    background: Surface {
                        anchors.fill: parent
                        anchors.margins: -8
                        margin: 8
                        cornerRadius: Theme.radiusMd
                        inset: true
                        focused: popupTopicEditor.activeFocus
                    }
                    TextArea {
                        id: popupTopicEditor
                        objectName: "botTopicEditor"
                        text: botDocsPopup.activeTopicDraft
                        onTextChanged: {
                            if (botDocsPopup.activeTopicName && text !== botDocsPopup.activeTopicDraft) {
                                botDocsPopup.setTopicDraft(botDocsPopup.activeTopicName, text)
                            }
                        }
                        wrapMode: TextArea.Wrap
                        selectByMouse: true
                        leftPadding: 18; rightPadding: 18; topPadding: 14; bottomPadding: 14
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        background: null
                        placeholderText: botDocsPopup.activeTopicName ? ("memory/" + botDocsPopup.activeTopicName + ".md") : ""
                        placeholderTextColor: Theme.inkFaint
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                StatusLabel {
                    text: botDocsPopup.docsDirty ? "未保存" : "已同步"
                    color: botDocsPopup.docsDirty ? Theme.warning : Theme.inkMuted
                    dotColor: botDocsPopup.docsDirty ? Theme.warning : Theme.success
                    idle: !botDocsPopup.docsDirty
                    font.pixelSize: Theme.label
                }

                Item { Layout.fillWidth: true }

                ActionButton {
                    objectName: "deleteBotTopicBtn"
                    visible: botDocsPopup.activeDocTab === 2 && botDocsPopup.activeTopicName.length > 0
                    text: "删除专题"
                    danger: true
                    implicitHeight: 40
                    enabled: !root.busyWrite && root.loadedRevision >= 0
                    onClicked: botDocsPopup.deleteActiveTopic()
                }

                ActionButton {
                    objectName: "discardBotDocsBtn"
                    visible: botDocsPopup.docsDirty
                    text: "放弃更改"
                    implicitHeight: 40
                    enabled: !root.busyWrite
                    onClicked: botDocsPopup.discardDocs()
                }

                ActionButton {
                    objectName: "closeBotDocsBtn"
                    text: "关闭"
                    implicitHeight: 40
                    onClicked: botDocsPopup.close()
                }

                ActionButton {
                    objectName: "saveBotBtn"
                    text: "保存文档"
                    primary: true
                    implicitHeight: 40
                    enabled: !root.busyWrite && root.loadedRevision >= 0 && botDocsPopup.docsDirty
                    loading: root.busyWrite
                    onClicked: botDocsPopup.saveDocs()
                }
            }
        }
    }

    // ─── Per-Bot Behavior & Lifecycle Settings Popup ─────────────────────────
    Popup {
        id: botSettingsPopup
        objectName: "botSettingsPopup"
        parent: Overlay.overlay
        x: parent ? Math.round((parent.width - width) / 2) : 0
        y: parent ? Math.round((parent.height - height) / 2) : 0
        width: parent ? Math.min(parent.width - 56, 560) : 560
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.34) }

        property bool showCodexPermissionInfo: false
        property bool showDispatchPoolInfo: false
        property string expandedPoolAgent: ""

        onOpened: {
            if (root.controller && root.rawDispatchPoolAgents.some(a => !a.models || a.models.length === 0)) {
                root.requestRefreshDispatchPool()
            }
        }
        onClosed: {
            root.flushOptimisticDispatchPool()
            if (confirmEngineSwitchDialog.visible) confirmEngineSwitchDialog.close()
        }

        function addDirs(list) {
            settingsDirsEditor.addDirs(list)
        }

        function scrollToSchedules() {
            const maxY = Math.max(0, settingsScrollFlick.contentHeight - settingsScrollFlick.height)
            settingsScrollFlick.contentY = Math.max(0, Math.min(botSchedulesSectionRect.y, maxY))
        }

        function openToSchedules() {
            open()
            Qt.callLater(scrollToSchedules)
        }

        background: Surface {
            anchors.fill: parent; anchors.margins: -16; margin: 16
            cornerRadius: Theme.radiusXl; shadowScale: 1; surface: Theme.surfaceBase; floatsOverModal: true
        }

        contentItem: ColumnLayout {
            readonly property int orbisSurfaceLevel: 0
            spacing: 16

            RowLayout {
                Layout.fillWidth: true
                spacing: 12

                OrbisBotAvatar {
                    Layout.preferredWidth: 40
                    Layout.preferredHeight: 40
                    avatarId: root.liveAvatarId
                    status: root.effectiveBotStatus(root.liveEnabled, root.snapshot.status, root.runningCount, root.needsYouCount)
                    showStatusDot: false
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    spacing: 2

                    Label {
                        objectName: "botSettingsTitleLabel"
                        Layout.fillWidth: true
                        text: root.liveName + " 设置"
                        color: Theme.ink
                        font.pixelSize: Theme.title
                        font.weight: Font.DemiBold
                        elide: Text.ElideRight
                    }

                    Label {
                        Layout.fillWidth: true
                        text: root.shortPath(root.liveHomeDir)
                        color: Theme.inkMuted
                        font.family: Theme.monoFont
                        font.pixelSize: Theme.caption
                        elide: Text.ElideMiddle
                    }
                }

                ActionButton {
                    objectName: "openBotDirBtn"
                    text: "数据目录"
                    symbol: "folder"
                    compact: true
                    pill: true
                    implicitHeight: 34
                    font.pixelSize: Theme.caption
                    enabled: root.liveHomeDir.length > 0 && root.controller !== null
                    onClicked: root.controller.openBotPath(root.liveHomeDir)
                }
            }

            Flickable {
                id: settingsScrollFlick
                objectName: "botSettingsScrollFlick"
                Layout.fillWidth: true
                Layout.preferredHeight: Math.min(
                    settingsScrollCol.implicitHeight,
                    botSettingsPopup.parent ? Math.max(300, botSettingsPopup.parent.height - 220) : 520
                )
                contentWidth: width
                contentHeight: settingsScrollCol.implicitHeight
                clip: true
                boundsBehavior: Flickable.StopAtBounds
                ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }

                ColumnLayout {
                    id: settingsScrollCol
                    width: settingsScrollFlick.width
                    spacing: 14

                    // Group 1: Project Scope Directories
                    Rectangle {
                        Layout.fillWidth: true
                        implicitHeight: settingsDirsWrap.implicitHeight + 28
                        radius: Theme.radiusMd
                        color: Theme.surfaceLift

                        ColumnLayout {
                            id: settingsDirsWrap
                            readonly property int orbisSurfaceLevel: 1
                            anchors.fill: parent
                            anchors.margins: 14
                            spacing: 0

                            BotProjectDirsEditor {
                                id: settingsDirsEditor
                                objectName: "botSettingsDirsSection"
                                idPrefix: "settings"
                                selectedDirs: root.liveProjectDirs
                                allowUnrestricted: root.liveIsDefault
                                showSuggestions: false
                                controlsEnabled: !root.busyWrite && root.loadedRevision >= 0
                                onDirsEdited: function(nextDirs) {
                                    root.savePatch({ projectDirs: nextDirs })
                                }
                            }
                        }
                    }

                    // Group 2: Model & Thinking
                    Rectangle {
                        Layout.fillWidth: true
                        implicitHeight: modelGroupCol.implicitHeight + 28
                        radius: Theme.radiusMd
                        color: Theme.surfaceLift

                        ColumnLayout {
                            id: modelGroupCol
                            readonly property int orbisSurfaceLevel: 1
                            anchors.fill: parent
                            anchors.margins: 14
                            spacing: 12

                            Label {
                                text: "推理配置"
                                color: Theme.inkMuted
                                font.pixelSize: Theme.label
                                font.weight: Font.DemiBold
                            }

                            BotEnginePicker {
                                idPrefix: "botSettings"
                                selectedEngineKind: root.liveEngineKind
                                controlsEnabled: !root.busyWrite && root.loadedRevision >= 0
                                titleColor: Theme.ink
                                titleWeight: Font.Medium
                                onEngineSelected: function(kind) {
                                    if (!kind || kind === root.liveEngineKind) return
                                    confirmEngineSwitchDialog.pendingEngineKind = kind
                                    confirmEngineSwitchDialog.open()
                                }
                            }

                            RowLayout {
                                visible: root.isOrbisEngine
                                Layout.fillWidth: true
                                spacing: 12

                                Label {
                                    text: "模型"
                                    color: Theme.ink
                                    font.pixelSize: Theme.body
                                    font.weight: Font.Medium
                                }

                                AbstractButton {
                                    id: botSettingsModelBtn
                                    objectName: "botSettingsModelBtn"
                                    Layout.fillWidth: true
                                    implicitHeight: 40
                                    topPadding: 0
                                    bottomPadding: 0
                                    leftPadding: 14
                                    rightPadding: 10
                                    hoverEnabled: true
                                    enabled: !root.busyWrite && root.loadedRevision >= 0
                                    HoverHandler { cursorShape: botSettingsModelBtn.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                    onClicked: modelPickerPopup.open()
                                    background: Surface {
                                        anchors.fill: parent; anchors.margins: -6; margin: 6
                                        cornerRadius: Theme.radiusSm; inset: botSettingsModelBtn.down
                                        hovered: botSettingsModelBtn.hovered
                                        focused: botSettingsModelBtn.activeFocus
                                        disabled: !botSettingsModelBtn.enabled
                                        shadowScale: 0.4
                                    }
                                    contentItem: RowLayout {
                                        spacing: 6
                                        Label {
                                            Layout.fillWidth: true
                                            Layout.minimumWidth: 0
                                            text: root.currentModelSummary()
                                            color: !root.liveModelReady ? Theme.warning : Theme.ink
                                            font.pixelSize: Theme.label
                                            font.weight: Font.Medium
                                            elide: Text.ElideRight
                                        }
                                        SymbolIcon {
                                            name: "keyboard_arrow_down"
                                            color: Theme.inkMuted
                                            Layout.preferredWidth: 16
                                            Layout.preferredHeight: 16
                                        }
                                    }
                                }
                            }

                            ColumnLayout {
                                Layout.fillWidth: true
                                visible: root.isOrbisEngine && root.supportedThinkingLevels.length > 0
                                spacing: 8

                                Label {
                                    text: "思考深度"
                                    color: Theme.ink
                                    font.pixelSize: Theme.label
                                    font.weight: Font.Medium
                                }

                                Flow {
                                    Layout.fillWidth: true
                                    spacing: 8
                                    Repeater {
                                        model: root.supportedThinkingLevels
                                        delegate: AbstractButton {
                                            id: thinkChoiceBtn
                                            required property string modelData
                                            readonly property bool selected: root.liveThinkingLevel === modelData
                                            objectName: "botThinkingBtn_" + modelData
                                            Accessible.name: root.thinkingLabel(modelData) + " (" + modelData + ")"
                                            ToolTip.text: modelData
                                            ToolTip.visible: hovered
                                            implicitHeight: 34
                                            implicitWidth: Theme.capsuleWidth(34, thinkLbl.implicitWidth, false, false, 0, 0)
                                            padding: 0
                                            hoverEnabled: true
                                            enabled: root.supportedThinkingLevels.length > 1 && !root.busyWrite && root.loadedRevision >= 0
                                            HoverHandler { cursorShape: thinkChoiceBtn.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                            onClicked: if (!selected) root.savePatch({ thinkingLevel: modelData })
                                            background: Surface {
                                                anchors.fill: parent; anchors.margins: -6; margin: 6
                                                cornerRadius: 17
                                                inset: thinkChoiceBtn.selected || thinkChoiceBtn.down
                                                hovered: thinkChoiceBtn.hovered
                                                focused: thinkChoiceBtn.activeFocus
                                                disabled: !thinkChoiceBtn.enabled
                                                shadowScale: 0.4
                                            }
                                            contentItem: Label {
                                                id: thinkLbl
                                                horizontalAlignment: Text.AlignHCenter
                                                verticalAlignment: Text.AlignVCenter
                                                text: root.thinkingLabel(modelData)
                                                color: !thinkChoiceBtn.enabled ? Theme.inkFaint : (thinkChoiceBtn.selected ? Theme.accent : Theme.inkMuted)
                                                font.pixelSize: Theme.caption
                                                font.weight: thinkChoiceBtn.selected ? Font.DemiBold : Font.Medium
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Group 2.5: Dispatchable Agent & Model Pool (ADR-0119)
                    Rectangle {
                        objectName: "botDispatchPoolSection"
                        visible: root.dispatchPoolAgents.length > 0
                        Layout.fillWidth: true
                        implicitHeight: dispatchPoolCol.implicitHeight + 28
                        radius: Theme.radiusMd
                        color: Theme.surfaceLift
                        clip: true
                        Behavior on implicitHeight {
                            enabled: Theme.motionEnabled && botSettingsPopup.opened
                            NumberAnimation { duration: Theme.durCollapse; easing.type: Easing.OutCubic }
                        }

                        ColumnLayout {
                            id: dispatchPoolCol
                            readonly property int orbisSurfaceLevel: 1
                            anchors.left: parent.left
                            anchors.right: parent.right
                            anchors.top: parent.top
                            anchors.margins: 14
                            spacing: 10

                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 6
                                Label {
                                    text: "可调度 Agent 与模型"
                                    color: Theme.ink
                                    font.pixelSize: Theme.body
                                    font.weight: Font.DemiBold
                                    Layout.fillWidth: true
                                }
                                AbstractButton {
                                    id: refreshPoolBtn
                                    objectName: "refreshBotDispatchPoolBtn"
                                    implicitWidth: 28
                                    implicitHeight: 28
                                    padding: 0
                                    hoverEnabled: true
                                    enabled: !root.refreshingDispatchPool && root.controller !== null && root.controller.bridgeReady
                                    Accessible.name: "刷新可调度模型列表"
                                    ToolTip.visible: hovered
                                    ToolTip.delay: 300
                                    ToolTip.text: root.refreshingDispatchPool ? "正在读取模型…" : "刷新模型列表"
                                    HoverHandler { cursorShape: refreshPoolBtn.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                                    onClicked: root.requestRefreshDispatchPool()
                                    background: Rectangle {
                                        radius: 14
                                        color: root.refreshingDispatchPool ? Theme.accentSoft : (refreshPoolBtn.hovered ? Theme.surfaceTop : "transparent")
                                        Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                                    }
                                    contentItem: Item {
                                        SymbolIcon {
                                            id: refreshPoolGlyph
                                            anchors.centerIn: parent
                                            name: "refresh"
                                            color: root.refreshingDispatchPool ? Theme.accent : Theme.inkMuted
                                            width: 15
                                            height: 15
                                            NumberAnimation {
                                                target: refreshPoolGlyph
                                                property: "rotation"
                                                running: root.refreshingDispatchPool && Theme.motionEnabled
                                                from: 0
                                                to: 360
                                                duration: Theme.durLoop
                                                loops: Animation.Infinite
                                                onStopped: refreshPoolGlyph.rotation = 0
                                            }
                                        }
                                    }
                                }
                                AbstractButton {
                                    id: poolInfoBtn
                                    implicitWidth: 28
                                    implicitHeight: 28
                                    padding: 0
                                    hoverEnabled: true
                                    Accessible.name: "可调度池说明"
                                    ToolTip.visible: hovered
                                    ToolTip.delay: 300
                                    ToolTip.text: "查看说明"
                                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                                    onClicked: botSettingsPopup.showDispatchPoolInfo = !botSettingsPopup.showDispatchPoolInfo
                                    background: Rectangle {
                                        radius: 14
                                        color: botSettingsPopup.showDispatchPoolInfo ? Theme.accentSoft : (poolInfoBtn.hovered ? Theme.surfaceTop : "transparent")
                                        Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                                    }
                                    contentItem: Item {
                                        SymbolIcon {
                                            anchors.centerIn: parent
                                            name: "info"
                                            color: botSettingsPopup.showDispatchPoolInfo ? Theme.accent : Theme.inkMuted
                                            width: 16
                                            height: 16
                                        }
                                    }
                                }
                            }

                            Item {
                                id: poolInfoReveal
                                Layout.fillWidth: true
                                implicitHeight: botSettingsPopup.showDispatchPoolInfo ? poolInfoLabel.implicitHeight : 0
                                visible: implicitHeight > 0.5 || botSettingsPopup.showDispatchPoolInfo
                                clip: true
                                opacity: botSettingsPopup.showDispatchPoolInfo ? 1.0 : 0.0
                                Behavior on implicitHeight {
                                    enabled: Theme.motionEnabled
                                    NumberAnimation { duration: Theme.durCollapse; easing.type: Easing.OutCubic }
                                }
                                Behavior on opacity {
                                    enabled: Theme.motionEnabled
                                    NumberAnimation { duration: botSettingsPopup.showDispatchPoolInfo ? Theme.durFadeIn : Theme.durFadeOut; easing.type: Easing.OutCubic }
                                }
                                Label {
                                    id: poolInfoLabel
                                    width: parent.width
                                    text: "勾选允许此 Bot 派工调度的编码 Agent 与模型；未启用的不会暴露给 Bot。跨任务选型偏好可在 MEMORY.md 中记录。"
                                    color: Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                    wrapMode: Text.WordWrap
                                }
                            }

                            Repeater {
                                model: root.dispatchPoolAgents
                                delegate: ColumnLayout {
                                    id: poolAgentBlock
                                    required property var modelData
                                    readonly property string kind: String(modelData.agentKind || "")
                                    readonly property bool agentEnabled: modelData.enabled !== false
                                    readonly property var agentModels: modelData.models || []
                                    readonly property bool expanded: agentEnabled && botSettingsPopup.expandedPoolAgent === kind && agentModels.length > 0
                                    Layout.fillWidth: true
                                    spacing: 0

                                    RowLayout {
                                        Layout.fillWidth: true
                                        spacing: 10

                                        AgentMark {
                                            Layout.preferredWidth: 18
                                            Layout.preferredHeight: 18
                                            kind: poolAgentBlock.kind
                                            opacity: poolAgentBlock.agentEnabled ? 1.0 : 0.45
                                            Behavior on opacity { enabled: Theme.motionEnabled; NumberAnimation { duration: Theme.durState } }
                                        }

                                        ColumnLayout {
                                            Layout.fillWidth: true
                                            Layout.minimumWidth: 0
                                            spacing: 1
                                            Label {
                                                Layout.fillWidth: true
                                                text: root.agentDisplayName(poolAgentBlock.kind)
                                                color: poolAgentBlock.agentEnabled ? Theme.ink : Theme.inkMuted
                                                font.pixelSize: Theme.label
                                                font.weight: Font.Medium
                                                elide: Text.ElideRight
                                                Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                                            }
                                            Label {
                                                Layout.fillWidth: true
                                                text: root.dispatchPoolAgentModelSummary(poolAgentBlock.modelData)
                                                color: Theme.inkMuted
                                                font.pixelSize: Theme.caption
                                                elide: Text.ElideRight
                                            }
                                        }

                                        AbstractButton {
                                            id: expandModelsBtn
                                            objectName: "expandBotPoolModels_" + poolAgentBlock.kind
                                            visible: poolAgentBlock.agentEnabled && poolAgentBlock.agentModels.length > 0
                                            implicitHeight: 28
                                            implicitWidth: Theme.capsuleWidth(28, expandModelsLbl.implicitWidth, false, false, 0, 0)
                                            padding: 0
                                            hoverEnabled: true
                                            HoverHandler { cursorShape: Qt.PointingHandCursor }
                                            onClicked: {
                                                botSettingsPopup.expandedPoolAgent = poolAgentBlock.expanded ? "" : poolAgentBlock.kind
                                            }
                                            background: Surface {
                                                anchors.fill: parent; anchors.margins: -5; margin: 5
                                                cornerRadius: 14
                                                inset: poolAgentBlock.expanded || expandModelsBtn.down
                                                hovered: expandModelsBtn.hovered
                                                focused: expandModelsBtn.activeFocus
                                                shadowScale: 0.35
                                            }
                                            contentItem: Label {
                                                id: expandModelsLbl
                                                horizontalAlignment: Text.AlignHCenter
                                                verticalAlignment: Text.AlignVCenter
                                                text: poolAgentBlock.expanded ? "收起" : "模型"
                                                color: poolAgentBlock.expanded ? Theme.accent : Theme.inkMuted
                                                font.pixelSize: Theme.caption
                                                font.weight: poolAgentBlock.expanded ? Font.DemiBold : Font.Medium
                                                Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                                            }
                                        }

                                        AgentLatch {
                                            objectName: "toggleBotPoolAgent_" + poolAgentBlock.kind
                                            powered: poolAgentBlock.agentEnabled
                                            enabled: root.poolControlsReady
                                            Accessible.name: root.agentDisplayName(poolAgentBlock.kind)
                                            onClicked: root.toggleDispatchPoolAgent(poolAgentBlock.kind)
                                        }
                                    }

                                    Item {
                                        id: poolModelsReveal
                                        readonly property real targetHeight: poolModelsFlow.implicitHeight + 14
                                        Layout.fillWidth: true
                                        implicitHeight: poolAgentBlock.expanded ? targetHeight : 0
                                        visible: implicitHeight > 0.5 || poolAgentBlock.expanded
                                        clip: implicitHeight < targetHeight - 0.5
                                        opacity: poolAgentBlock.expanded ? 1.0 : 0.0
                                        Behavior on implicitHeight {
                                            enabled: Theme.motionEnabled
                                            NumberAnimation { duration: Theme.durCollapse; easing.type: Easing.OutCubic }
                                        }
                                        Behavior on opacity {
                                            enabled: Theme.motionEnabled
                                            NumberAnimation { duration: poolAgentBlock.expanded ? Theme.durFadeIn : Theme.durFadeOut; easing.type: Easing.OutCubic }
                                        }

                                        Flow {
                                            id: poolModelsFlow
                                            x: 28
                                            y: 8
                                            width: Math.max(0, parent.width - 28)
                                            spacing: 8

                                            AbstractButton {
                                                id: allModelsChip
                                                visible: root.hasDispatchPoolModelFilter(poolAgentBlock.kind)
                                                implicitHeight: 28
                                                implicitWidth: Theme.capsuleWidth(28, allModelsLbl.implicitWidth, false, false, 0, 0)
                                                padding: 0
                                                enabled: root.poolControlsReady
                                                hoverEnabled: true
                                                HoverHandler { cursorShape: Qt.PointingHandCursor }
                                                onClicked: root.resetDispatchPoolAgentModels(poolAgentBlock.kind)
                                                background: Surface {
                                                    anchors.fill: parent; anchors.margins: -5; margin: 5
                                                    cornerRadius: 14
                                                    inset: allModelsChip.down
                                                    hovered: allModelsChip.hovered
                                                    focused: allModelsChip.activeFocus
                                                    disabled: !allModelsChip.enabled
                                                    shadowScale: 0.35
                                                }
                                                contentItem: Label {
                                                    id: allModelsLbl
                                                    horizontalAlignment: Text.AlignHCenter
                                                    verticalAlignment: Text.AlignVCenter
                                                    text: "全选"
                                                    color: Theme.inkMuted
                                                    font.pixelSize: Theme.caption
                                                    font.weight: Font.Medium
                                                }
                                            }

                                            Repeater {
                                                model: poolAgentBlock.agentModels
                                                delegate: AbstractButton {
                                                    id: poolModelChip
                                                    required property var modelData
                                                    readonly property string mid: String(modelData.id || "")
                                                    readonly property bool allowed: root.isDispatchPoolModelAllowed(poolAgentBlock.kind, mid)
                                                    objectName: "botPoolModelChip_" + poolAgentBlock.kind + "_" + mid
                                                    implicitHeight: 28
                                                    implicitWidth: Theme.capsuleWidth(28, poolModelChipLbl.implicitWidth, false, false, 0, 0)
                                                    padding: 0
                                                    enabled: root.poolControlsReady
                                                    hoverEnabled: true
                                                    ToolTip.visible: hovered
                                                    ToolTip.delay: 300
                                                    ToolTip.text: mid + (modelData.family ? (" · " + modelData.family) : "")
                                                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                                                    onClicked: root.toggleDispatchPoolModel(poolAgentBlock.modelData, mid)
                                                    background: Surface {
                                                        anchors.fill: parent; anchors.margins: -5; margin: 5
                                                        cornerRadius: 14
                                                        inset: poolModelChip.allowed || poolModelChip.down
                                                        hovered: poolModelChip.hovered
                                                        focused: poolModelChip.activeFocus
                                                        disabled: !poolModelChip.enabled
                                                        shadowScale: 0.35
                                                    }
                                                    contentItem: Label {
                                                        id: poolModelChipLbl
                                                        horizontalAlignment: Text.AlignHCenter
                                                        verticalAlignment: Text.AlignVCenter
                                                        text: String(poolModelChip.modelData.label || poolModelChip.mid)
                                                        color: !poolModelChip.enabled ? Theme.inkFaint : (poolModelChip.allowed ? Theme.accent : Theme.inkMuted)
                                                        font.pixelSize: Theme.caption
                                                        font.weight: poolModelChip.allowed ? Font.DemiBold : Font.Medium
                                                        Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }

                            RowLayout {
                                visible: root.dispatchPoolDefaultOptions.length > 1
                                Layout.fillWidth: true
                                spacing: 10
                                Label {
                                    Layout.fillWidth: true
                                    text: "默认工人"
                                    color: Theme.ink
                                    font.pixelSize: Theme.label
                                }
                                ComboBox {
                                    id: defaultPoolWorkerCombo
                                    objectName: "botPoolDefaultWorkerCombo"
                                    Layout.preferredWidth: 210
                                    implicitHeight: 38
                                    Accessible.name: "默认工人"
                                    enabled: root.poolControlsReady
                                    model: root.dispatchPoolDefaultOptions
                                    textRole: "label"
                                    valueRole: "value"
                                    currentIndex: {
                                        const cur = (root.dispatchPoolConfig && root.dispatchPoolConfig.defaultWorker && root.dispatchPoolConfig.defaultWorker.agentKind)
                                            ? String(root.dispatchPoolConfig.defaultWorker.agentKind)
                                            : ""
                                        const opts = root.dispatchPoolDefaultOptions
                                        for (let i = 0; i < opts.length; ++i) {
                                            if (opts[i].value === cur) return i
                                        }
                                        return 0
                                    }
                                    onActivated: function(index) {
                                        root.setDispatchPoolDefaultAgent(model[index].value)
                                    }
                                    background: Surface {
                                        anchors.fill: parent; anchors.margins: -6; margin: 6
                                        cornerRadius: Theme.radiusSm; inset: defaultPoolWorkerCombo.down || defaultPoolWorkerCombo.popup.visible
                                        hovered: defaultPoolWorkerCombo.hovered
                                        focused: defaultPoolWorkerCombo.activeFocus
                                        disabled: !defaultPoolWorkerCombo.enabled
                                        shadowScale: 0.4
                                    }
                                    contentItem: Label {
                                        leftPadding: 12
                                        rightPadding: 28
                                        verticalAlignment: Text.AlignVCenter
                                        text: defaultPoolWorkerCombo.displayText
                                        color: defaultPoolWorkerCombo.enabled ? Theme.ink : Theme.inkFaint
                                        font.pixelSize: Theme.caption
                                        elide: Text.ElideRight
                                    }
                                    indicator: SymbolIcon {
                                        x: defaultPoolWorkerCombo.width - width - 10
                                        y: (defaultPoolWorkerCombo.height - height) / 2
                                        width: 16; height: 16
                                        name: "keyboard_arrow_down"
                                        color: defaultPoolWorkerCombo.enabled ? Theme.inkMuted : Theme.inkFaint
                                    }
                                }
                            }
                        }
                    }

                    // Group 3: Codex Worker Permissions (with progressive info disclosure)
                    Rectangle {
                        objectName: "botCodexWorkerPermissions"
                        visible: root.workerPermissionSettings.length > 0
                        Layout.fillWidth: true
                        implicitHeight: codexPermCol.implicitHeight + 28
                        radius: Theme.radiusMd
                        color: Theme.surfaceLift

                        ColumnLayout {
                            id: codexPermCol
                            readonly property int orbisSurfaceLevel: 1
                            anchors.fill: parent
                            anchors.margins: 14
                            spacing: 10

                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 8
                                Label {
                                    text: "Codex 子会话权限"
                                    color: Theme.ink
                                    font.pixelSize: Theme.body
                                    font.weight: Font.DemiBold
                                    Layout.fillWidth: true
                                }
                                AbstractButton {
                                    id: permInfoBtn
                                    implicitWidth: 28
                                    implicitHeight: 28
                                    padding: 0
                                    hoverEnabled: true
                                    Accessible.name: "Codex 子会话权限说明"
                                    ToolTip.visible: hovered
                                    ToolTip.delay: 300
                                    ToolTip.text: "查看说明"
                                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                                    onClicked: botSettingsPopup.showCodexPermissionInfo = !botSettingsPopup.showCodexPermissionInfo
                                    background: Rectangle {
                                        radius: 14
                                        color: botSettingsPopup.showCodexPermissionInfo ? Theme.accentSoft : (permInfoBtn.hovered ? Theme.surfaceTop : "transparent")
                                    }
                                    contentItem: Item {
                                        SymbolIcon {
                                            anchors.centerIn: parent
                                            name: "info"
                                            color: botSettingsPopup.showCodexPermissionInfo ? Theme.accent : Theme.inkMuted
                                            width: 16
                                            height: 16
                                        }
                                    }
                                }
                            }

                            Label {
                                visible: botSettingsPopup.showCodexPermissionInfo
                                Layout.fillWidth: true
                                text: "新建可写 Codex 任务和协作节点默认请求完全访问，不改变审批策略。生效后可联网，文件读写不受工作区限制，仍受电脑账户权限约束。可改选工作区可写、只读或跟随原生默认。"
                                color: Theme.inkMuted
                                font.pixelSize: Theme.caption
                                wrapMode: Text.WordWrap
                            }

                            Repeater {
                                model: root.workerPermissionSettings
                                delegate: RowLayout {
                                    id: permissionRow
                                    required property var modelData
                                    Layout.fillWidth: true
                                    spacing: 10
                                    Label {
                                        Layout.fillWidth: true
                                        text: permissionRow.modelData.label
                                        color: Theme.ink
                                        font.pixelSize: Theme.label
                                        wrapMode: Text.WordWrap
                                    }
                                    ComboBox {
                                        id: permCombo
                                        objectName: "botCodexPermission-" + permissionRow.modelData.id
                                        Layout.preferredWidth: 210
                                        implicitHeight: 38
                                        Accessible.name: permissionRow.modelData.label
                                        enabled: !root.busyWrite && root.loadedRevision >= 0 && !permissionRow.modelData.disabledReason
                                        model: permissionRow.modelData.options
                                        textRole: "label"
                                        valueRole: "value"
                                        currentIndex: {
                                            const options = permissionRow.modelData.options
                                            for (let i = 0; i < options.length; ++i) {
                                                if (options[i].value === permissionRow.modelData.currentValue) return i
                                            }
                                            return -1
                                        }
                                        ToolTip.visible: hovered && ToolTip.text.length > 0
                                        ToolTip.text: permissionRow.modelData.disabledReason || (currentIndex >= 0 ? model[currentIndex].description || "" : "")
                                        onActivated: function(index) {
                                            root.saveWorkerPermission(permissionRow.modelData.id, model[index].value)
                                        }
                                        background: Surface {
                                            anchors.fill: parent; anchors.margins: -6; margin: 6
                                            cornerRadius: Theme.radiusSm; inset: permCombo.down || permCombo.popup.visible
                                            hovered: permCombo.hovered
                                            focused: permCombo.activeFocus
                                            disabled: !permCombo.enabled
                                            shadowScale: 0.4
                                        }
                                        contentItem: Label {
                                            leftPadding: 12
                                            rightPadding: 28
                                            verticalAlignment: Text.AlignVCenter
                                            text: permCombo.displayText
                                            color: permCombo.enabled ? Theme.ink : Theme.inkFaint
                                            font.pixelSize: Theme.caption
                                            elide: Text.ElideRight
                                        }
                                        indicator: SymbolIcon {
                                            x: permCombo.width - width - 10
                                            y: (permCombo.height - height) / 2
                                            width: 16; height: 16
                                            name: "keyboard_arrow_down"
                                            color: permCombo.enabled ? Theme.inkMuted : Theme.inkFaint
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Group 4: Automation & Approvals
                    Rectangle {
                        Layout.fillWidth: true
                        implicitHeight: autoGroupCol.implicitHeight + 28
                        radius: Theme.radiusMd
                        color: Theme.surfaceLift

                        ColumnLayout {
                            id: autoGroupCol
                            readonly property int orbisSurfaceLevel: 1
                            anchors.fill: parent
                            anchors.margins: 14
                            spacing: 14

                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 14

                                ColumnLayout {
                                    Layout.fillWidth: true
                                    spacing: 2
                                    Label {
                                        text: "低风险自动审批"
                                        color: Theme.ink
                                        font.pixelSize: Theme.body
                                        font.weight: Font.Medium
                                    }
                                    Label {
                                        Layout.fillWidth: true
                                        text: "自动放行只读与工作树内低风险工具调用"
                                        color: Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        wrapMode: Text.WordWrap
                                    }
                                }

                                AgentLatch {
                                    objectName: "toggleBotDelegationBtn"
                                    powered: root.liveDelegation
                                    enabled: !root.busyWrite && root.loadedRevision >= 0
                                    Accessible.name: "低风险自动审批"
                                    onClicked: root.savePatch({ allowApprovalDelegation: !root.liveDelegation })
                                }
                            }

                            ColumnLayout {
                                Layout.fillWidth: true
                                spacing: 10

                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 14

                                    ColumnLayout {
                                        Layout.fillWidth: true
                                        spacing: 2
                                        Label {
                                            text: "定时巡检"
                                            color: Theme.ink
                                            font.pixelSize: Theme.body
                                            font.weight: Font.Medium
                                        }
                                        Label {
                                            Layout.fillWidth: true
                                            text: "按固定间隔检查关联工作区与待处理任务"
                                            color: Theme.inkMuted
                                            font.pixelSize: Theme.caption
                                            wrapMode: Text.WordWrap
                                        }
                                    }

                                    AgentLatch {
                                        objectName: "toggleBotLookAroundBtn"
                                        powered: root.liveLookAroundEnabled
                                        enabled: !root.busyWrite && root.loadedRevision >= 0
                                        Accessible.name: "定时巡检"
                                        onClicked: root.savePatch({ lookAroundEnabled: !root.liveLookAroundEnabled })
                                    }
                                }

                                RowLayout {
                                    visible: root.liveLookAroundEnabled
                                    Layout.fillWidth: true
                                    spacing: 8

                                    Label {
                                        text: "巡检间隔"
                                        color: Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        font.weight: Font.Medium
                                    }

                                    Item { Layout.fillWidth: true }

                                    Item {
                                        Layout.preferredHeight: 38
                                        Layout.preferredWidth: botLookIntervalRow.implicitWidth + 12
                                        Surface {
                                            anchors.fill: parent; anchors.margins: -6; margin: 6
                                            cornerRadius: 19; inset: true; shadowScale: 0.4
                                        }
                                        RowLayout {
                                            id: botLookIntervalRow
                                            anchors.centerIn: parent
                                            spacing: 4
                                            Repeater {
                                                model: [
                                                    { mins: 60, label: "1 小时" },
                                                    { mins: 120, label: "2 小时" },
                                                    { mins: 240, label: "4 小时" }
                                                ]
                                                delegate: AbstractButton {
                                                    required property var modelData
                                                    readonly property bool selected: root.liveLookAroundInterval === modelData.mins
                                                    objectName: "botLookInterval_" + modelData.mins
                                                    implicitHeight: 30
                                                    implicitWidth: Theme.capsuleWidth(30, botIvLbl.implicitWidth, false, false, 0, 0)
                                                    padding: 0
                                                    enabled: !root.busyWrite && root.loadedRevision >= 0
                                                    hoverEnabled: true
                                                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                                                    onClicked: if (!selected) root.savePatch({ lookAroundIntervalMinutes: modelData.mins })
                                                    background: Rectangle {
                                                        radius: 15
                                                        color: selected ? Theme.surfaceTop : (parent.hovered ? Qt.alpha(Theme.surfaceTop, 0.5) : "transparent")
                                                    }
                                                    contentItem: Label {
                                                        id: botIvLbl
                                                        horizontalAlignment: Text.AlignHCenter
                                                        verticalAlignment: Text.AlignVCenter
                                                        text: modelData.label
                                                        color: selected ? Theme.accent : Theme.inkMuted
                                                        font.pixelSize: Theme.caption
                                                        font.weight: selected ? Font.DemiBold : Font.Normal
                                                        font.features: ({ "tnum": 1 })
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Group 5: Scheduled Tasks — Porcelain Chronometer Console (ADR-0118 / ADR-0070)
                    Rectangle {
                        id: botSchedulesSectionRect
                        objectName: "botSchedulesSection"
                        property string scheduleFilter: "all"
                        readonly property var nextUpcomingSchedule: {
                            let best = null
                            for (let i = 0; i < root.liveSchedules.length; ++i) {
                                const s = root.liveSchedules[i]
                                if (!s || s.enabled !== true || !s.nextRunAt || Number(s.nextRunAt) <= 0) continue
                                if (!best || Number(s.nextRunAt) < Number(best.nextRunAt)) best = s
                            }
                            return best
                        }
                        readonly property var filteredSchedules: {
                            const out = []
                            for (let i = 0; i < root.liveSchedules.length; ++i) {
                                const s = root.liveSchedules[i]
                                if (!s) continue
                                if (scheduleFilter === "active" && s.enabled !== true) continue
                                if (scheduleFilter === "paused" && s.enabled === true) continue
                                out.push(s)
                            }
                            return out
                        }
                        function scheduleClockText(s) {
                            if (!s) return "--:--"
                            const kind = String(s.triggerKind || "recurring")
                            const preset = String(s.preset || "")
                            if (kind === "once" || preset === "once") {
                                if (s.onceAt && Number(s.onceAt) > 0) {
                                    const d = new Date(Number(s.onceAt))
                                    return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0")
                                }
                                return "单次"
                            }
                            if (preset === "hourly") {
                                return ":" + String(s.minute !== undefined && s.minute !== null ? Number(s.minute) : 0).padStart(2, "0")
                            }
                            if (s.hour !== undefined && s.hour !== null && s.minute !== undefined && s.minute !== null) {
                                return String(Number(s.hour)).padStart(2, "0") + ":" + String(Number(s.minute)).padStart(2, "0")
                            }
                            return "CRON"
                        }
                        function scheduleCadenceShort(s) {
                            if (!s) return ""
                            const kind = String(s.triggerKind || "recurring")
                            const preset = String(s.preset || "")
                            if (kind === "once" || preset === "once") return "单次"
                            if (preset === "hourly") return "每小时"
                            if (preset === "daily") return "每天"
                            if (preset === "weekdays") return "工作日"
                            if (preset === "weekly") {
                                const names = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
                                const d = Number(s.dayOfWeek || 0)
                                return "每" + (names[d >= 0 && d <= 6 ? d : 1])
                            }
                            return "Cron"
                        }
                        function isDayActiveForSchedule(s, dayIdx) {
                            if (!s) return false
                            const preset = String(s.preset || "")
                            if (preset === "daily" || preset === "hourly") return true
                            if (preset === "weekdays") return dayIdx >= 1 && dayIdx <= 5
                            if (preset === "weekly") return Number(s.dayOfWeek || 0) === dayIdx
                            return false
                        }
                        function scheduleModeLabel(s) {
                            const ak = s && s.actionKind ? String(s.actionKind) : "foreman"
                            if (ak === "worker") return "直派工人"
                            if (ak === "command") return "脚本命令"
                            return "唤醒总管"
                        }
                        Layout.fillWidth: true
                        implicitHeight: schedulesGroupCol.implicitHeight + 28
                        radius: Theme.radiusMd
                        color: Theme.surfaceLift

                        ColumnLayout {
                            id: schedulesGroupCol
                            readonly property int orbisSurfaceLevel: 1
                            anchors.fill: parent
                            anchors.margins: 14
                            spacing: 12

                            // Header Row
                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 8

                                Label {
                                    text: "定时任务"
                                    color: Theme.ink
                                    font.pixelSize: Theme.body
                                    font.weight: Font.DemiBold
                                }

                                Rectangle {
                                    objectName: "botSchedulesActiveBadge"
                                    visible: root.liveSchedules.length > 0
                                    implicitHeight: 22
                                    implicitWidth: Theme.capsuleWidth(22, activeSchedBadgeLbl.implicitWidth, false, false, 0, 0)
                                    radius: 11
                                    color: root.activeSchedulesCount > 0
                                        ? Qt.alpha(Theme.accent, Theme.dark ? 0.22 : 0.12)
                                        : Theme.surfaceBase

                                    Label {
                                        id: activeSchedBadgeLbl
                                        anchors.centerIn: parent
                                        text: root.activeSchedulesCount + " 项启用"
                                        color: root.activeSchedulesCount > 0 ? Theme.accent : Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        font.weight: Font.DemiBold
                                        font.features: ({ "tnum": 1 })
                                    }
                                }

                                Item { Layout.fillWidth: true }

                                ActionButton {
                                    objectName: "botNewScheduleButton"
                                    text: "新建定时任务"
                                    symbol: "add"
                                    primary: true
                                    compact: true
                                    pill: true
                                    implicitHeight: 32
                                    font.pixelSize: Theme.caption
                                    enabled: !root.busyWrite && root.loadedRevision >= 0 && root.liveSchedules.length < 32
                                    onClicked: botScheduleEditorModal.openForCreate()
                                }
                            }

                            // Next-Up Spotlight Well (Recessed Porcelain)
                            Item {
                                objectName: "botSchedulesNextUpBanner"
                                visible: botSchedulesSectionRect.nextUpcomingSchedule !== null
                                Layout.fillWidth: true
                                implicitHeight: 38

                                Surface {
                                    anchors.fill: parent; anchors.margins: -4; margin: 4
                                    cornerRadius: Theme.concentricRadius(Theme.radiusMd, 14)
                                    inset: true; shadowScale: 0.35
                                }

                                RowLayout {
                                    anchors.fill: parent
                                    anchors.leftMargin: 12
                                    anchors.rightMargin: 12
                                    spacing: 8

                                    Rectangle {
                                        width: 7; height: 7; radius: 3.5
                                        color: Theme.accent
                                    }

                                    Label {
                                        text: "即将运行"
                                        color: Theme.accent
                                        font.pixelSize: Theme.caption
                                        font.weight: Font.DemiBold
                                    }

                                    Label {
                                        Layout.fillWidth: true
                                        Layout.minimumWidth: 0
                                        text: botSchedulesSectionRect.nextUpcomingSchedule
                                            ? String(botSchedulesSectionRect.nextUpcomingSchedule.name || "")
                                            : ""
                                        color: Theme.ink
                                        font.pixelSize: Theme.caption
                                        font.weight: Font.Medium
                                        elide: Text.ElideRight
                                    }

                                    Label {
                                        text: botSchedulesSectionRect.nextUpcomingSchedule
                                            ? root.formatFriendlyScheduleTime(botSchedulesSectionRect.nextUpcomingSchedule.nextRunAt)
                                            : ""
                                        color: Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        font.weight: Font.DemiBold
                                        font.features: ({ "tnum": 1 })
                                    }
                                }
                            }

                            // Segmented Porcelain Filter Track (M25 depth transfer)
                            Item {
                                visible: root.liveSchedules.length >= 2
                                Layout.fillWidth: true
                                implicitHeight: 34

                                Surface {
                                    anchors.fill: parent; anchors.margins: -4; margin: 4
                                    cornerRadius: 17; inset: true; shadowScale: 0.32
                                }

                                RowLayout {
                                    anchors.fill: parent
                                    anchors.margins: 3
                                    spacing: 3

                                    Repeater {
                                        model: [
                                            { id: "all", label: "全部" },
                                            { id: "active", label: "已启用" },
                                            { id: "paused", label: "已暂停" }
                                        ]
                                        delegate: AbstractButton {
                                            id: filterTabBtn
                                            required property var modelData
                                            readonly property bool selected: botSchedulesSectionRect.scheduleFilter === modelData.id
                                            objectName: "botScheduleFilter_" + modelData.id
                                            Layout.fillWidth: true
                                            Layout.fillHeight: true
                                            padding: 0
                                            hoverEnabled: true
                                            HoverHandler { cursorShape: Qt.PointingHandCursor }
                                            onClicked: botSchedulesSectionRect.scheduleFilter = modelData.id
                                            background: Surface {
                                                anchors.fill: parent; anchors.margins: -4; margin: 4
                                                cornerRadius: 14
                                                visible: filterTabBtn.selected
                                                inset: false; shadowScale: 0.42
                                            }
                                            contentItem: Label {
                                                horizontalAlignment: Text.AlignHCenter
                                                verticalAlignment: Text.AlignVCenter
                                                text: modelData.label
                                                color: filterTabBtn.selected ? Theme.accent : Theme.inkMuted
                                                font.pixelSize: Theme.caption
                                                font.weight: filterTabBtn.selected ? Font.DemiBold : Font.Medium
                                                Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                                            }
                                        }
                                    }
                                }
                            }

                            Label {
                                objectName: "botSchedulesEmptyLabel"
                                visible: root.liveSchedules.length === 0
                                Layout.fillWidth: true
                                text: "暂无定时任务"
                                color: Theme.inkMuted
                                font.pixelSize: Theme.caption
                            }

                            Repeater {
                                model: botSchedulesSectionRect.filteredSchedules
                                delegate: Item {
                                    id: schedRowCard
                                    required property var modelData
                                    readonly property string schedId: modelData && modelData.id ? String(modelData.id) : ""
                                    readonly property bool isEnabled: Boolean(modelData && modelData.enabled === true)
                                    readonly property bool isExpanded: schedId.length > 0 && root.isScheduleExpanded(schedId)
                                    readonly property string badgeText: root.scheduleBadgeText(modelData)
                                    readonly property color badgeColor: root.scheduleBadgeColor(modelData)
                                    readonly property string actionDesc: root.scheduleActionSummary(modelData)
                                    readonly property string modeLabel: botSchedulesSectionRect.scheduleModeLabel(modelData)
                                    readonly property string clockText: botSchedulesSectionRect.scheduleClockText(modelData)
                                    readonly property string cadenceShort: botSchedulesSectionRect.scheduleCadenceShort(modelData)
                                    readonly property bool showWeekDots: {
                                        const p = modelData && modelData.preset ? String(modelData.preset) : ""
                                        return p === "daily" || p === "weekdays" || p === "weekly"
                                    }
                                    readonly property string precheckCmd: modelData && modelData.precheckCommand
                                        ? String(modelData.precheckCommand).trim()
                                        : ""
                                    readonly property var runsList: {
                                        const raw = modelData ? modelData.recentRuns : null
                                        if (!raw || raw.length === undefined) return []
                                        const out = []
                                        for (let i = 0; i < raw.length; ++i) {
                                            if (raw[i]) out.push(raw[i])
                                        }
                                        return out
                                    }
                                    objectName: "botScheduleRow_" + schedId
                                    Layout.fillWidth: true
                                    implicitHeight: schedRowInnerCol.implicitHeight + 24

                                    function toggleExpanded() {
                                        if (schedId.length > 0) root.toggleScheduleExpanded(schedId)
                                    }

                                    Surface {
                                        anchors.fill: parent; anchors.margins: -5; margin: 5
                                        cornerRadius: Theme.concentricRadius(Theme.radiusMd, 6)
                                        inset: false; shadowScale: schedRowCard.isExpanded ? 0.52 : 0.36
                                    }

                                    ColumnLayout {
                                        id: schedRowInnerCol
                                        readonly property int orbisSurfaceLevel: 1
                                        anchors.fill: parent
                                        anchors.margins: 12
                                        spacing: 10

                                        RowLayout {
                                            Layout.fillWidth: true
                                            spacing: 12

                                            // Left: Recessed Porcelain Chronometer Clock Well
                                            AbstractButton {
                                                id: schedClockWellBtn
                                                Layout.preferredWidth: 66
                                                Layout.preferredHeight: 54
                                                Layout.alignment: Qt.AlignVCenter
                                                padding: 0
                                                hoverEnabled: true
                                                HoverHandler { cursorShape: Qt.PointingHandCursor }
                                                onClicked: schedRowCard.toggleExpanded()
                                                background: Surface {
                                                    anchors.fill: parent; anchors.margins: -4; margin: 4
                                                    cornerRadius: 12
                                                    inset: true; shadowScale: 0.38
                                                }
                                                contentItem: Item {
                                                    Rectangle {
                                                        anchors.top: parent.top
                                                        anchors.right: parent.right
                                                        anchors.topMargin: 6
                                                        anchors.rightMargin: 6
                                                        width: 6; height: 6; radius: 3
                                                        color: schedRowCard.isEnabled ? Theme.accent : "transparent"
                                                        border.width: schedRowCard.isEnabled ? 0 : 1.5
                                                        border.color: Theme.inkMuted
                                                    }
                                                    ColumnLayout {
                                                        anchors.centerIn: parent
                                                        spacing: 1
                                                        Label {
                                                            Layout.alignment: Qt.AlignHCenter
                                                            text: schedRowCard.clockText
                                                            color: schedRowCard.isEnabled ? Theme.ink : Theme.inkMuted
                                                            font.pixelSize: 15
                                                            font.weight: Font.DemiBold
                                                            font.features: ({ "tnum": 1 })
                                                        }
                                                        Label {
                                                            Layout.alignment: Qt.AlignHCenter
                                                            text: schedRowCard.cadenceShort
                                                            color: schedRowCard.isEnabled ? Theme.accent : Theme.inkMuted
                                                            font.pixelSize: 10
                                                            font.weight: Font.Medium
                                                        }
                                                    }
                                                }
                                            }

                                            // Center: Title, Status, 7-Day Rhythm Strip & Metadata
                                            AbstractButton {
                                                id: schedExpandBtn
                                                objectName: "botScheduleExpandBtn_" + schedRowCard.schedId
                                                Layout.fillWidth: true
                                                Layout.minimumWidth: 0
                                                implicitHeight: Math.max(54, schedSummaryCol.implicitHeight + 4)
                                                padding: 0
                                                hoverEnabled: true
                                                Accessible.role: Accessible.Button
                                                Accessible.name: String(schedRowCard.modelData ? (schedRowCard.modelData.name || "") : "")
                                                HoverHandler { cursorShape: Qt.PointingHandCursor }
                                                onClicked: schedRowCard.toggleExpanded()
                                                background: Rectangle {
                                                    radius: 10
                                                    color: schedExpandBtn.hovered ? Qt.alpha(Theme.surfaceTop, 0.45) : "transparent"
                                                    Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                                                }
                                                contentItem: ColumnLayout {
                                                    id: schedSummaryCol
                                                    spacing: 5

                                                    RowLayout {
                                                        Layout.fillWidth: true
                                                        spacing: 6

                                                        Label {
                                                            objectName: "botScheduleTitle_" + schedRowCard.schedId
                                                            Layout.fillWidth: true
                                                            Layout.minimumWidth: 0
                                                            text: schedRowCard.modelData ? String(schedRowCard.modelData.name || "") : ""
                                                            color: schedRowCard.isEnabled ? Theme.ink : Theme.inkMuted
                                                            font.pixelSize: Theme.label
                                                            font.weight: Font.DemiBold
                                                            elide: Text.ElideRight
                                                        }

                                                        Rectangle {
                                                            objectName: "botScheduleStatusPill_" + schedRowCard.schedId
                                                            visible: schedRowCard.badgeText.length > 0
                                                            implicitHeight: 20
                                                            implicitWidth: Theme.capsuleWidth(20, schedBadgeLbl.implicitWidth, false, false, 0, 0)
                                                            radius: 10
                                                            color: Qt.alpha(schedRowCard.badgeColor, Theme.dark ? 0.22 : 0.13)

                                                            Label {
                                                                id: schedBadgeLbl
                                                                anchors.centerIn: parent
                                                                text: schedRowCard.badgeText
                                                                color: schedRowCard.badgeColor
                                                                font.pixelSize: 11
                                                                font.weight: Font.DemiBold
                                                            }
                                                        }

                                                        SymbolIcon {
                                                            Layout.preferredWidth: 14
                                                            Layout.preferredHeight: 14
                                                            name: "chevron_right"
                                                            color: Theme.inkMuted
                                                            rotation: schedRowCard.isExpanded ? 90 : 0
                                                            Behavior on rotation { enabled: Theme.motionEnabled; NumberAnimation { duration: Theme.durState; easing.type: Easing.OutCubic } }
                                                        }
                                                    }

                                                    // 7-Day Rhythm Strip + Mode & Next Run Metadata (Zero '·')
                                                    RowLayout {
                                                        Layout.fillWidth: true
                                                        spacing: 6

                                                        Row {
                                                            visible: schedRowCard.showWeekDots
                                                            spacing: 3
                                                            Repeater {
                                                                model: [
                                                                    { day: 1, ch: "一" },
                                                                    { day: 2, ch: "二" },
                                                                    { day: 3, ch: "三" },
                                                                    { day: 4, ch: "四" },
                                                                    { day: 5, ch: "五" },
                                                                    { day: 6, ch: "六" },
                                                                    { day: 0, ch: "日" }
                                                                ]
                                                                delegate: Rectangle {
                                                                    required property var modelData
                                                                    readonly property bool activeDay: botSchedulesSectionRect.isDayActiveForSchedule(schedRowCard.modelData, modelData.day)
                                                                    width: 18; height: 18; radius: 9
                                                                    color: activeDay
                                                                        ? Qt.alpha(Theme.accent, schedRowCard.isEnabled ? (Theme.dark ? 0.28 : 0.15) : 0.08)
                                                                        : Qt.alpha(Theme.inkMuted, 0.07)
                                                                    Label {
                                                                        anchors.centerIn: parent
                                                                        text: modelData.ch
                                                                        color: activeDay
                                                                            ? (schedRowCard.isEnabled ? Theme.accent : Theme.inkMuted)
                                                                            : Theme.inkFaint
                                                                        font.pixelSize: 9
                                                                        font.weight: activeDay ? Font.DemiBold : Font.Normal
                                                                    }
                                                                }
                                                            }
                                                        }

                                                        Rectangle {
                                                            implicitHeight: 18
                                                            implicitWidth: modePillLbl.implicitWidth + 12
                                                            radius: 9
                                                            color: Qt.alpha(Theme.inkMuted, Theme.dark ? 0.16 : 0.09)
                                                            Label {
                                                                id: modePillLbl
                                                                anchors.centerIn: parent
                                                                text: schedRowCard.modeLabel
                                                                color: Theme.inkMuted
                                                                font.pixelSize: 10
                                                                font.weight: Font.Medium
                                                            }
                                                        }

                                                        Label {
                                                            objectName: "botScheduleSummary_" + schedRowCard.schedId
                                                            Layout.fillWidth: true
                                                            Layout.minimumWidth: 0
                                                            text: root.formatScheduleRowSummary(schedRowCard.modelData)
                                                            color: Theme.inkMuted
                                                            font.pixelSize: 11
                                                            font.features: ({ "tnum": 1 })
                                                            elide: Text.ElideRight
                                                        }
                                                    }
                                                }
                                            }

                                            // Right: Compact Tactile Latch
                                            Item {
                                                Layout.preferredWidth: 56
                                                Layout.preferredHeight: 48
                                                Layout.alignment: Qt.AlignVCenter

                                                MouseArea {
                                                    anchors.fill: parent
                                                    enabled: schedLatch.enabled
                                                    cursorShape: schedLatch.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
                                                    onClicked: schedLatch.clicked()
                                                }

                                                AgentLatch {
                                                    id: schedLatch
                                                    objectName: "botScheduleToggle_" + schedRowCard.schedId
                                                    anchors.centerIn: parent
                                                    powered: schedRowCard.isEnabled
                                                    enabled: !root.busyWrite && root.controller !== null && root.controller.bridgeReady && schedRowCard.schedId.length > 0
                                                    Accessible.name: (powered ? "暂停定时任务 " : "启用定时任务 ")
                                                        + String(schedRowCard.modelData ? (schedRowCard.modelData.name || "") : "")
                                                    onClicked: {
                                                        if (root.controller && schedRowCard.schedId.length > 0) {
                                                            root.controller.toggleBotSchedule(root.liveBotId, schedRowCard.schedId, !powered)
                                                        }
                                                    }
                                                }
                                            }
                                        }

                                        // Smooth M03 Natural Height Fold Drawer
                                        Item {
                                            id: schedExpandedDrawer
                                            Layout.fillWidth: true
                                            implicitHeight: schedRowCard.isExpanded ? schedExpandedCol.implicitHeight : 0
                                            opacity: schedRowCard.isExpanded ? 1 : 0
                                            clip: true
                                            visible: implicitHeight > 0.5 || schedRowCard.isExpanded
                                            Behavior on implicitHeight {
                                                enabled: Theme.motionEnabled
                                                NumberAnimation { duration: Theme.durExpand; easing.type: Easing.OutCubic }
                                            }
                                            Behavior on opacity {
                                                enabled: Theme.motionEnabled
                                                NumberAnimation { duration: Theme.durState; easing.type: Easing.OutCubic }
                                            }

                                            ColumnLayout {
                                                id: schedExpandedCol
                                                width: parent.width
                                                spacing: 10

                                                // Recessed Payload & Precheck Well
                                                Item {
                                                    visible: schedRowCard.actionDesc.length > 0 || schedRowCard.precheckCmd.length > 0
                                                    Layout.fillWidth: true
                                                    implicitHeight: payloadWellCol.implicitHeight + 16

                                                    Surface {
                                                        anchors.fill: parent; anchors.margins: -4; margin: 4
                                                        cornerRadius: 10; inset: true; shadowScale: 0.3
                                                    }

                                                    ColumnLayout {
                                                        id: payloadWellCol
                                                        anchors.fill: parent
                                                        anchors.margins: 8
                                                        spacing: 4

                                                        Label {
                                                            objectName: "botScheduleActionSummary_" + schedRowCard.schedId
                                                            visible: schedRowCard.actionDesc.length > 0
                                                            Layout.fillWidth: true
                                                            text: schedRowCard.actionDesc
                                                            color: Theme.ink
                                                            font.pixelSize: Theme.caption
                                                            textFormat: Text.PlainText
                                                            wrapMode: Text.WordWrap
                                                            maximumLineCount: 2
                                                            elide: Text.ElideRight
                                                        }

                                                        Label {
                                                            objectName: "botSchedulePrecheckSummary_" + schedRowCard.schedId
                                                            visible: schedRowCard.precheckCmd.length > 0
                                                            Layout.fillWidth: true
                                                            text: "前置检查  " + schedRowCard.precheckCmd
                                                            color: Theme.inkMuted
                                                            font.family: Theme.monoFont
                                                            font.pixelSize: 11
                                                            textFormat: Text.PlainText
                                                            elide: Text.ElideRight
                                                        }
                                                    }
                                                }

                                                // Single-Row Balanced 3-Action Bar
                                                RowLayout {
                                                    Layout.fillWidth: true
                                                    spacing: 8

                                                    ActionButton {
                                                        objectName: "botScheduleRunNow_" + schedRowCard.schedId
                                                        text: "立即运行"
                                                        primary: true
                                                        compact: true
                                                        pill: true
                                                        implicitHeight: 32
                                                        font.pixelSize: Theme.caption
                                                        enabled: !root.busyWrite && root.controller !== null && root.controller.bridgeReady && schedRowCard.schedId.length > 0
                                                        onClicked: {
                                                            if (root.controller && schedRowCard.schedId.length > 0) {
                                                                root.controller.runBotScheduleNow(root.liveBotId, schedRowCard.schedId)
                                                            }
                                                        }
                                                    }

                                                    ActionButton {
                                                        objectName: "botScheduleEdit_" + schedRowCard.schedId
                                                        text: "编辑"
                                                        symbol: "edit"
                                                        compact: true
                                                        pill: true
                                                        implicitHeight: 32
                                                        font.pixelSize: Theme.caption
                                                        enabled: !root.busyWrite && schedRowCard.modelData !== null
                                                        onClicked: botScheduleEditorModal.openForEdit(schedRowCard.modelData)
                                                    }

                                                    Item { Layout.fillWidth: true }

                                                    ActionButton {
                                                        objectName: "botScheduleDelete_" + schedRowCard.schedId
                                                        text: "删除"
                                                        symbol: "delete"
                                                        danger: true
                                                        compact: true
                                                        pill: true
                                                        implicitHeight: 32
                                                        font.pixelSize: Theme.caption
                                                        enabled: !root.busyWrite && root.controller !== null && root.controller.bridgeReady && schedRowCard.schedId.length > 0
                                                        onClicked: {
                                                            if (root.controller && schedRowCard.schedId.length > 0) {
                                                                root.controller.deleteBotSchedule(root.liveBotId, schedRowCard.schedId)
                                                            }
                                                        }
                                                    }
                                                }

                                                // Porcelain Timeline Run History
                                                ColumnLayout {
                                                    Layout.fillWidth: true
                                                    spacing: 6

                                                    Label {
                                                        text: schedRowCard.runsList.length > 0 ? "运行记录" : "暂无运行记录"
                                                        color: Theme.inkMuted
                                                        font.pixelSize: 11
                                                        font.weight: Font.DemiBold
                                                    }

                                                    Repeater {
                                                        model: schedRowCard.runsList
                                                        delegate: RowLayout {
                                                            id: runHistoryRow
                                                            required property var modelData
                                                            required property int index
                                                            readonly property string runStatusText: root.scheduleRunStatusText(modelData ? modelData.status : "")
                                                            readonly property color runStatusColor: root.scheduleRunStatusColor(modelData ? modelData.status : "")
                                                            readonly property string runTriggerText: (modelData && modelData.trigger === "manual") ? "手动触发" : "定时触发"
                                                            readonly property string runTimeText: root.formatFriendlyScheduleTime(modelData ? (modelData.startedAt || modelData.scheduledFor) : 0)
                                                            readonly property bool hasExitCode: Boolean(modelData && modelData.exitCode !== undefined && modelData.exitCode !== null)
                                                            readonly property string runSummaryText: modelData && modelData.summary ? String(modelData.summary).replace(/\s+/g, " ").trim() : ""
                                                            objectName: "botScheduleRunRow_" + schedRowCard.schedId + "_" + String(modelData && modelData.runId ? modelData.runId : index)
                                                            Layout.fillWidth: true
                                                            spacing: 8

                                                            // Timeline Rail Node
                                                            Item {
                                                                Layout.preferredWidth: 12
                                                                Layout.fillHeight: true
                                                                Rectangle {
                                                                    visible: runHistoryRow.index < schedRowCard.runsList.length - 1
                                                                    anchors.horizontalCenter: parent.horizontalCenter
                                                                    anchors.top: runNodeDot.bottom
                                                                    anchors.bottom: parent.bottom
                                                                    anchors.bottomMargin: -8
                                                                    width: 1.5
                                                                    color: Qt.alpha(Theme.inkMuted, 0.22)
                                                                }
                                                                Rectangle {
                                                                    id: runNodeDot
                                                                    anchors.horizontalCenter: parent.horizontalCenter
                                                                    anchors.top: parent.top
                                                                    anchors.topMargin: 9
                                                                    width: 7; height: 7; radius: 3.5
                                                                    color: runHistoryRow.runStatusColor
                                                                }
                                                            }

                                                            Rectangle {
                                                                Layout.fillWidth: true
                                                                implicitHeight: runRowCol.implicitHeight + 12
                                                                radius: 8
                                                                color: Qt.alpha(Theme.surfaceBase, 0.72)

                                                                ColumnLayout {
                                                                    id: runRowCol
                                                                    anchors.fill: parent
                                                                    anchors.margins: 6
                                                                    spacing: 2

                                                                    RowLayout {
                                                                        Layout.fillWidth: true
                                                                        spacing: 8

                                                                        Label {
                                                                            text: runHistoryRow.runStatusText
                                                                            color: runHistoryRow.runStatusColor
                                                                            font.pixelSize: 11
                                                                            font.weight: Font.DemiBold
                                                                        }

                                                                        Label {
                                                                            text: runHistoryRow.runTriggerText
                                                                            color: Theme.inkMuted
                                                                            font.pixelSize: 11
                                                                        }

                                                                        Label {
                                                                            visible: runHistoryRow.hasExitCode
                                                                            text: "退出码 " + (runHistoryRow.hasExitCode ? String(runHistoryRow.modelData.exitCode) : "")
                                                                            color: Theme.inkMuted
                                                                            font.family: Theme.monoFont
                                                                            font.pixelSize: 11
                                                                            font.features: ({ "tnum": 1 })
                                                                        }

                                                                        Item { Layout.fillWidth: true }

                                                                        Label {
                                                                            text: runHistoryRow.runTimeText
                                                                            color: Theme.inkMuted
                                                                            font.pixelSize: 11
                                                                            font.features: ({ "tnum": 1 })
                                                                        }
                                                                    }

                                                                    Label {
                                                                        visible: runHistoryRow.runSummaryText.length > 0
                                                                        Layout.fillWidth: true
                                                                        text: runHistoryRow.runSummaryText
                                                                        color: Theme.inkMuted
                                                                        font.pixelSize: 11
                                                                        textFormat: Text.PlainText
                                                                        elide: Text.ElideRight
                                                                    }
                                                                }
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                ActionButton {
                    objectName: "deleteBotBtn"
                    visible: !root.liveIsDefault
                    text: "删除此 Bot"
                    danger: true
                    compact: true
                    pill: true
                    implicitHeight: 38
                    font.pixelSize: Theme.label
                    enabled: !root.busyWrite && root.loadedRevision >= 0
                    onClicked: {
                        botSettingsPopup.close()
                        confirmDeleteBotPopup.open()
                    }
                }

                Item { Layout.fillWidth: true }

                ActionButton {
                    objectName: "closeBotSettingsBtn"
                    text: "完成"
                    primary: true
                    compact: true
                    pill: true
                    implicitHeight: 38
                    font.pixelSize: Theme.label
                    onClicked: botSettingsPopup.close()
                }
            }
        }
    }

    // ─── Confirmation Popup for Switching Bot Engine ─────────────────────────
    Popup {
        id: confirmEngineSwitchDialog
        objectName: "confirmEngineSwitchDialog"
        property string pendingEngineKind: ""
        parent: Overlay.overlay
        x: parent ? Math.round((parent.width - width) / 2) : 0
        y: parent ? Math.round((parent.height - height) / 2) : 0
        width: 400
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.34) }
        onClosed: pendingEngineKind = ""
        background: Surface {
            anchors.fill: parent; anchors.margins: -16; margin: 16
            cornerRadius: Theme.radiusXl; shadowScale: 1; surface: Theme.surfaceBase; floatsOverModal: true
        }
        contentItem: ColumnLayout {
            readonly property int orbisSurfaceLevel: 0
            spacing: 16
            Label {
                text: "切换底座"
                font.pixelSize: Theme.title
                font.weight: Font.DemiBold
                color: Theme.ink
                Layout.fillWidth: true
            }
            Label {
                text: "切换底座将开启新对话，记忆与工作台任务会保留。"
                font.pixelSize: Theme.body
                color: Theme.inkMuted
                wrapMode: Text.Wrap
                Layout.fillWidth: true
            }
            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Item { Layout.fillWidth: true }
                ActionButton {
                    objectName: "cancelEngineSwitchBtn"
                    text: "取消"
                    implicitHeight: 40
                    onClicked: confirmEngineSwitchDialog.close()
                }
                ActionButton {
                    objectName: "confirmEngineSwitchBtn"
                    text: "确认切换"
                    primary: true
                    implicitHeight: 40
                    enabled: !root.busyWrite && root.loadedRevision >= 0 && confirmEngineSwitchDialog.pendingEngineKind.length > 0
                    onClicked: {
                        const nextKind = confirmEngineSwitchDialog.pendingEngineKind
                        confirmEngineSwitchDialog.close()
                        if (nextKind.length > 0 && nextKind !== root.liveEngineKind) {
                            root.savePatch({ engineKind: nextKind })
                        }
                    }
                }
            }
        }
    }

    // ─── Compact Numeric Stepper for Schedule Hour / Minute ──────────────────
    component ScheduleNumberStepper: Item {
        id: stepper
        property int value: 0
        property int minimum: 0
        property int maximum: 59
        property string fieldObjectName: ""
        implicitWidth: 118
        implicitHeight: 38

        function clampVal(n) {
            const v = Math.floor(Number(n))
            if (!isFinite(v)) return stepper.minimum
            return Math.max(stepper.minimum, Math.min(stepper.maximum, v))
        }

        onValueChanged: {
            const formatted = root.twoDigits(stepper.value)
            if (!stepperInput.activeFocus && stepperInput.text !== formatted) {
                stepperInput.text = formatted
            }
        }

        Surface {
            anchors.fill: parent
            anchors.margins: -6
            margin: 6
            cornerRadius: 19
            inset: true
            focused: stepperInput.activeFocus
            shadowScale: 0.4
        }

        RowLayout {
            anchors.fill: parent
            anchors.leftMargin: 4
            anchors.rightMargin: 4
            spacing: 2

            AbstractButton {
                id: decBtn
                implicitWidth: 28
                implicitHeight: 28
                hoverEnabled: true
                HoverHandler { cursorShape: Qt.PointingHandCursor }
                onClicked: {
                    const span = stepper.maximum - stepper.minimum + 1
                    const next = stepper.minimum + ((stepper.value - stepper.minimum - 1 + span) % span)
                    stepper.value = next
                    stepperInput.text = root.twoDigits(next)
                }
                background: Rectangle {
                    radius: 14
                    color: decBtn.hovered ? Theme.surfaceTop : "transparent"
                }
                contentItem: Label {
                    horizontalAlignment: Text.AlignHCenter
                    verticalAlignment: Text.AlignVCenter
                    text: "−"
                    color: Theme.ink
                    font.pixelSize: Theme.body
                    font.weight: Font.DemiBold
                }
            }

            TextField {
                id: stepperInput
                objectName: stepper.fieldObjectName
                Layout.fillWidth: true
                implicitHeight: 32
                padding: 0
                horizontalAlignment: Text.AlignHCenter
                verticalAlignment: Text.AlignVCenter
                text: root.twoDigits(stepper.value)
                color: Theme.ink
                font.pixelSize: Theme.body
                font.weight: Font.DemiBold
                font.features: ({ "tnum": 1 })
                selectByMouse: true
                validator: IntValidator { bottom: stepper.minimum; top: stepper.maximum }
                background: null
                onTextEdited: {
                    const trimmed = text.trim()
                    if (trimmed.length > 0 && isFinite(Number(trimmed))) {
                        stepper.value = stepper.clampVal(Number(trimmed))
                    }
                }
                onEditingFinished: {
                    const next = stepper.clampVal(Number(text))
                    stepper.value = next
                    text = root.twoDigits(next)
                }
            }

            AbstractButton {
                id: incBtn
                implicitWidth: 28
                implicitHeight: 28
                hoverEnabled: true
                HoverHandler { cursorShape: Qt.PointingHandCursor }
                onClicked: {
                    const span = stepper.maximum - stepper.minimum + 1
                    const next = stepper.minimum + ((stepper.value - stepper.minimum + 1) % span)
                    stepper.value = next
                    stepperInput.text = root.twoDigits(next)
                }
                background: Rectangle {
                    radius: 14
                    color: incBtn.hovered ? Theme.surfaceTop : "transparent"
                }
                contentItem: Label {
                    horizontalAlignment: Text.AlignHCenter
                    verticalAlignment: Text.AlignVCenter
                    text: "+"
                    color: Theme.ink
                    font.pixelSize: Theme.body
                    font.weight: Font.DemiBold
                }
            }
        }
    }

    // ─── Create / Edit Scheduled Task Modal (ADR-0118) ───────────────────────
    Popup {
        id: botScheduleEditorModal
        objectName: "botScheduleEditorModal"
        parent: Overlay.overlay
        z: 10
        x: parent ? Math.round((parent.width - width) / 2) : 0
        y: parent ? Math.round((parent.height - height) / 2) : 0
        width: parent ? Math.min(parent.width - 56, 560) : 560
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.34) }

        property string editingScheduleId: ""
        property bool draftEnabled: true
        property string draftPreset: "weekdays"
        property int draftHour: 9
        property int draftMinute: 0
        property int draftDayOfWeek: 1
        property string draftActionKind: "foreman"
        property string draftAgentKind: ""
        property string draftWorktreeMode: "isolated"
        property bool precheckExpanded: false

        readonly property real parsedOnceAt: root.parseLocalOnceAt(scheduleOnceTimeField.text)
        readonly property bool timeValid: {
            if (draftPreset === "once") return isFinite(parsedOnceAt) && parsedOnceAt > 0
            if (draftPreset === "custom") {
                return scheduleCronField.text.trim().length > 0 && scheduleTimezoneField.text.trim().length > 0
            }
            if (draftPreset === "hourly") return draftMinute >= 0 && draftMinute <= 59
            if (draftPreset === "weekly") {
                return draftDayOfWeek >= 0 && draftDayOfWeek <= 6 && draftHour >= 0 && draftHour <= 23 && draftMinute >= 0 && draftMinute <= 59
            }
            return draftHour >= 0 && draftHour <= 23 && draftMinute >= 0 && draftMinute <= 59
        }
        readonly property bool actionValid: {
            if (draftActionKind === "command") return scheduleCommandField.text.trim().length > 0
            return schedulePromptArea.text.trim().length > 0
        }
        readonly property bool canSave: !root.busyWrite
            && root.controller !== null
            && root.controller.bridgeReady
            && scheduleNameField.text.trim().length > 0
            && timeValid
            && actionValid

        function openForCreate() {
            editingScheduleId = ""
            draftEnabled = true
            scheduleNameField.text = ""
            draftPreset = "weekdays"
            draftHour = 9
            draftMinute = 0
            draftDayOfWeek = 1
            scheduleOnceTimeField.text = root.formatEditableLocalDateTime(Date.now() + 3600000)
            scheduleCronField.text = "0 9 * * 1-5"
            scheduleTimezoneField.text = root.defaultTimeZone()
            draftActionKind = "foreman"
            draftAgentKind = ""
            draftWorktreeMode = "isolated"
            schedulePromptArea.text = ""
            scheduleCommandField.text = ""
            scheduleCwdField.text = root.liveProjectDirs.length === 1 ? String(root.liveProjectDirs[0]) : ""
            schedulePrecheckField.text = ""
            precheckExpanded = false
            open()
        }

        function openForEdit(sched) {
            if (!sched) return
            editingScheduleId = sched.id ? String(sched.id) : ""
            draftEnabled = sched.enabled !== false
            scheduleNameField.text = sched.name ? String(sched.name) : ""
            draftPreset = sched.preset ? String(sched.preset) : (sched.triggerKind === "once" ? "once" : "custom")
            draftHour = (sched.hour !== undefined && sched.hour !== null) ? Number(sched.hour) : 9
            draftMinute = (sched.minute !== undefined && sched.minute !== null) ? Number(sched.minute) : 0
            draftDayOfWeek = (sched.dayOfWeek !== undefined && sched.dayOfWeek !== null) ? Number(sched.dayOfWeek) : 1
            scheduleOnceTimeField.text = (sched.onceAt && Number(sched.onceAt) > 0)
                ? root.formatEditableLocalDateTime(Number(sched.onceAt))
                : root.formatEditableLocalDateTime(Date.now() + 3600000)
            scheduleCronField.text = sched.expression ? String(sched.expression) : ""
            scheduleTimezoneField.text = sched.timezone ? String(sched.timezone) : root.defaultTimeZone()
            draftActionKind = sched.actionKind ? String(sched.actionKind) : "foreman"
            draftAgentKind = sched.agentKind ? String(sched.agentKind) : ""
            draftWorktreeMode = sched.worktreeMode === "existing" ? "existing" : "isolated"
            schedulePromptArea.text = sched.prompt ? String(sched.prompt) : ""
            scheduleCommandField.text = sched.command ? String(sched.command) : ""
            scheduleCwdField.text = sched.cwd ? String(sched.cwd) : ""
            schedulePrecheckField.text = sched.precheckCommand ? String(sched.precheckCommand) : ""
            precheckExpanded = schedulePrecheckField.text.trim().length > 0
            open()
        }

        function applyOnceOffsetMinutes(offsetMins) {
            scheduleOnceTimeField.text = root.formatEditableLocalDateTime(Date.now() + offsetMins * 60000)
        }

        function applyOnceTomorrowMorning() {
            const now = new Date()
            const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0, 0, 0)
            scheduleOnceTimeField.text = root.formatEditableLocalDateTime(dt.getTime())
        }

        function buildUpsertPayload() {
            const tz = scheduleTimezoneField.text.trim().length > 0 ? scheduleTimezoneField.text.trim() : root.defaultTimeZone()
            const payload = {
                name: scheduleNameField.text.trim(),
                enabled: draftEnabled,
                timezone: tz,
                actionKind: draftActionKind
            }
            if (editingScheduleId.length > 0) {
                payload.id = editingScheduleId
            }
            if (draftPreset === "once") {
                payload.triggerKind = "once"
                payload.preset = "once"
                payload.onceAt = Math.round(parsedOnceAt)
                payload.expression = null
            } else {
                payload.triggerKind = "recurring"
                payload.preset = draftPreset
                payload.onceAt = null
                if (draftPreset === "hourly") {
                    payload.minute = draftMinute
                    payload.expression = draftMinute + " * * * *"
                } else if (draftPreset === "daily") {
                    payload.hour = draftHour
                    payload.minute = draftMinute
                    payload.expression = draftMinute + " " + draftHour + " * * *"
                } else if (draftPreset === "weekdays") {
                    payload.hour = draftHour
                    payload.minute = draftMinute
                    payload.expression = draftMinute + " " + draftHour + " * * 1-5"
                } else if (draftPreset === "weekly") {
                    payload.dayOfWeek = draftDayOfWeek
                    payload.hour = draftHour
                    payload.minute = draftMinute
                    payload.expression = draftMinute + " " + draftHour + " * * " + draftDayOfWeek
                } else {
                    payload.expression = scheduleCronField.text.trim()
                }
            }

            if (draftActionKind === "command") {
                payload.command = scheduleCommandField.text.trim()
                payload.prompt = null
                payload.agentKind = null
                const cmdCwd = root.expandLocalDirPath(scheduleCwdField.text)
                payload.cwd = cmdCwd.length > 0 ? cmdCwd : null
            } else if (draftActionKind === "worker") {
                payload.prompt = schedulePromptArea.text.trim()
                payload.command = null
                payload.agentKind = draftAgentKind.length > 0 ? draftAgentKind : null
                payload.worktreeMode = draftWorktreeMode === "existing" ? "existing" : "isolated"
                const wkCwd = root.expandLocalDirPath(scheduleCwdField.text)
                payload.cwd = wkCwd.length > 0 ? wkCwd : null
            } else {
                payload.prompt = schedulePromptArea.text.trim()
                payload.command = null
                payload.agentKind = null
            }

            const preCmd = schedulePrecheckField.text.trim()
            payload.precheckCommand = preCmd.length > 0 ? preCmd : null
            return payload
        }

        function submitSchedule() {
            if (!canSave || !root.controller) return
            const payload = buildUpsertPayload()
            root.controller.upsertBotSchedule(root.liveBotId, payload)
            close()
        }

        background: Surface {
            anchors.fill: parent; anchors.margins: -16; margin: 16
            cornerRadius: Theme.radiusXl; shadowScale: 1; surface: Theme.surfaceBase; floatsOverModal: true
        }

        contentItem: ColumnLayout {
            readonly property int orbisSurfaceLevel: 0
            spacing: 14

            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                Label {
                    objectName: "botScheduleEditorTitle"
                    text: botScheduleEditorModal.editingScheduleId.length > 0 ? "编辑定时任务" : "新建定时任务"
                    color: Theme.ink
                    font.pixelSize: Theme.title
                    font.weight: Font.DemiBold
                    Layout.fillWidth: true
                }
            }

            // Live Chronometer Preview Banner (Recessed Porcelain Well)
            Item {
                objectName: "botScheduleEditorPreviewBanner"
                Layout.fillWidth: true
                implicitHeight: 54

                Surface {
                    anchors.fill: parent; anchors.margins: -4; margin: 4
                    cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.38
                }

                RowLayout {
                    anchors.fill: parent
                    anchors.leftMargin: 16
                    anchors.rightMargin: 16
                    spacing: 12

                    Label {
                        text: {
                            if (botScheduleEditorModal.draftPreset === "once") return "单次"
                            if (botScheduleEditorModal.draftPreset === "custom") return "CRON"
                            if (botScheduleEditorModal.draftPreset === "hourly") {
                                return ":" + String(botScheduleEditorModal.draftMinute).padStart(2, "0")
                            }
                            return String(botScheduleEditorModal.draftHour).padStart(2, "0")
                                + ":" + String(botScheduleEditorModal.draftMinute).padStart(2, "0")
                        }
                        color: Theme.accent
                        font.pixelSize: 22
                        font.weight: Font.DemiBold
                        font.features: ({ "tnum": 1 })
                    }

                    Rectangle {
                        width: 1; height: 22
                        color: Qt.alpha(Theme.inkMuted, 0.22)
                    }

                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 1
                        Label {
                            Layout.fillWidth: true
                            text: {
                                const p = botScheduleEditorModal.draftPreset
                                if (p === "hourly") return "每小时第 " + String(botScheduleEditorModal.draftMinute).padStart(2, "0") + " 分"
                                if (p === "daily") return "每天"
                                if (p === "weekdays") return "每个工作日"
                                if (p === "weekly") {
                                    const names = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
                                    return "每" + names[Math.max(0, Math.min(6, botScheduleEditorModal.draftDayOfWeek))]
                                }
                                if (p === "once") return "单次定时触发"
                                return "自定义 Cron 调度"
                            }
                            color: Theme.ink
                            font.pixelSize: Theme.caption
                            font.weight: Font.DemiBold
                            elide: Text.ElideRight
                        }
                        Label {
                            Layout.fillWidth: true
                            text: {
                                const ak = botScheduleEditorModal.draftActionKind
                                if (ak === "worker") return "直派工人执行"
                                if (ak === "command") return "工作区脚本命令"
                                return "唤醒 Orbis Bot 总管"
                            }
                            color: Theme.inkMuted
                            font.pixelSize: 11
                            elide: Text.ElideRight
                        }
                    }

                    Rectangle {
                        implicitHeight: 24
                        implicitWidth: previewModeBadgeLbl.implicitWidth + 16
                        radius: 12
                        color: Theme.surfaceTop
                        Label {
                            id: previewModeBadgeLbl
                            anchors.centerIn: parent
                            text: botScheduleEditorModal.draftActionKind === "worker"
                                ? "直派工人"
                                : (botScheduleEditorModal.draftActionKind === "command" ? "脚本命令" : "唤醒总管")
                            color: Theme.accent
                            font.pixelSize: 11
                            font.weight: Font.DemiBold
                        }
                    }
                }
            }

            Flickable {
                id: schedEditorFlick
                Layout.fillWidth: true
                Layout.preferredHeight: Math.min(
                    schedEditorCol.implicitHeight + 8,
                    botScheduleEditorModal.parent ? Math.max(280, botScheduleEditorModal.parent.height - 210) : 520
                )
                contentWidth: width
                contentHeight: schedEditorCol.implicitHeight + 8
                clip: true
                boundsBehavior: Flickable.StopAtBounds
                ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }

                ColumnLayout {
                    id: schedEditorCol
                    readonly property int orbisSurfaceLevel: 0
                    x: 4
                    y: 4
                    width: Math.max(0, schedEditorFlick.width - 8)
                    spacing: 14

                    // 1. Task Name
                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 6

                        Label {
                            text: "任务名称"
                            color: Theme.inkMuted
                            font.pixelSize: Theme.label
                            font.weight: Font.DemiBold
                        }

                        TextField {
                            id: scheduleNameField
                            objectName: "botScheduleNameField"
                            Layout.fillWidth: true
                            implicitHeight: 44
                            placeholderText: "例如：晨间单测巡检"
                            color: Theme.ink
                            placeholderTextColor: Theme.inkFaint
                            font.pixelSize: Theme.body
                            leftPadding: 14
                            rightPadding: 14
                            selectByMouse: true
                            background: Surface {
                                anchors.fill: parent; anchors.margins: -6; margin: 6
                                cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.4
                                focused: scheduleNameField.activeFocus
                            }
                        }
                    }

                    // 2. Frequency Preset Selector
                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 6

                        Label {
                            text: "触发频率"
                            color: Theme.inkMuted
                            font.pixelSize: Theme.label
                            font.weight: Font.DemiBold
                        }

                        Flow {
                            Layout.fillWidth: true
                            spacing: 8

                            Repeater {
                                model: [
                                    { id: "hourly", label: "每小时" },
                                    { id: "daily", label: "每天" },
                                    { id: "weekdays", label: "工作日" },
                                    { id: "weekly", label: "每周" },
                                    { id: "once", label: "单次" },
                                    { id: "custom", label: "自定义 Cron" }
                                ]
                                delegate: AbstractButton {
                                    id: presetChip
                                    required property var modelData
                                    readonly property bool selected: botScheduleEditorModal.draftPreset === modelData.id
                                    objectName: "botSchedulePreset_" + modelData.id
                                    implicitHeight: 34
                                    implicitWidth: Theme.capsuleWidth(34, presetChipLbl.implicitWidth, false, false, 0, 0)
                                    padding: 0
                                    hoverEnabled: true
                                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                                    onClicked: botScheduleEditorModal.draftPreset = modelData.id
                                    background: Surface {
                                        anchors.fill: parent; anchors.margins: -6; margin: 6
                                        cornerRadius: 17
                                        inset: presetChip.selected || presetChip.down
                                        hovered: presetChip.hovered
                                        focused: presetChip.activeFocus
                                        shadowScale: 0.4
                                    }
                                    contentItem: Label {
                                        id: presetChipLbl
                                        horizontalAlignment: Text.AlignHCenter
                                        verticalAlignment: Text.AlignVCenter
                                        text: modelData.label
                                        color: presetChip.selected ? Theme.accent : Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        font.weight: presetChip.selected ? Font.DemiBold : Font.Medium
                                    }
                                }
                            }
                        }
                    }

                    // 3. Time Controls per Frequency Preset
                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 8

                        Label {
                            text: botScheduleEditorModal.draftPreset === "custom" ? "Cron 表达式" : "触发时间"
                            color: Theme.inkMuted
                            font.pixelSize: Theme.label
                            font.weight: Font.DemiBold
                        }

                        // Weekly weekday picker (0=周日 .. 6=周六)
                        Flow {
                            visible: botScheduleEditorModal.draftPreset === "weekly"
                            Layout.fillWidth: true
                            spacing: 6

                            Repeater {
                                model: [
                                    { day: 0, label: "周日" },
                                    { day: 1, label: "周一" },
                                    { day: 2, label: "周二" },
                                    { day: 3, label: "周三" },
                                    { day: 4, label: "周四" },
                                    { day: 5, label: "周五" },
                                    { day: 6, label: "周六" }
                                ]
                                delegate: AbstractButton {
                                    id: dowChip
                                    required property var modelData
                                    readonly property bool selected: botScheduleEditorModal.draftDayOfWeek === modelData.day
                                    objectName: "botScheduleWeekday_" + modelData.day
                                    implicitHeight: 32
                                    implicitWidth: Theme.capsuleWidth(32, dowChipLbl.implicitWidth, false, false, 0, 0)
                                    padding: 0
                                    hoverEnabled: true
                                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                                    onClicked: botScheduleEditorModal.draftDayOfWeek = modelData.day
                                    background: Surface {
                                        anchors.fill: parent; anchors.margins: -6; margin: 6
                                        cornerRadius: 16
                                        inset: dowChip.selected || dowChip.down
                                        hovered: dowChip.hovered
                                        focused: dowChip.activeFocus
                                        shadowScale: 0.4
                                    }
                                    contentItem: Label {
                                        id: dowChipLbl
                                        horizontalAlignment: Text.AlignHCenter
                                        verticalAlignment: Text.AlignVCenter
                                        text: modelData.label
                                        color: dowChip.selected ? Theme.accent : Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        font.weight: dowChip.selected ? Font.DemiBold : Font.Medium
                                    }
                                }
                            }
                        }

                        // Hour & Minute steppers (hourly / daily / weekdays / weekly)
                        RowLayout {
                            visible: botScheduleEditorModal.draftPreset === "hourly"
                                || botScheduleEditorModal.draftPreset === "daily"
                                || botScheduleEditorModal.draftPreset === "weekdays"
                                || botScheduleEditorModal.draftPreset === "weekly"
                            Layout.fillWidth: true
                            spacing: 12

                            RowLayout {
                                visible: botScheduleEditorModal.draftPreset !== "hourly"
                                spacing: 8

                                Label {
                                    text: "小时"
                                    color: Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                }

                                ScheduleNumberStepper {
                                    id: hourStepper
                                    objectName: "botScheduleHourStepper"
                                    fieldObjectName: "botScheduleHourField"
                                    minimum: 0
                                    maximum: 23
                                    value: botScheduleEditorModal.draftHour
                                    onValueChanged: if (botScheduleEditorModal.draftHour !== value) botScheduleEditorModal.draftHour = value
                                }
                            }

                            RowLayout {
                                spacing: 8

                                Label {
                                    text: "分钟"
                                    color: Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                }

                                ScheduleNumberStepper {
                                    id: minuteStepper
                                    objectName: "botScheduleMinuteStepper"
                                    fieldObjectName: "botScheduleMinuteField"
                                    minimum: 0
                                    maximum: 59
                                    value: botScheduleEditorModal.draftMinute
                                    onValueChanged: if (botScheduleEditorModal.draftMinute !== value) botScheduleEditorModal.draftMinute = value
                                }
                            }

                            Item { Layout.fillWidth: true }
                        }

                        // Once quick presets + YYYY-MM-DD HH:mm input
                        ColumnLayout {
                            visible: botScheduleEditorModal.draftPreset === "once"
                            Layout.fillWidth: true
                            spacing: 8

                            Flow {
                                Layout.fillWidth: true
                                spacing: 8

                                ActionButton {
                                    objectName: "botScheduleOncePreset_30m"
                                    text: "30 分钟后"
                                    compact: true
                                    pill: true
                                    implicitHeight: 30
                                    font.pixelSize: Theme.caption
                                    onClicked: botScheduleEditorModal.applyOnceOffsetMinutes(30)
                                }

                                ActionButton {
                                    objectName: "botScheduleOncePreset_1h"
                                    text: "1 小时后"
                                    compact: true
                                    pill: true
                                    implicitHeight: 30
                                    font.pixelSize: Theme.caption
                                    onClicked: botScheduleEditorModal.applyOnceOffsetMinutes(60)
                                }

                                ActionButton {
                                    objectName: "botScheduleOncePreset_tomorrow9"
                                    text: "明天 09:00"
                                    compact: true
                                    pill: true
                                    implicitHeight: 30
                                    font.pixelSize: Theme.caption
                                    onClicked: botScheduleEditorModal.applyOnceTomorrowMorning()
                                }
                            }

                            TextField {
                                id: scheduleOnceTimeField
                                objectName: "botScheduleOnceField"
                                Layout.fillWidth: true
                                implicitHeight: 44
                                placeholderText: "YYYY-MM-DD HH:mm"
                                color: botScheduleEditorModal.timeValid ? Theme.ink : Theme.warning
                                placeholderTextColor: Theme.inkFaint
                                font.family: Theme.monoFont
                                font.pixelSize: Theme.body
                                leftPadding: 14
                                rightPadding: 14
                                selectByMouse: true
                                background: Surface {
                                    anchors.fill: parent; anchors.margins: -6; margin: 6
                                    cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.4
                                    focused: scheduleOnceTimeField.activeFocus
                                }
                            }
                        }

                        // Custom 5-field Cron / RRULE + Timezone
                        ColumnLayout {
                            visible: botScheduleEditorModal.draftPreset === "custom"
                            Layout.fillWidth: true
                            spacing: 8

                            TextField {
                                id: scheduleCronField
                                objectName: "botScheduleCronField"
                                Layout.fillWidth: true
                                implicitHeight: 44
                                placeholderText: "0 9 * * 1-5"
                                color: Theme.ink
                                placeholderTextColor: Theme.inkFaint
                                font.family: Theme.monoFont
                                font.pixelSize: Theme.body
                                leftPadding: 14
                                rightPadding: 14
                                selectByMouse: true
                                background: Surface {
                                    anchors.fill: parent; anchors.margins: -6; margin: 6
                                    cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.4
                                    focused: scheduleCronField.activeFocus
                                }
                            }

                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 10

                                Label {
                                    text: "时区"
                                    color: Theme.inkMuted
                                    font.pixelSize: Theme.label
                                    font.weight: Font.Medium
                                }

                                TextField {
                                    id: scheduleTimezoneField
                                    objectName: "botScheduleTimezoneField"
                                    Layout.fillWidth: true
                                    implicitHeight: 40
                                    placeholderText: "America/Los_Angeles"
                                    color: Theme.ink
                                    placeholderTextColor: Theme.inkFaint
                                    font.family: Theme.monoFont
                                    font.pixelSize: Theme.label
                                    leftPadding: 12
                                    rightPadding: 12
                                    selectByMouse: true
                                    background: Surface {
                                        anchors.fill: parent; anchors.margins: -6; margin: 6
                                        cornerRadius: Theme.radiusSm; inset: true; shadowScale: 0.4
                                        focused: scheduleTimezoneField.activeFocus
                                    }
                                }
                            }
                        }
                    }

                    // 4. Action Mode Selector ("foreman" | "worker" | "command")
                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 8

                        Label {
                            text: "执行方式"
                            color: Theme.inkMuted
                            font.pixelSize: Theme.label
                            font.weight: Font.DemiBold
                        }

                        Flow {
                            Layout.fillWidth: true
                            spacing: 8

                            Repeater {
                                model: [
                                    { id: "foreman", label: "唤醒总管" },
                                    { id: "worker", label: "直派工人" },
                                    { id: "command", label: "脚本命令" }
                                ]
                                delegate: AbstractButton {
                                    id: actionKindChip
                                    required property var modelData
                                    readonly property bool selected: botScheduleEditorModal.draftActionKind === modelData.id
                                    objectName: "botScheduleAction_" + modelData.id
                                    implicitHeight: 34
                                    implicitWidth: Theme.capsuleWidth(34, actionKindLbl.implicitWidth, false, false, 0, 0)
                                    padding: 0
                                    hoverEnabled: true
                                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                                    onClicked: botScheduleEditorModal.draftActionKind = modelData.id
                                    background: Surface {
                                        anchors.fill: parent; anchors.margins: -6; margin: 6
                                        cornerRadius: 17
                                        inset: actionKindChip.selected || actionKindChip.down
                                        hovered: actionKindChip.hovered
                                        focused: actionKindChip.activeFocus
                                        shadowScale: 0.4
                                    }
                                    contentItem: Label {
                                        id: actionKindLbl
                                        horizontalAlignment: Text.AlignHCenter
                                        verticalAlignment: Text.AlignVCenter
                                        text: modelData.label
                                        color: actionKindChip.selected ? Theme.accent : Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        font.weight: actionKindChip.selected ? Font.DemiBold : Font.Medium
                                    }
                                }
                            }
                        }

                        // Worker-specific controls: Agent picker + Worktree mode
                        ColumnLayout {
                            visible: botScheduleEditorModal.draftActionKind === "worker"
                            Layout.fillWidth: true
                            spacing: 8

                            Flow {
                                Layout.fillWidth: true
                                spacing: 8

                                AbstractButton {
                                    id: workerAutoChip
                                    readonly property bool selected: botScheduleEditorModal.draftAgentKind === ""
                                    objectName: "botScheduleWorkerAgent_auto"
                                    implicitHeight: 32
                                    implicitWidth: Theme.capsuleWidth(32, workerAutoLbl.implicitWidth, false, false, 0, 0)
                                    padding: 0
                                    hoverEnabled: true
                                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                                    onClicked: botScheduleEditorModal.draftAgentKind = ""
                                    background: Surface {
                                        anchors.fill: parent; anchors.margins: -6; margin: 6
                                        cornerRadius: 16
                                        inset: workerAutoChip.selected || workerAutoChip.down
                                        hovered: workerAutoChip.hovered
                                        focused: workerAutoChip.activeFocus
                                        shadowScale: 0.4
                                    }
                                    contentItem: Label {
                                        id: workerAutoLbl
                                        horizontalAlignment: Text.AlignHCenter
                                        verticalAlignment: Text.AlignVCenter
                                        text: "自动"
                                        color: workerAutoChip.selected ? Theme.accent : Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        font.weight: workerAutoChip.selected ? Font.DemiBold : Font.Medium
                                    }
                                }

                                Repeater {
                                    model: root.availableWorkerAgents
                                    delegate: AbstractButton {
                                        id: workerAgChip
                                        required property string modelData
                                        readonly property bool selected: botScheduleEditorModal.draftAgentKind === modelData
                                        objectName: "botScheduleWorkerAgent_" + modelData
                                        implicitHeight: 32
                                        topPadding: 0
                                        bottomPadding: 0
                                        leftPadding: Theme.capsuleIconPadding(32, 14)
                                        rightPadding: Theme.capsuleTextPadding(32)
                                        hoverEnabled: true
                                        HoverHandler { cursorShape: Qt.PointingHandCursor }
                                        onClicked: botScheduleEditorModal.draftAgentKind = modelData
                                        background: Surface {
                                            anchors.fill: parent; anchors.margins: -6; margin: 6
                                            cornerRadius: 16
                                            inset: workerAgChip.selected || workerAgChip.down
                                            hovered: workerAgChip.hovered
                                            focused: workerAgChip.activeFocus
                                            shadowScale: 0.4
                                        }
                                        contentItem: Row {
                                            spacing: 5
                                            AgentMark {
                                                anchors.verticalCenter: parent.verticalCenter
                                                kind: modelData
                                                width: 14
                                                height: 14
                                            }
                                            Label {
                                                anchors.verticalCenter: parent.verticalCenter
                                                text: root.agentDisplayName(modelData)
                                                color: workerAgChip.selected ? Theme.agent(modelData) : Theme.inkMuted
                                                font.pixelSize: Theme.caption
                                                font.weight: workerAgChip.selected ? Font.DemiBold : Font.Medium
                                            }
                                        }
                                    }
                                }
                            }

                            Flow {
                                Layout.fillWidth: true
                                spacing: 8

                                Repeater {
                                    model: [
                                        { id: "isolated", label: "隔离工作树" },
                                        { id: "existing", label: "复用当前目录" }
                                    ]
                                    delegate: AbstractButton {
                                        id: wtModeChip
                                        required property var modelData
                                        readonly property bool selected: botScheduleEditorModal.draftWorktreeMode === modelData.id
                                        objectName: "botScheduleWorktree_" + modelData.id
                                        implicitHeight: 32
                                        implicitWidth: Theme.capsuleWidth(32, wtModeLbl.implicitWidth, false, false, 0, 0)
                                        padding: 0
                                        hoverEnabled: true
                                        HoverHandler { cursorShape: Qt.PointingHandCursor }
                                        onClicked: botScheduleEditorModal.draftWorktreeMode = modelData.id
                                        background: Surface {
                                            anchors.fill: parent; anchors.margins: -6; margin: 6
                                            cornerRadius: 16
                                            inset: wtModeChip.selected || wtModeChip.down
                                            hovered: wtModeChip.hovered
                                            focused: wtModeChip.activeFocus
                                            shadowScale: 0.4
                                        }
                                        contentItem: Label {
                                            id: wtModeLbl
                                            horizontalAlignment: Text.AlignHCenter
                                            verticalAlignment: Text.AlignVCenter
                                            text: modelData.label
                                            color: wtModeChip.selected ? Theme.accent : Theme.inkMuted
                                            font.pixelSize: Theme.caption
                                            font.weight: wtModeChip.selected ? Font.DemiBold : Font.Medium
                                        }
                                    }
                                }
                            }
                        }

                        // Multiline Prompt field ("foreman" & "worker")
                        ColumnLayout {
                            visible: botScheduleEditorModal.draftActionKind === "foreman"
                                || botScheduleEditorModal.draftActionKind === "worker"
                            Layout.fillWidth: true
                            spacing: 6

                            Label {
                                text: "任务指令"
                                color: Theme.inkMuted
                                font.pixelSize: Theme.label
                                font.weight: Font.DemiBold
                            }

                            ScrollView {
                                Layout.fillWidth: true
                                Layout.preferredHeight: 108
                                clip: true
                                background: Surface {
                                    anchors.fill: parent; anchors.margins: -6; margin: 6
                                    cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.4
                                    focused: schedulePromptArea.activeFocus
                                }
                                TextArea {
                                    id: schedulePromptArea
                                    objectName: "botSchedulePromptField"
                                    wrapMode: TextArea.Wrap
                                    selectByMouse: true
                                    leftPadding: 14; rightPadding: 14; topPadding: 10; bottomPadding: 10
                                    color: Theme.ink
                                    font.pixelSize: Theme.body
                                    placeholderText: "输入触发时执行的任务指令"
                                    placeholderTextColor: Theme.inkFaint
                                    background: null
                                }
                            }
                        }

                        // Shell Command field + optional Folder Picker ("command", and optional folder on "worker")
                        ColumnLayout {
                            visible: botScheduleEditorModal.draftActionKind === "command"
                            Layout.fillWidth: true
                            spacing: 6

                            Label {
                                text: "执行命令"
                                color: Theme.inkMuted
                                font.pixelSize: Theme.label
                                font.weight: Font.DemiBold
                            }

                            TextField {
                                id: scheduleCommandField
                                objectName: "botScheduleCommandField"
                                Layout.fillWidth: true
                                implicitHeight: 44
                                placeholderText: "pnpm test"
                                color: Theme.ink
                                placeholderTextColor: Theme.inkFaint
                                font.family: Theme.monoFont
                                font.pixelSize: Theme.label
                                leftPadding: 14
                                rightPadding: 14
                                selectByMouse: true
                                background: Surface {
                                    anchors.fill: parent; anchors.margins: -6; margin: 6
                                    cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.4
                                    focused: scheduleCommandField.activeFocus
                                }
                            }
                        }

                        ColumnLayout {
                            visible: botScheduleEditorModal.draftActionKind === "command"
                                || (botScheduleEditorModal.draftActionKind === "worker" && root.candidateScheduleDirs.length > 0)
                            Layout.fillWidth: true
                            spacing: 6

                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 8

                                Label {
                                    text: "工作目录"
                                    color: Theme.inkMuted
                                    font.pixelSize: Theme.label
                                    font.weight: Font.DemiBold
                                }

                                Item { Layout.fillWidth: true }

                                ActionButton {
                                    visible: root.liveProjectDirs.length === 0
                                    text: "选择目录"
                                    symbol: "folder"
                                    compact: true
                                    pill: true
                                    implicitHeight: 28
                                    font.pixelSize: Theme.caption
                                    enabled: root.controller !== null
                                    onClicked: {
                                        if (!root.controller) return
                                        const picked = root.controller.pickBotWorktreeRoot(scheduleCwdField.text)
                                        if (picked && picked.length > 0) scheduleCwdField.text = picked
                                    }
                                }
                            }

                            Flow {
                                visible: root.candidateScheduleDirs.length > 0
                                Layout.fillWidth: true
                                spacing: 6

                                Repeater {
                                    model: root.candidateScheduleDirs
                                    delegate: AbstractButton {
                                        id: schedDirChip
                                        required property string modelData
                                        required property int index
                                        readonly property bool selected: root.expandLocalDirPath(scheduleCwdField.text) === root.expandLocalDirPath(modelData)
                                        objectName: "botScheduleDirChip_" + index
                                        implicitHeight: 30
                                        topPadding: 0
                                        bottomPadding: 0
                                        leftPadding: Theme.capsuleIconPadding(30, 13)
                                        rightPadding: Theme.capsuleTextPadding(30)
                                        hoverEnabled: true
                                        ToolTip.visible: hovered
                                        ToolTip.delay: 300
                                        ToolTip.text: root.shortPath(modelData)
                                        HoverHandler { cursorShape: Qt.PointingHandCursor }
                                        onClicked: scheduleCwdField.text = selected ? "" : modelData
                                        background: Surface {
                                            anchors.fill: parent
                                            anchors.margins: -6
                                            margin: 6
                                            cornerRadius: 15
                                            inset: schedDirChip.selected || schedDirChip.down
                                            hovered: schedDirChip.hovered && !schedDirChip.selected
                                            focused: schedDirChip.activeFocus
                                            shadowScale: 0.38
                                        }
                                        contentItem: Row {
                                            spacing: 5
                                            SymbolIcon {
                                                anchors.verticalCenter: parent.verticalCenter
                                                name: "folder"
                                                color: schedDirChip.selected ? Theme.accent : Theme.inkMuted
                                                width: 13
                                                height: 13
                                            }
                                            Label {
                                                anchors.verticalCenter: parent.verticalCenter
                                                text: root.pathBasename(modelData)
                                                color: schedDirChip.selected ? Theme.accent : Theme.inkMuted
                                                font.pixelSize: Theme.caption
                                                font.weight: schedDirChip.selected ? Font.DemiBold : Font.Medium
                                            }
                                        }
                                    }
                                }
                            }

                            TextField {
                                id: scheduleCwdField
                                objectName: "botScheduleCwdField"
                                Layout.fillWidth: true
                                implicitHeight: 40
                                placeholderText: root.liveProjectDirs.length > 0 ? root.shortPath(root.liveProjectDirs[0]) : "默认工作目录"
                                color: Theme.ink
                                placeholderTextColor: Theme.inkFaint
                                font.family: Theme.monoFont
                                font.pixelSize: Theme.caption
                                leftPadding: 12
                                rightPadding: 12
                                selectByMouse: true
                                background: Surface {
                                    anchors.fill: parent; anchors.margins: -6; margin: 6
                                    cornerRadius: Theme.radiusSm; inset: true; shadowScale: 0.4
                                    focused: scheduleCwdField.activeFocus
                                }
                            }
                        }
                    }

                    // 5. Collapsible Precheck (Optional)
                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 8

                        AbstractButton {
                            id: precheckHeaderBtn
                            objectName: "botSchedulePrecheckToggle"
                            Layout.fillWidth: true
                            implicitHeight: 34
                            padding: 0
                            hoverEnabled: true
                            HoverHandler { cursorShape: Qt.PointingHandCursor }
                            onClicked: botScheduleEditorModal.precheckExpanded = !botScheduleEditorModal.precheckExpanded
                            background: Rectangle {
                                radius: Theme.radiusSm
                                color: precheckHeaderBtn.hovered ? Theme.surfaceLift : "transparent"
                            }
                            contentItem: RowLayout {
                                spacing: 6
                                SymbolIcon {
                                    Layout.preferredWidth: 14
                                    Layout.preferredHeight: 14
                                    name: botScheduleEditorModal.precheckExpanded ? "keyboard_arrow_down" : "chevron_right"
                                    color: Theme.inkMuted
                                }
                                Label {
                                    text: "前置检查（可选）"
                                    color: Theme.inkMuted
                                    font.pixelSize: Theme.label
                                    font.weight: Font.DemiBold
                                }
                                Rectangle {
                                    visible: !botScheduleEditorModal.precheckExpanded && schedulePrecheckField.text.trim().length > 0
                                    width: 6
                                    height: 6
                                    radius: 3
                                    color: Theme.accent
                                }
                                Item { Layout.fillWidth: true }
                            }
                        }

                        ColumnLayout {
                            visible: botScheduleEditorModal.precheckExpanded
                            Layout.fillWidth: true
                            spacing: 6

                            Label {
                                text: "前置检查命令"
                                color: Theme.inkMuted
                                font.pixelSize: Theme.caption
                                font.weight: Font.Medium
                            }

                            TextField {
                                id: schedulePrecheckField
                                objectName: "botSchedulePrecheckField"
                                Layout.fillWidth: true
                                implicitHeight: 42
                                placeholderText: "git status --porcelain | grep -q ."
                                color: Theme.ink
                                placeholderTextColor: Theme.inkFaint
                                font.family: Theme.monoFont
                                font.pixelSize: Theme.caption
                                leftPadding: 12
                                rightPadding: 12
                                selectByMouse: true
                                background: Surface {
                                    anchors.fill: parent; anchors.margins: -6; margin: 6
                                    cornerRadius: Theme.radiusSm; inset: true; shadowScale: 0.4
                                    focused: schedulePrecheckField.activeFocus
                                }
                            }
                        }
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                Item { Layout.fillWidth: true }

                ActionButton {
                    objectName: "botScheduleCancelButton"
                    text: "取消"
                    implicitHeight: 40
                    onClicked: botScheduleEditorModal.close()
                }

                ActionButton {
                    objectName: "botScheduleSaveButton"
                    text: "保存"
                    primary: true
                    implicitHeight: 40
                    enabled: botScheduleEditorModal.canSave
                    onClicked: botScheduleEditorModal.submitSchedule()
                }
            }
        }
    }
}
