import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Orbis.Host

ColumnLayout {
    id: root
    objectName: "orbisBotPane"
    required property var controller
    readonly property var snapshot: controller && controller.hostBot ? controller.hostBot : ({})
    readonly property var availableAgents: (snapshot.availableAgents && snapshot.availableAgents.length > 0)
        ? snapshot.availableAgents : ["claude", "codex", "pi", "dsh", "opencode", "hermes"]
    readonly property var dispatchItems: snapshot.items || []
    readonly property var activityKinds: controller ? (controller.activityKinds || []) : []
    readonly property bool busyWrite: !controller || !controller.bridgeReady || activityKinds.indexOf("bot") >= 0
    readonly property bool reading: activityKinds.indexOf("botRead") >= 0

    // Active top-level workspace tab: 0 = 任务与状态, 1 = 运行配置, 2 = 准则与记忆
    property int activeTab: 0
    // Task filter: "all" | "active" | "done"
    property string taskFilter: "all"
    // Document editor tab: 0 = SOUL.md, 1 = MEMORY.md
    property int activeDocTab: 0

    // Authoritative snapshot-backed fields for instant-save controls
    readonly property bool liveEnabled: snapshot.enabled !== false
    readonly property bool liveAllowDelegation: snapshot.allowApprovalDelegation === true
    readonly property bool liveAutoTidyUp: snapshot.autoTidyUp !== false
    readonly property bool liveLookAroundEnabled: snapshot.lookAroundEnabled === true
    readonly property int liveLookAroundInterval: Number(snapshot.lookAroundIntervalMinutes || 120)
    readonly property string liveName: snapshot.name || "Orbis Bot"
    readonly property string liveAgent: snapshot.agentKind || (availableAgents.length > 0 ? availableAgents[0] : "codex")
    readonly property string liveSpawnMode: snapshot.spawnMode || "auto"
    readonly property string liveHomeDir: snapshot.homeDir || ""
    readonly property string liveWorktreeRoot: snapshot.worktreeRoot || ""

    // Document draft state (explicit save only for SOUL.md / MEMORY.md)
    property string draftSoul: ""
    property string draftMemory: ""
    property string savedSoul: ""
    property string savedMemory: ""
    property int loadedRevision: -1

    readonly property bool docsDirty: loadedRevision >= 0 && (draftSoul !== savedSoul || draftMemory !== savedMemory)
    readonly property int runningCount: {
        let count = 0
        for (let i = 0; i < dispatchItems.length; ++i) {
            if (dispatchItems[i].status === "running") count++
        }
        return Math.max(count, Number(snapshot.runningCount || 0))
    }
    readonly property int needsYouCount: {
        let count = 0
        for (let i = 0; i < dispatchItems.length; ++i) {
            if (dispatchItems[i].status === "needs_you") count++
        }
        return Math.max(count, Number(snapshot.needsYouCount || 0))
    }
    readonly property int completedCount: {
        let count = 0
        for (let i = 0; i < dispatchItems.length; ++i) {
            const st = dispatchItems[i].status
            if (st === "completed" || st === "failed") count++
        }
        return count
    }
    readonly property var filteredDispatchItems: {
        if (taskFilter === "all") return dispatchItems
        const out = []
        for (let i = 0; i < dispatchItems.length; ++i) {
            const st = dispatchItems[i].status
            const isActive = st === "running" || st === "needs_you"
            if ((taskFilter === "active" && isActive) || (taskFilter === "done" && !isActive)) {
                out.push(dispatchItems[i])
            }
        }
        return out
    }

    spacing: 16

    function agentDisplayName(kind) {
        switch (kind) {
        case "claude": return "Claude Code"
        case "codex": return "Codex"
        case "codexDesktop": return "Codex Desktop"
        case "pi": return "Pi"
        case "dsh": return "DeepSeek"
        case "dshDesktop": return "DeepSeek Desktop"
        case "opencode": return "OpenCode"
        case "hermes": return "Hermes"
        case "openclaw": return "OpenClaw"
        case "agy": return "Antigravity"
        case "kimi": return "Kimi Code"
        default: return kind || "Agent"
        }
    }

    function shortPath(path) {
        if (!path) return ""
        const m = path.match(/^\/Users\/[^/]+(\/.*)?$/)
        if (m) return "~" + (m[1] || "")
        return path
    }

    function syncFromSnapshot() {
        const rev = snapshot.revision !== undefined ? Number(snapshot.revision) : -1
        if (rev < 0 || rev === loadedRevision) return
        const nextSoul = snapshot.soul || ""
        const nextMemory = snapshot.memory || ""
        // Preserve unsaved local document edits when only runtime/config fields changed
        if (loadedRevision < 0 || !docsDirty) {
            draftSoul = nextSoul
            draftMemory = nextMemory
        }
        savedSoul = nextSoul
        savedMemory = nextMemory
        loadedRevision = rev
    }

    function savePatch(patch) {
        if (busyWrite || loadedRevision < 0) return
        const payload = { expectedRevision: loadedRevision }
        const keys = Object.keys(patch)
        for (let i = 0; i < keys.length; ++i) {
            payload[keys[i]] = patch[keys[i]]
        }
        controller.saveBot(payload)
    }

    function saveDocs() {
        if (busyWrite || loadedRevision < 0 || !docsDirty) return
        controller.saveBot({
            expectedRevision: loadedRevision,
            soul: draftSoul,
            memory: draftMemory
        })
    }

    function discardDocs() {
        draftSoul = savedSoul
        draftMemory = savedMemory
    }

    function statusText() {
        if (!liveEnabled) return "未启用"
        if (needsYouCount > 0) return needsYouCount + " 个等待审批"
        if (runningCount > 0) return runningCount + " 个运行中"
        if (snapshot.status === "running") return "运行中"
        return "空闲"
    }

    function statusColor() {
        if (!liveEnabled) return Theme.inkFaint
        if (needsYouCount > 0 || snapshot.status === "needs_you") return Theme.warning
        if (runningCount > 0 || snapshot.status === "running") return Theme.success
        return Theme.inkMuted
    }

    function itemStatusLabel(status) {
        if (status === "needs_you") return "待你处理"
        if (status === "running") return "运行中"
        if (status === "failed") return "失败"
        return "已完成"
    }

    function itemStatusColor(status) {
        if (status === "needs_you") return Theme.warning
        if (status === "running") return Theme.success
        if (status === "failed") return Theme.danger
        return Theme.inkMuted
    }

    Component.onCompleted: {
        if (controller && controller.bridgeReady && snapshot.revision === undefined) {
            controller.loadBot()
        }
        syncFromSnapshot()
    }

    Connections {
        target: root.controller
        function onHostBotChanged() {
            root.syncFromSnapshot()
        }
    }

    Shortcut {
        sequences: [StandardKey.Save]
        enabled: root.visible && root.activeTab === 2 && root.docsDirty && !root.busyWrite
        onActivated: root.saveDocs()
    }

    // ─── 1. Compact Status & Instant Control Bar ─────────────────────────────
    Card {
        objectName: "botHeaderCard"
        Layout.fillWidth: true
        padding: 16
        contentWidth: availableWidth
        contentHeight: headerRow.implicitHeight

        RowLayout {
            id: headerRow
            width: parent.width
            spacing: 12

            // Status pill
            Rectangle {
                implicitHeight: 34
                implicitWidth: statusPillRow.implicitWidth + 22
                radius: 17
                color: Qt.alpha(root.statusColor(), Theme.dark ? 0.16 : 0.10)
                border.width: 1
                border.color: Qt.alpha(root.statusColor(), 0.28)
                RowLayout {
                    id: statusPillRow
                    anchors.centerIn: parent
                    spacing: 8
                    StatusDot {
                        color: root.statusColor()
                        idle: !root.liveEnabled || (root.snapshot.status !== "running" && root.runningCount === 0 && root.needsYouCount === 0)
                        syncing: root.liveEnabled && root.needsYouCount === 0 && (root.snapshot.status === "running" || root.runningCount > 0)
                    }
                    Label {
                        objectName: "botStatusLabel"
                        text: root.statusText()
                        color: root.statusColor()
                        font.pixelSize: Theme.label
                        font.weight: Font.DemiBold
                        font.features: ({ "tnum": 1 })
                    }
                }
            }

            // Current Agent pill
            Rectangle {
                implicitHeight: 34
                implicitWidth: agentPillRow.implicitWidth + 20
                radius: 17
                color: Theme.surfaceLift
                border.width: 1
                border.color: Theme.hairline
                RowLayout {
                    id: agentPillRow
                    anchors.centerIn: parent
                    spacing: 7
                    AgentMark {
                        kind: root.liveAgent
                        width: 16
                        height: 16
                    }
                    Label {
                        text: root.agentDisplayName(root.liveAgent)
                        color: Theme.ink
                        font.pixelSize: Theme.label
                        font.weight: Font.Medium
                    }
                }
            }

            // Shortened home directory path
            Label {
                visible: root.liveHomeDir.length > 0
                text: root.shortPath(root.liveHomeDir)
                color: Theme.inkMuted
                font.family: "monospace"
                font.pixelSize: Theme.caption
                elide: Text.ElideMiddle
                Layout.fillWidth: true
            }
            Item {
                visible: root.liveHomeDir.length === 0
                Layout.fillWidth: true
            }

            // Master power toggle (instant save)
            AgentLatch {
                objectName: "toggleBotEnabledBtn"
                powered: root.liveEnabled
                enabled: !root.busyWrite && root.loadedRevision >= 0
                onClicked: root.savePatch({ enabled: !root.liveEnabled })
            }

            ActionButton {
                objectName: "openBotDirBtn"
                text: "打开目录"
                symbol: "folder"
                implicitHeight: 40
                enabled: root.liveHomeDir.length > 0
                onClicked: root.controller.openBotPath(root.liveHomeDir)
            }

            ActionButton {
                objectName: "refreshBotBtn"
                text: "刷新"
                symbol: "refresh"
                implicitHeight: 40
                enabled: root.controller && root.controller.bridgeReady && !root.reading
                loading: root.reading
                onClicked: root.controller.loadBot()
            }

            ActionButton {
                objectName: "resetBotBtn"
                text: "开启新对话"
                implicitHeight: 40
                enabled: !root.busyWrite && root.loadedRevision >= 0
                onClicked: confirmResetPopup.open()
            }
        }
    }

    // ─── 2. Three-Segment Workspace Navigation ───────────────────────────────
    Item {
        objectName: "botTabBar"
        Layout.fillWidth: true
        implicitHeight: 54

        Surface {
            anchors.horizontalCenter: parent.horizontalCenter
            anchors.verticalCenter: parent.verticalCenter
            width: Math.min(parent.width, 468)
            height: 52
            cornerRadius: 20
            inset: true
            margin: 6
            shadowScale: 0.45

            RowLayout {
                anchors.fill: parent
                anchors.margins: 10
                spacing: 4

                Repeater {
                    model: [
                        { idx: 0, id: "tasks", label: "任务与状态", badge: root.needsYouCount > 0 ? root.needsYouCount : root.runningCount, warn: root.needsYouCount > 0 },
                        { idx: 1, id: "config", label: "运行配置", badge: 0, warn: false },
                        { idx: 2, id: "docs", label: "准则与记忆", badge: root.docsDirty ? -1 : 0, warn: root.docsDirty }
                    ]
                    delegate: AbstractButton {
                        required property var modelData
                        readonly property bool selected: root.activeTab === modelData.idx
                        objectName: "botTab_" + modelData.id
                        Layout.fillWidth: true
                        Layout.fillHeight: true
                        padding: 0
                        hoverEnabled: true
                        Accessible.role: Accessible.PageTab
                        Accessible.name: modelData.label
                        onClicked: root.activeTab = modelData.idx

                        background: Rectangle {
                            radius: 16
                            color: selected ? Theme.surfaceTop : (parent.hovered ? Qt.alpha(Theme.surfaceTop, 0.5) : "transparent")
                            border.width: selected ? 1 : 0
                            border.color: selected ? Qt.alpha(Theme.hairline, 0.8) : "transparent"
                            Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                        }

                        contentItem: Item {
                            Row {
                                anchors.centerIn: parent
                                spacing: 6
                            Label {
                                anchors.verticalCenter: parent.verticalCenter
                                text: modelData.label
                                color: selected ? Theme.accent : Theme.inkMuted
                                font.pixelSize: Theme.label
                                font.weight: selected ? Font.DemiBold : Font.Medium
                            }
                            Rectangle {
                                visible: modelData.badge > 0
                                anchors.verticalCenter: parent.verticalCenter
                                height: 18
                                width: Math.max(18, badgeNum.implicitWidth + 10)
                                radius: 9
                                color: modelData.warn ? Theme.warning : Theme.accent
                                Label {
                                    id: badgeNum
                                    anchors.centerIn: parent
                                    text: String(modelData.badge)
                                    color: Theme.value("#ffffff", "#16233a", "#ffffff", "#173322")
                                    font.pixelSize: 11
                                    font.weight: Font.DemiBold
                                    font.features: ({ "tnum": 1 })
                                }
                            }
                                Rectangle {
                                    visible: modelData.badge < 0
                                    anchors.verticalCenter: parent.verticalCenter
                                    width: 7
                                    height: 7
                                    radius: 3.5
                                    color: Theme.warning
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // ─── Tab 0: 任务与状态 ────────────────────────────────────────────────────
    ColumnLayout {
        objectName: "botTasksSection"
        visible: root.activeTab === 0
        Layout.fillWidth: true
        spacing: 16

        // 3 compact KPI cards
        RowLayout {
            Layout.fillWidth: true
            spacing: 14

            Repeater {
                model: [
                    { key: "running", label: "运行中", value: root.runningCount, tone: Theme.success },
                    { key: "needs_you", label: "待你处理", value: root.needsYouCount, tone: root.needsYouCount > 0 ? Theme.warning : Theme.inkMuted },
                    { key: "completed", label: "已完成", value: root.completedCount, tone: Theme.ink }
                ]
                delegate: Card {
                    required property var modelData
                    objectName: "botMetric_" + modelData.key
                    Layout.fillWidth: true
                    padding: 16
                    contentWidth: availableWidth
                    contentHeight: metricCol.implicitHeight

                    ColumnLayout {
                        id: metricCol
                        width: parent.width
                        spacing: 6
                        Label {
                            text: modelData.label
                            color: Theme.inkMuted
                            font.pixelSize: Theme.label
                            font.weight: Font.Medium
                        }
                        Label {
                            text: String(modelData.value)
                            color: modelData.tone
                            font.pixelSize: Theme.display
                            font.weight: Font.DemiBold
                            font.features: ({ "tnum": 1 })
                        }
                    }
                }
            }
        }

        // Dispatched worker tasks card
        Card {
            objectName: "botDispatchCard"
            Layout.fillWidth: true
            padding: 20
            contentWidth: availableWidth
            contentHeight: dispatchCol.implicitHeight

            ColumnLayout {
                id: dispatchCol
                width: parent.width
                spacing: 14

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 10

                    Label {
                        text: "派发子任务"
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        font.weight: Font.DemiBold
                    }

                    // Status filter pills
                    RowLayout {
                        spacing: 6
                        Repeater {
                            model: [
                                { id: "all", label: "全部" },
                                { id: "active", label: "进行中" },
                                { id: "done", label: "已完成" }
                            ]
                            delegate: AbstractButton {
                                required property var modelData
                                readonly property bool selected: root.taskFilter === modelData.id
                                objectName: "botTaskFilter_" + modelData.id
                                implicitHeight: 30
                                implicitWidth: filterLbl.implicitWidth + 24
                                padding: 0
                                hoverEnabled: true
                                onClicked: root.taskFilter = modelData.id
                                background: Rectangle {
                                    radius: 15
                                    color: selected ? Theme.accentSoft : (parent.hovered ? Theme.surfaceLift : "transparent")
                                    border.width: 1
                                    border.color: selected ? Qt.alpha(Theme.accent, 0.35) : Theme.hairline
                                }
                                contentItem: Label {
                                    id: filterLbl
                                    horizontalAlignment: Text.AlignHCenter
                                    verticalAlignment: Text.AlignVCenter
                                    text: modelData.label
                                    color: selected ? Theme.accent : Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                    font.weight: selected ? Font.DemiBold : Font.Normal
                                }
                            }
                        }
                    }

                    Item { Layout.fillWidth: true }

                    ActionButton {
                        objectName: "clearCompletedBotBtn"
                        visible: root.completedCount > 0
                        text: "清理已完成"
                        implicitHeight: 36
                        enabled: !root.busyWrite
                        onClicked: root.controller.clearCompletedBotItems()
                    }
                }

                // Empty state
                ColumnLayout {
                    visible: root.filteredDispatchItems.length === 0
                    Layout.fillWidth: true
                    Layout.topMargin: 16
                    Layout.bottomMargin: 16
                    spacing: 8

                    SymbolIcon {
                        Layout.alignment: Qt.AlignHCenter
                        Layout.preferredWidth: 28
                        Layout.preferredHeight: 28
                        name: "account_tree"
                        color: Theme.inkFaint
                    }
                    Label {
                        Layout.alignment: Qt.AlignHCenter
                        text: root.dispatchItems.length === 0 ? "暂无派发子任务" : "当前筛选下暂无子任务"
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        font.weight: Font.Medium
                    }

                }

                // Task cards
                Repeater {
                    model: root.filteredDispatchItems
                    delegate: Rectangle {
                        required property var modelData
                        readonly property bool needsYou: modelData.status === "needs_you"
                        readonly property bool hasPrompt: Boolean(modelData.pendingPrompt && String(modelData.pendingPrompt).trim().length > 0)
                        readonly property bool hasSummary: Boolean(modelData.summary && String(modelData.summary).trim().length > 0)
                        objectName: "botItem_" + (modelData.id || "")
                        Layout.fillWidth: true
                        implicitHeight: itemCol.implicitHeight + 24
                        radius: Theme.radiusMd
                        color: Theme.surfaceTop
                        border.width: 1
                        border.color: needsYou ? Qt.alpha(Theme.warning, 0.45) : Theme.hairline

                        ColumnLayout {
                            id: itemCol
                            anchors.fill: parent
                            anchors.margins: 14
                            spacing: 10

                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 12

                                AgentMark {
                                    kind: modelData.agentKind || "codex"
                                    width: 22
                                    height: 22
                                }

                                ColumnLayout {
                                    Layout.fillWidth: true
                                    spacing: 3

                                    RowLayout {
                                        Layout.fillWidth: true
                                        spacing: 8
                                        Label {
                                            text: modelData.title || ""
                                            color: Theme.ink
                                            font.pixelSize: Theme.body
                                            font.weight: Font.DemiBold
                                            elide: Text.ElideRight
                                            Layout.fillWidth: true
                                        }
                                        Rectangle {
                                            implicitHeight: 24
                                            implicitWidth: stRow.implicitWidth + 16
                                            radius: 12
                                            color: Qt.alpha(root.itemStatusColor(modelData.status), Theme.dark ? 0.18 : 0.10)
                                            RowLayout {
                                                id: stRow
                                                anchors.centerIn: parent
                                                spacing: 6
                                                StatusDot {
                                                    color: root.itemStatusColor(modelData.status)
                                                    idle: modelData.status === "completed" || modelData.status === "failed"
                                                    syncing: modelData.status === "running"
                                                }
                                                Label {
                                                    text: root.itemStatusLabel(modelData.status)
                                                    color: root.itemStatusColor(modelData.status)
                                                    font.pixelSize: Theme.caption
                                                    font.weight: Font.Medium
                                                }
                                            }
                                        }
                                    }

                                    Label {
                                        text: root.agentDisplayName(modelData.agentKind) + "  " + (modelData.branch || root.shortPath(modelData.cwd || ""))
                                        color: Theme.inkMuted
                                        font.family: "monospace"
                                        font.pixelSize: Theme.caption
                                        elide: Text.ElideMiddle
                                        Layout.fillWidth: true
                                    }
                                }

                                ActionButton {
                                    visible: Boolean(modelData.cwd)
                                    text: "目录"
                                    symbol: "folder"
                                    implicitHeight: 36
                                    implicitWidth: 88
                                    onClicked: root.controller.openBotPath(modelData.cwd)
                                }

                                ActionButton {
                                    objectName: "dismissBotItem_" + (modelData.id || "")
                                    text: "移除"
                                    implicitHeight: 36
                                    implicitWidth: 76
                                    enabled: !root.busyWrite
                                    onClicked: root.controller.dismissBotItem(modelData.id)
                                }
                            }

                            // Worker reverse-question callout (pendingPrompt)
                            Rectangle {
                                visible: hasPrompt
                                Layout.fillWidth: true
                                implicitHeight: promptRow.implicitHeight + 16
                                radius: Theme.radiusSm
                                color: Qt.alpha(Theme.warning, Theme.dark ? 0.16 : 0.10)
                                border.width: 1
                                border.color: Qt.alpha(Theme.warning, 0.35)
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

                            // Completed summary block
                            Label {
                                visible: hasSummary && !hasPrompt
                                text: String(modelData.summary || "")
                                color: Theme.inkMuted
                                font.pixelSize: Theme.label
                                wrapMode: Text.WordWrap
                                Layout.fillWidth: true
                            }
                        }
                    }
                }
            }
        }
    }

    // ─── Tab 1: 运行配置 (Instant-Save) ───────────────────────────────────────
    Card {
        objectName: "botConfigCard"
        visible: root.activeTab === 1
        Layout.fillWidth: true
        padding: 20
        contentWidth: availableWidth
        contentHeight: configCol.implicitHeight

        ColumnLayout {
            id: configCol
            width: parent.width
            spacing: 20

            // Section A: Agent selector grid
            ColumnLayout {
                Layout.fillWidth: true
                spacing: 10

                Label {
                    text: "承载 Agent"
                    color: Theme.ink
                    font.pixelSize: Theme.body
                    font.weight: Font.DemiBold
                }

                GridLayout {
                    Layout.fillWidth: true
                    columns: 3
                    columnSpacing: 12
                    rowSpacing: 12

                    Repeater {
                        model: root.availableAgents
                        delegate: AbstractButton {
                            required property string modelData
                            readonly property bool selected: root.liveAgent === modelData
                            objectName: "botAgent_" + modelData
                            Layout.fillWidth: true
                            implicitHeight: 68
                            leftPadding: 16
                            rightPadding: 16
                            topPadding: 0
                            bottomPadding: 0
                            enabled: !root.busyWrite && root.loadedRevision >= 0
                            hoverEnabled: true
                            onClicked: if (root.snapshot.agentKind !== modelData) root.savePatch({ agentKind: modelData })

                            background: Surface {
                                anchors.fill: parent
                                anchors.margins: -8
                                margin: 8
                                cornerRadius: Theme.radiusMd
                                inset: parent.down
                                hovered: parent.hovered
                                disabled: !parent.enabled
                                focused: selected
                            }

                            contentItem: RowLayout {
                                spacing: 12

                                AgentMark {
                                    kind: modelData
                                    width: 24
                                    height: 24
                                }

                                Label {
                                    text: root.agentDisplayName(modelData)
                                    color: selected ? Theme.accent : Theme.ink
                                    font.pixelSize: Theme.body
                                    font.weight: selected ? Font.DemiBold : Font.Medium
                                    elide: Text.ElideRight
                                    Layout.fillWidth: true
                                }

                                SymbolIcon {
                                    visible: selected
                                    name: "check_circle"
                                    color: Theme.accent
                                    Layout.preferredWidth: 18
                                    Layout.preferredHeight: 18
                                }
                            }
                        }
                    }
                }
            }

            Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline }

            // Section B: Policy & Execution rows (all instant-save)
            ColumnLayout {
                Layout.fillWidth: true
                spacing: 16

                Label {
                    text: "权限与执行策略"
                    color: Theme.ink
                    font.pixelSize: Theme.body
                    font.weight: Font.DemiBold
                }

                // Row 1: Delegation toggle
                RowLayout {
                    Layout.fillWidth: true
                    spacing: 14
                    Label {
                        text: "允许 Bot 代批低风险权限"
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        font.weight: Font.Medium
                        Layout.fillWidth: true
                    }
                    AgentLatch {
                        objectName: "toggleBotDelegationBtn"
                        powered: root.liveAllowDelegation
                        enabled: !root.busyWrite && root.loadedRevision >= 0
                        onClicked: root.savePatch({ allowApprovalDelegation: !root.liveAllowDelegation })
                    }
                }

                Rectangle { Layout.fillWidth: true; height: 1; color: Qt.alpha(Theme.hairline, 0.7) }

                // Row 2: Default spawn mode segmented control
                RowLayout {
                    Layout.fillWidth: true
                    spacing: 14
                    Label {
                        text: "子任务默认启动方式"
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        font.weight: Font.Medium
                    }

                    Item { Layout.fillWidth: true }

                    Item {
                        Layout.preferredHeight: 48
                        Layout.preferredWidth: spawnRow.implicitWidth + 20
                        Surface {
                            anchors.fill: parent
                            cornerRadius: 18
                            inset: true
                            margin: 5
                            shadowScale: 0.4
                        }
                        RowLayout {
                            id: spawnRow
                            anchors.centerIn: parent
                            spacing: 4
                            Repeater {
                                model: [
                                    { id: "auto", label: "自动" },
                                    { id: "headless", label: "后台无头" },
                                    { id: "tui", label: "终端窗口" }
                                ]
                                delegate: AbstractButton {
                                    required property var modelData
                                    readonly property bool selected: root.liveSpawnMode === modelData.id
                                    objectName: "botSpawn_" + modelData.id
                                    implicitHeight: 30
                                    implicitWidth: spawnLbl.implicitWidth + 24
                                    padding: 0
                                    enabled: !root.busyWrite && root.loadedRevision >= 0
                                    hoverEnabled: true
                                    onClicked: if (!selected) root.savePatch({ spawnMode: modelData.id })
                                    background: Rectangle {
                                        radius: 15
                                        color: selected ? Theme.accent : (parent.hovered ? Theme.surfaceTop : "transparent")
                                    }
                                    contentItem: Label {
                                        id: spawnLbl
                                        horizontalAlignment: Text.AlignHCenter
                                        verticalAlignment: Text.AlignVCenter
                                        text: modelData.label
                                        color: selected ? Theme.value("#ffffff", "#16233a", "#ffffff", "#173322") : Theme.inkMuted
                                        font.pixelSize: Theme.label
                                        font.weight: selected ? Font.DemiBold : Font.Normal
                                    }
                                }
                            }
                        }
                    }
                }

                Rectangle { Layout.fillWidth: true; height: 1; color: Qt.alpha(Theme.hairline, 0.7) }

                // Row 3: Auto Tidy-up toggle (instant-save, default ON)
                RowLayout {
                    Layout.fillWidth: true
                    spacing: 14
                    Label {
                        text: "自动整理记忆"
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        font.weight: Font.Medium
                        Layout.fillWidth: true
                    }
                    AgentLatch {
                        objectName: "toggleBotAutoTidyBtn"
                        powered: root.liveAutoTidyUp
                        enabled: !root.busyWrite && root.loadedRevision >= 0
                        onClicked: root.savePatch({ autoTidyUp: !root.liveAutoTidyUp })
                    }
                }

                Rectangle { Layout.fillWidth: true; height: 1; color: Qt.alpha(Theme.hairline, 0.7) }

                // Row 4: Scheduled Look around toggle + interval selector (instant-save, default OFF)
                RowLayout {
                    Layout.fillWidth: true
                    spacing: 14
                    Label {
                        text: "定时巡检"
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        font.weight: Font.Medium
                    }
                    Item { Layout.fillWidth: true }
                    Item {
                        visible: root.liveLookAroundEnabled
                        Layout.preferredHeight: 42
                        Layout.preferredWidth: lookIntervalRow.implicitWidth + 16
                        Surface {
                            anchors.fill: parent
                            cornerRadius: 16
                            inset: true
                            margin: 4
                            shadowScale: 0.4
                        }
                        RowLayout {
                            id: lookIntervalRow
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
                                    implicitHeight: 28
                                    implicitWidth: ivLbl.implicitWidth + 20
                                    padding: 0
                                    enabled: !root.busyWrite && root.loadedRevision >= 0
                                    hoverEnabled: true
                                    onClicked: if (!selected) root.savePatch({ lookAroundIntervalMinutes: modelData.mins })
                                    background: Rectangle {
                                        radius: 14
                                        color: selected ? Theme.accent : (parent.hovered ? Theme.surfaceTop : "transparent")
                                    }
                                    contentItem: Label {
                                        id: ivLbl
                                        horizontalAlignment: Text.AlignHCenter
                                        verticalAlignment: Text.AlignVCenter
                                        text: modelData.label
                                        color: selected ? Theme.value("#ffffff", "#16233a", "#ffffff", "#173322") : Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        font.weight: selected ? Font.DemiBold : Font.Normal
                                    }
                                }
                            }
                        }
                    }
                    AgentLatch {
                        objectName: "toggleBotLookAroundBtn"
                        powered: root.liveLookAroundEnabled
                        enabled: !root.busyWrite && root.loadedRevision >= 0
                        onClicked: root.savePatch({ lookAroundEnabled: !root.liveLookAroundEnabled })
                    }
                }
            }
        }
    }

    // ─── Tab 2: 准则与记忆 (Spacious Document Workbench) ──────────────────────
    Card {
        objectName: "botDocsCard"
        visible: root.activeTab === 2
        Layout.fillWidth: true
        padding: 20
        contentWidth: availableWidth
        contentHeight: docsCol.implicitHeight

        ColumnLayout {
            id: docsCol
            width: parent.width
            spacing: 14

            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                // Sub-tabs: SOUL.md vs MEMORY.md
                Item {
                    Layout.preferredHeight: 46
                    Layout.preferredWidth: docTabRow.implicitWidth + 20
                    Surface {
                        anchors.fill: parent
                        cornerRadius: 18
                        inset: true
                        margin: 5
                        shadowScale: 0.4
                    }
                    RowLayout {
                        id: docTabRow
                        anchors.centerIn: parent
                        spacing: 4
                        Repeater {
                            model: [
                                { idx: 0, id: "soul", label: "行事准则 SOUL.md", dirty: root.draftSoul !== root.savedSoul },
                                { idx: 1, id: "memory", label: "长期记忆 MEMORY.md", dirty: root.draftMemory !== root.savedMemory }
                            ]
                            delegate: AbstractButton {
                                required property var modelData
                                readonly property bool selected: root.activeDocTab === modelData.idx
                                objectName: "botDocTab_" + modelData.id
                                implicitHeight: 30
                                implicitWidth: docPillRow.implicitWidth + 24
                                padding: 0
                                hoverEnabled: true
                                onClicked: root.activeDocTab = modelData.idx
                                background: Rectangle {
                                    radius: 15
                                    color: selected ? Theme.surfaceTop : (parent.hovered ? Qt.alpha(Theme.surfaceTop, 0.5) : "transparent")
                                    border.width: selected ? 1 : 0
                                    border.color: selected ? Qt.alpha(Theme.hairline, 0.8) : "transparent"
                                }
                                contentItem: Item {
                                    Row {
                                        id: docPillRow
                                        anchors.centerIn: parent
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

                Item { Layout.fillWidth: true }

                Label {
                    text: (root.activeDocTab === 0 ? root.draftSoul.length : root.draftMemory.length) + " 字符"
                    color: Theme.inkMuted
                    font.pixelSize: Theme.caption
                    font.features: ({ "tnum": 1 })
                }

                ActionButton {
                    objectName: "openDocExternalBtn"
                    text: "外部打开"
                    symbol: "open_in_new"
                    implicitHeight: 36
                    enabled: root.liveHomeDir.length > 0
                    onClicked: {
                        const fileName = root.activeDocTab === 0 ? "SOUL.md" : "MEMORY.md"
                        root.controller.openBotPath(root.liveHomeDir + "/" + fileName)
                    }
                }
            }

            // Generous 380px editor area keeping both editors mounted
            StackLayout {
                Layout.fillWidth: true
                Layout.preferredHeight: 380
                currentIndex: root.activeDocTab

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
                        focused: soulEditor.activeFocus
                    }
                    TextArea {
                        id: soulEditor
                        objectName: "botSoulEditor"
                        text: root.draftSoul
                        onTextChanged: if (text !== root.draftSoul) root.draftSoul = text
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
                        focused: memoryEditor.activeFocus
                    }
                    TextArea {
                        id: memoryEditor
                        objectName: "botMemoryEditor"
                        text: root.draftMemory
                        onTextChanged: if (text !== root.draftMemory) root.draftMemory = text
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
            }

            // Explicit dirty-state footer bar
            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                StatusDot {
                    color: root.docsDirty ? Theme.warning : Theme.success
                    idle: !root.docsDirty
                }
                Label {
                    text: root.docsDirty ? "未保存" : "已同步"
                    color: root.docsDirty ? Theme.warning : Theme.inkMuted
                    font.pixelSize: Theme.label
                }

                Item { Layout.fillWidth: true }

                ActionButton {
                    objectName: "discardBotDocsBtn"
                    visible: root.docsDirty
                    text: "放弃更改"
                    implicitHeight: 40
                    enabled: !root.busyWrite
                    onClicked: root.discardDocs()
                }

                ActionButton {
                    objectName: "saveBotBtn"
                    text: "保存文档"
                    primary: true
                    implicitHeight: 40
                    enabled: !root.busyWrite && root.loadedRevision >= 0 && root.docsDirty
                    loading: root.activityKinds.indexOf("bot") >= 0
                    onClicked: root.saveDocs()
                }
            }
        }
    }

    // ─── F5 Confirmation Popup for Resetting Conversation ────────────────────
    Popup {
        id: confirmResetPopup
        objectName: "confirmResetBotPopup"
        parent: Overlay.overlay
        anchors.centerIn: parent
        width: 390
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        background: Surface {
            anchors.fill: parent; anchors.margins: -14; margin: 14
            cornerRadius: Theme.radiusLg; floatsOverModal: true
        }
        contentItem: ColumnLayout {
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
                text: "旧对话进程会关闭，准则与记忆保留。"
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
                    onClicked: confirmResetPopup.close()
                }
                ActionButton {
                    objectName: "confirmResetBotBtn"
                    text: "确认开启"
                    primary: true
                    onClicked: {
                        confirmResetPopup.close()
                        root.controller.resetBotSession()
                    }
                }
            }
        }
    }
}
