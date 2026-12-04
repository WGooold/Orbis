import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Orbis.Host
import "AgentCatalog.js" as AgentCatalog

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

    // Task filter: "all" | "active" | "done"
    property string taskFilter: "all"

    // Authoritative snapshot-backed fields for instant-save controls
    readonly property bool liveEnabled: snapshot.enabled !== false
    readonly property string liveName: snapshot.name || "Orbis Bot"
    readonly property string liveAgent: snapshot.agentKind || (availableAgents.length > 0 ? availableAgents[0] : "codex")
    readonly property string liveHomeDir: snapshot.homeDir || ""

    property int loadedRevision: -1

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
        return AgentCatalog.botDisplayName(kind)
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

            OrbisBotMascot {
                objectName: "botHeaderMascot"
                Layout.preferredWidth: 42
                Layout.preferredHeight: 42
                interactive: true
                agentKind: root.liveAgent
                status: !root.liveEnabled ? "offline"
                    : (root.needsYouCount > 0 || root.snapshot.status === "needs_you") ? "needs_you"
                    : (root.runningCount > 0 || root.snapshot.status === "running") ? "running" : "idle"
            }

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

            // Interactive Agent selector dropdown pill
            AbstractButton {
                id: agentDropdownBtn
                objectName: "botAgentDropdownBtn"
                implicitHeight: 34
                implicitWidth: agentPillRow.implicitWidth + 24
                padding: 0
                hoverEnabled: true
                enabled: !root.busyWrite && root.loadedRevision >= 0 && root.availableAgents.length > 0
                Accessible.name: "切换承载 Agent：" + root.agentDisplayName(root.liveAgent)
                onClicked: agentMenuPopup.visible ? agentMenuPopup.close() : agentMenuPopup.open()

                background: Rectangle {
                    radius: 17
                    color: agentMenuPopup.visible || agentDropdownBtn.hovered ? Theme.surfaceTop : Theme.surfaceLift
                    border.width: 1
                    border.color: agentMenuPopup.visible ? Qt.alpha(Theme.accent, 0.5) : Theme.hairline
                    Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                }

                contentItem: Item {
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
                        SymbolIcon {
                            name: "keyboard_arrow_down"
                            color: Theme.inkMuted
                            Layout.preferredWidth: 15
                            Layout.preferredHeight: 15
                        }
                    }
                }

                Popup {
                    id: agentMenuPopup
                    objectName: "botAgentMenu"
                    y: parent.height + 6
                    x: 0
                    width: Math.max(200, agentDropdownBtn.width)
                    padding: 8
                    closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutsideParent
                    background: Surface {
                        anchors.fill: parent
                        anchors.margins: -10
                        margin: 10
                        cornerRadius: Theme.radiusMd
                        floatsOverModal: true
                    }
                    contentItem: ColumnLayout {
                        spacing: 4
                        Repeater {
                            model: root.availableAgents
                            delegate: AbstractButton {
                                required property string modelData
                                readonly property bool selected: root.liveAgent === modelData
                                objectName: "botAgent_" + modelData
                                Layout.fillWidth: true
                                implicitHeight: 38
                                leftPadding: 12
                                rightPadding: 12
                                hoverEnabled: true
                                enabled: !root.busyWrite && root.loadedRevision >= 0
                                onClicked: {
                                    agentMenuPopup.close()
                                    if (root.snapshot.agentKind !== modelData) root.savePatch({ agentKind: modelData })
                                }
                                background: Rectangle {
                                    radius: Theme.radiusSm
                                    color: selected ? Theme.accentSoft : (parent.hovered ? Theme.surfaceLift : "transparent")
                                }
                                contentItem: RowLayout {
                                    spacing: 10
                                    AgentMark {
                                        kind: modelData
                                        width: 18
                                        height: 18
                                    }
                                    Label {
                                        text: root.agentDisplayName(modelData)
                                        color: selected ? Theme.accent : Theme.ink
                                        font.pixelSize: Theme.label
                                        font.weight: selected ? Font.DemiBold : Font.Medium
                                        elide: Text.ElideRight
                                        Layout.fillWidth: true
                                    }
                                    SymbolIcon {
                                        visible: selected
                                        name: "check"
                                        color: Theme.accent
                                        Layout.preferredWidth: 16
                                        Layout.preferredHeight: 16
                                    }
                                }
                            }
                        }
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

    // ─── 2. Dispatched Worker Tasks ──────────────────────────────────────────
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
