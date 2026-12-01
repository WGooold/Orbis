import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Orbis.Host

ColumnLayout {
    id: root
    objectName: "resourceManagerView"
    spacing: 16
    property bool activePolling: false
    property string activeTab: "resources" // "resources" | "processes"
    property string sortKey: "memory" // "memory" | "cpu" | "name"
    property var expandedWorkspaces: ({})
    property bool hostExpanded: false
    property var selectedTargetIds: ({})
    property var confirmDialogState: null
    onConfirmDialogStateChanged: {
        if (confirmDialogState && confirmDialogState.title) {
            if (!confirmPopup.opened) confirmPopup.open()
        } else if (confirmPopup.visible) {
            confirmPopup.close()
        }
    }

    readonly property var snapshot: host.resourceSnapshot || ({})
    readonly property bool hasSnapshot: snapshot.summary !== undefined
    readonly property var summary: snapshot.summary || ({})
    readonly property var ownerSplit: summary.ownerSplit || ({ hostBytes: 0, agentBytes: 0, terminalBytes: 0 })
    readonly property var hostSelf: snapshot.hostSelf || ({ total: { cpuPercent: 0, memoryBytes: 0, pidCount: 0 }, history: [], core: { cpuPercent: 0, memoryBytes: 0, pidCount: 0 }, helpers: { cpuPercent: 0, memoryBytes: 0, pidCount: 0 } })
    readonly property var sharedServices: snapshot.sharedServices || []
    readonly property var flatProcesses: snapshot.processes || []
    readonly property int orphanCount: snapshot.orphanCount || 0

    function formatBytes(bytes) {
        var n = Number(bytes || 0)
        if (!isFinite(n) || n <= 0) return "0 MB"
        var gb = 1024 * 1024 * 1024
        var mb = 1024 * 1024
        if (n >= gb) return (n / gb).toFixed(n >= 10 * gb ? 1 : 2) + " GB"
        if (n >= mb) return Math.round(n / mb) + " MB"
        return Math.max(1, Math.round(n / 1024)) + " KB"
    }

    function formatCpu(pct) {
        var n = Number(pct || 0)
        if (!isFinite(n) || n <= 0) return "0.0%"
        return n.toFixed(1) + "%"
    }

    function metricLabel(kind) {
        if (kind === "footprint") return "Footprint"
        if (kind === "workingSet") return "Working Set"
        return "RSS"
    }

    function sortedWorkspaces() {
        var list = (snapshot.workspaces || []).slice()
        list.sort(function(a, b) {
            if (Boolean(a.isUnattributed) !== Boolean(b.isUnattributed)) return a.isUnattributed ? 1 : -1
            if (root.sortKey === "cpu") {
                if ((b.cpuPercent || 0) !== (a.cpuPercent || 0)) return (b.cpuPercent || 0) - (a.cpuPercent || 0)
            } else if (root.sortKey === "name") {
                return String(a.name || "").localeCompare(String(b.name || ""))
            }
            if ((b.memoryBytes || 0) !== (a.memoryBytes || 0)) return (b.memoryBytes || 0) - (a.memoryBytes || 0)
            return (b.cpuPercent || 0) - (a.cpuPercent || 0)
        })
        return list
    }

    function isWorkspaceExpanded(id) {
        if (expandedWorkspaces[id] !== undefined) return Boolean(expandedWorkspaces[id])
        return true
    }

    function toggleWorkspace(id) {
        var next = Object.assign({}, expandedWorkspaces)
        next[id] = !isWorkspaceExpanded(id)
        expandedWorkspaces = next
    }

    function selectedCount() {
        var count = 0
        for (var i = 0; i < flatProcesses.length; ++i) {
            var item = flatProcesses[i]
            if (item.canTerminate && selectedTargetIds[item.id]) count += 1
        }
        return count
    }

    function terminableProcessCount() {
        var count = 0
        for (var i = 0; i < flatProcesses.length; ++i) {
            if (flatProcesses[i].canTerminate) count += 1
        }
        return count
    }

    function toggleProcessSelected(id) {
        var next = Object.assign({}, selectedTargetIds)
        if (next[id]) delete next[id]
        else next[id] = true
        selectedTargetIds = next
    }

    function toggleSelectAll() {
        var total = terminableProcessCount()
        if (total === 0) return
        if (selectedCount() >= total) {
            selectedTargetIds = ({})
            return
        }
        var next = ({})
        for (var i = 0; i < flatProcesses.length; ++i) {
            var item = flatProcesses[i]
            if (item.canTerminate) next[item.id] = true
        }
        selectedTargetIds = next
    }

    function askConfirm(title, detail, actionPayload, destructive) {
        confirmDialogState = {
            title: title,
            detail: detail,
            action: actionPayload,
            destructive: destructive !== false
        }
    }

    Timer {
        interval: 2000
        repeat: true
        running: root.activePolling && host.bridgeReady
        triggeredOnStart: true
        onTriggered: host.refreshResources(false)
    }

    component SegmentedPill: Button {
        id: segBtn
        property bool selected: false
        implicitHeight: 38
        implicitWidth: Math.max(72, segLabel.implicitWidth + 28)
        hoverEnabled: true
        contentItem: Label {
            id: segLabel
            text: segBtn.text
            horizontalAlignment: Text.AlignHCenter
            verticalAlignment: Text.AlignVCenter
            font.pixelSize: Theme.label
            font.weight: segBtn.selected ? Font.DemiBold : Font.Normal
            color: segBtn.selected ? Theme.accent : Theme.inkMuted
        }
        background: Surface {
            anchors.fill: parent; anchors.margins: -8; margin: 8
            cornerRadius: Theme.radiusSm
            inset: segBtn.selected || segBtn.down
            surface: segBtn.selected ? Theme.surfaceBase : Theme.surfaceLift
            shadowScale: segBtn.selected ? 0.55 : 0.35
            hovered: segBtn.hovered && !segBtn.selected
        }
    }

    component SparklineCanvas: Canvas {
        id: spark
        property var values: []
        property color strokeColor: Theme.accent
        implicitWidth: 72
        implicitHeight: 22
        onValuesChanged: requestPaint()
        onStrokeColorChanged: requestPaint()
        onPaint: {
            var ctx = getContext("2d")
            ctx.clearRect(0, 0, width, height)
            var pts = spark.values || []
            if (pts.length < 2) return
            var minV = pts[0], maxV = pts[0]
            for (var i = 1; i < pts.length; ++i) {
                if (pts[i] < minV) minV = pts[i]
                if (pts[i] > maxV) maxV = pts[i]
            }
            var span = Math.max(1, maxV - minV)
            ctx.beginPath()
            ctx.strokeStyle = spark.strokeColor
            ctx.lineWidth = 1.6
            ctx.lineJoin = "round"
            ctx.lineCap = "round"
            for (var j = 0; j < pts.length; ++j) {
                var x = 2 + (j / (pts.length - 1)) * (width - 4)
                var norm = maxV === minV ? 0.5 : (pts[j] - minV) / span
                var y = height - 3 - norm * (height - 6)
                if (j === 0) ctx.moveTo(x, y)
                else ctx.lineTo(x, y)
            }
            ctx.stroke()
        }
    }

    // Error Banner
    Card {
        visible: host.resourceError.length > 0
        Layout.fillWidth: true
        RowLayout {
            anchors.fill: parent; spacing: 12
            SymbolIcon { name: "warning"; color: Theme.danger; Layout.preferredWidth: Theme.iconSm; Layout.preferredHeight: Theme.iconSm }
            Label {
                Layout.fillWidth: true
                wrapMode: Text.WordWrap
                text: host.resourceError
                font.pixelSize: Theme.label
                color: Theme.danger
            }
            ActionButton {
                text: "关闭"
                onClicked: host.clearResourceError()
            }
        }
    }

    // Top Summary & Mode Switch Card
    Card {
        Layout.fillWidth: true
        ColumnLayout {
            anchors.fill: parent; spacing: 16

            RowLayout {
                Layout.fillWidth: true; spacing: 10
                RowLayout {
                    spacing: 8
                    SegmentedPill {
                        objectName: "resourceTabResources"
                        text: "资源"
                        selected: root.activeTab === "resources"
                        onClicked: root.activeTab = "resources"
                    }
                    SegmentedPill {
                        objectName: "resourceTabProcesses"
                        text: flatProcesses.length > 0 ? ("进程 " + flatProcesses.length) : "进程"
                        selected: root.activeTab === "processes"
                        onClicked: root.activeTab = "processes"
                    }
                }
                Item { Layout.fillWidth: true }
                ActionButton {
                    text: "清理孤儿" + (root.orphanCount > 0 ? (" (" + root.orphanCount + ")") : "")
                    visible: root.orphanCount > 0
                    enabled: !host.resourceActionBusy
                    onClicked: root.askConfirm(
                        "清理 " + root.orphanCount + " 个孤儿进程？",
                        "这些进程不再关联活跃会话，结束后不会删除历史会话记录。",
                        { kind: "cleanup_orphans" },
                        true
                    )
                }
                ActionButton {
                    objectName: "resourceRefreshButton"
                    text: "刷新"
                    symbol: "refresh"
                    loading: host.resourcesLoading && !root.hasSnapshot
                    enabled: host.bridgeReady && !host.resourceActionBusy
                    onClicked: host.refreshResources(true)
                }
            }

            // Memory Hero + Stacked Owner Bar
            Rectangle {
                Layout.fillWidth: true
                radius: Theme.radiusSm
                color: Theme.surfaceLift
                implicitHeight: summaryInner.implicitHeight + 28
                ColumnLayout {
                    id: summaryInner
                    anchors.fill: parent; anchors.margins: 14; spacing: 12

                    RowLayout {
                        Layout.fillWidth: true; spacing: 12
                        ColumnLayout {
                            spacing: 4
                            Label {
                                text: "受管内存占用 (" + root.metricLabel(summary.metricKind) + ")"
                                font.pixelSize: Theme.caption
                                color: Theme.inkMuted
                            }
                            RowLayout {
                                spacing: 8
                                Label {
                                    text: root.formatBytes(summary.trackedBytes)
                                    font.pixelSize: Theme.display
                                    font.weight: Font.DemiBold
                                    font.features: ({ "tnum": 1 })
                                    color: Theme.ink
                                }
                                Label {
                                    text: "/ 物理内存 " + root.formatBytes(summary.totalBytes)
                                    font.pixelSize: Theme.label
                                    font.features: ({ "tnum": 1 })
                                    color: Theme.inkMuted
                                    Layout.alignment: Qt.AlignBaseline
                                }
                            }
                        }
                        Item { Layout.fillWidth: true }
                        ColumnLayout {
                            spacing: 4
                            Layout.alignment: Qt.AlignRight | Qt.AlignVCenter
                            Label {
                                Layout.alignment: Qt.AlignRight
                                text: "总 CPU " + root.formatCpu(summary.totalCpuPercent)
                                font.pixelSize: Theme.body
                                font.weight: Font.DemiBold
                                font.features: ({ "tnum": 1 })
                                color: Theme.ink
                            }
                            Label {
                                Layout.alignment: Qt.AlignRight
                                text: (summary.cpuCores || 1) + " 核  系统可用 " + root.formatBytes(summary.availableBytes)
                                    + (summary.committedBytes !== undefined ? ("  已提交 " + root.formatBytes(summary.committedBytes)) : "")
                                font.pixelSize: Theme.caption
                                font.features: ({ "tnum": 1 })
                                color: Theme.inkMuted
                            }
                        }
                    }

                    // 3-segment owner stacked bar
                    Rectangle {
                        Layout.fillWidth: true
                        height: 10
                        radius: 5
                        color: Theme.surfaceBase
                        clip: true
                        Row {
                            anchors.fill: parent
                            spacing: 2
                            readonly property real totalSplit: Math.max(1, (ownerSplit.hostBytes || 0) + (ownerSplit.agentBytes || 0) + (ownerSplit.terminalBytes || 0))
                            Rectangle {
                                height: parent.height
                                width: Math.max((ownerSplit.hostBytes || 0) > 0 ? 6 : 0, parent.width * ((ownerSplit.hostBytes || 0) / parent.totalSplit))
                                color: Theme.accent
                                radius: 5
                            }
                            Rectangle {
                                height: parent.height
                                width: Math.max((ownerSplit.agentBytes || 0) > 0 ? 6 : 0, parent.width * ((ownerSplit.agentBytes || 0) / parent.totalSplit))
                                color: Theme.success
                                radius: 5
                            }
                            Rectangle {
                                height: parent.height
                                width: Math.max((ownerSplit.terminalBytes || 0) > 0 ? 6 : 0, parent.width * ((ownerSplit.terminalBytes || 0) / parent.totalSplit))
                                color: Theme.warning
                                radius: 5
                            }
                        }
                    }

                    RowLayout {
                        Layout.fillWidth: true; spacing: 18
                        RowLayout {
                            spacing: 6
                            Rectangle { Layout.preferredWidth: 8; Layout.preferredHeight: 8; radius: 4; color: Theme.accent }
                            Label { text: "Orbis Host " + root.formatBytes(ownerSplit.hostBytes); font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.inkMuted }
                        }
                        RowLayout {
                            spacing: 6
                            Rectangle { Layout.preferredWidth: 8; Layout.preferredHeight: 8; radius: 4; color: Theme.success }
                            Label { text: "Agent 会话与服务 " + root.formatBytes(ownerSplit.agentBytes); font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.inkMuted }
                        }
                        RowLayout {
                            spacing: 6
                            Rectangle { Layout.preferredWidth: 8; Layout.preferredHeight: 8; radius: 4; color: Theme.warning }
                            Label { text: "终端与孤儿进程 " + root.formatBytes(ownerSplit.terminalBytes); font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.inkMuted }
                        }
                        Item { Layout.fillWidth: true }
                    }
                }
            }
        }
    }

    // ==================== TAB 1: RESOURCES ====================
    ColumnLayout {
        visible: root.activeTab === "resources"
        Layout.fillWidth: true
        spacing: 16

        // Sort bar + Batch end sessions
        RowLayout {
            Layout.fillWidth: true; spacing: 8
            Label { text: "排序"; font.pixelSize: Theme.caption; color: Theme.inkMuted }
            SegmentedPill { text: "内存"; selected: root.sortKey === "memory"; onClicked: root.sortKey = "memory" }
            SegmentedPill { text: "CPU"; selected: root.sortKey === "cpu"; onClicked: root.sortKey = "cpu" }
            SegmentedPill { text: "名称"; selected: root.sortKey === "name"; onClicked: root.sortKey = "name" }
            Item { Layout.fillWidth: true }
            ActionButton {
                text: "结束全部受管会话"
                danger: true
                visible: (snapshot.workspaces || []).length > 0
                enabled: !host.resourceActionBusy
                onClicked: root.askConfirm(
                    "结束全部受管会话与终端进程？",
                    "将关闭所有由 Orbis 启动或接管的会话与孤儿进程，不影响独立打开的桌面应用。",
                    { kind: "terminate_all_managed" },
                    true
                )
            }
        }

        // Workspaces Tree Card
        Card {
            Layout.fillWidth: true
            ColumnLayout {
                anchors.fill: parent; spacing: 12
                RowLayout {
                    Layout.fillWidth: true
                    Label { text: "工作区与会话"; font.pixelSize: Theme.title; font.weight: Font.DemiBold; color: Theme.ink }
                    Item { Layout.fillWidth: true }
                    Label {
                        text: (snapshot.workspaces || []).length === 0 ? "当前无活跃会话" : ((snapshot.workspaces || []).length + " 个分组")
                        font.pixelSize: Theme.caption; color: Theme.inkMuted
                    }
                }

                Label {
                    visible: (snapshot.workspaces || []).length === 0
                    text: "暂无活跃的 Agent 会话或受管终端进程。"
                    font.pixelSize: Theme.body
                    color: Theme.inkMuted
                    Layout.topMargin: 4; Layout.bottomMargin: 4
                }

                Repeater {
                    model: root.sortedWorkspaces()
                    delegate: Rectangle {
                        required property var modelData
                        Layout.fillWidth: true
                        radius: Theme.radiusSm
                        color: Theme.surfaceLift
                        implicitHeight: wsCol.implicitHeight + 20

                        ColumnLayout {
                            id: wsCol
                            anchors.fill: parent; anchors.margins: 10; spacing: 8

                            // Workspace Header Row
                            MouseArea {
                                Layout.fillWidth: true
                                implicitHeight: 40
                                cursorShape: Qt.PointingHandCursor
                                onClicked: root.toggleWorkspace(modelData.id)
                                RowLayout {
                                    anchors.fill: parent; spacing: 10
                                    SymbolIcon {
                                        name: root.isWorkspaceExpanded(modelData.id) ? "keyboard_arrow_down" : "chevron_right"
                                        color: Theme.inkMuted
                                        Layout.preferredWidth: Theme.iconSm; Layout.preferredHeight: Theme.iconSm
                                    }
                                    SymbolIcon {
                                        name: modelData.isUnattributed ? "terminal" : "folder"
                                        color: modelData.isUnattributed ? Theme.warning : Theme.accent
                                        Layout.preferredWidth: Theme.iconSm; Layout.preferredHeight: Theme.iconSm
                                    }
                                    ColumnLayout {
                                        Layout.fillWidth: true; spacing: 2
                                        Label {
                                            text: modelData.isUnattributed ? "未关联会话的终端进程" : String(modelData.name || "")
                                            font.pixelSize: Theme.body
                                            font.weight: Font.DemiBold
                                            color: Theme.ink
                                            elide: Text.ElideRight
                                            Layout.fillWidth: true
                                        }
                                        Label {
                                            visible: !modelData.isUnattributed && String(modelData.cwd || "").length > 0
                                            text: String(modelData.cwd || "")
                                            font.pixelSize: Theme.caption
                                            color: Theme.inkFaint
                                            elide: Text.ElideMiddle
                                            Layout.fillWidth: true
                                        }
                                    }
                                    SparklineCanvas {
                                        values: modelData.history || []
                                        strokeColor: modelData.isUnattributed ? Theme.warning : Theme.accent
                                    }
                                    Label {
                                        text: root.formatCpu(modelData.cpuPercent)
                                        font.pixelSize: Theme.label
                                        font.features: ({ "tnum": 1 })
                                        color: Theme.inkMuted
                                        Layout.preferredWidth: 56
                                        horizontalAlignment: Text.AlignRight
                                    }
                                    Label {
                                        text: root.formatBytes(modelData.memoryBytes)
                                        font.pixelSize: Theme.body
                                        font.weight: Font.DemiBold
                                        font.features: ({ "tnum": 1 })
                                        color: Theme.ink
                                        Layout.preferredWidth: 84
                                        horizontalAlignment: Text.AlignRight
                                    }
                                }
                            }

                            // Expanded Sessions & Processes
                            ColumnLayout {
                                visible: root.isWorkspaceExpanded(modelData.id)
                                Layout.fillWidth: true
                                Layout.leftMargin: 24
                                spacing: 6

                                Repeater {
                                    model: modelData.sessions || []
                                    delegate: RowLayout {
                                        required property var modelData
                                        Layout.fillWidth: true
                                        Layout.minimumHeight: 44
                                        spacing: 10
                                        AgentMark {
                                            kind: String(modelData.agentKind || "pi")
                                            Layout.preferredWidth: 18; Layout.preferredHeight: 18
                                        }
                                        ColumnLayout {
                                            Layout.fillWidth: true; spacing: 2
                                            Label {
                                                text: String(modelData.title || modelData.agentKind)
                                                font.pixelSize: Theme.label
                                                font.weight: Font.DemiBold
                                                color: Theme.ink
                                                elide: Text.ElideRight
                                                Layout.fillWidth: true
                                            }
                                            Label {
                                                text: (modelData.status === "running" ? "运行中" : modelData.status === "starting" ? "启动中" : "空闲")
                                                    + (modelData.pid ? ("  PID " + modelData.pid) : "")
                                                font.pixelSize: Theme.caption
                                                font.features: ({ "tnum": 1 })
                                                color: modelData.status === "running" ? Theme.success : Theme.inkFaint
                                            }
                                        }
                                        Label {
                                            visible: Boolean(modelData.pid)
                                            text: root.formatCpu(modelData.cpuPercent)
                                            font.pixelSize: Theme.caption
                                            font.features: ({ "tnum": 1 })
                                            color: Theme.inkMuted
                                            Layout.preferredWidth: 54
                                            horizontalAlignment: Text.AlignRight
                                        }
                                        Label {
                                            text: modelData.pid ? root.formatBytes(modelData.memoryBytes) : (modelData.agentKind === "openclaw" || modelData.agentKind === "hermes" ? "—" : "共享服务")
                                            font.pixelSize: Theme.label
                                            font.features: ({ "tnum": 1 })
                                            color: Theme.ink
                                            Layout.preferredWidth: 80
                                            horizontalAlignment: Text.AlignRight
                                        }
                                        ActionButton {
                                            text: "结束"
                                            danger: true
                                            visible: Boolean(modelData.canTerminate)
                                            enabled: !host.resourceActionBusy
                                            onClicked: root.askConfirm(
                                                "结束会话 " + String(modelData.title || modelData.agentKind) + "？",
                                                "会话进程将被终止，已保存的历史对话仍会保留。",
                                                {
                                                    kind: "terminate_session",
                                                    sessionItemId: modelData.id,
                                                    runtimeId: modelData.runtimeId || null,
                                                    pid: modelData.pid || null
                                                },
                                                true
                                            )
                                        }
                                    }
                                }

                                Repeater {
                                    model: modelData.processes || []
                                    delegate: RowLayout {
                                        required property var modelData
                                        Layout.fillWidth: true
                                        Layout.minimumHeight: 44
                                        spacing: 10
                                        StatusDot {
                                            color: modelData.isOrphan ? Theme.warning : Theme.success
                                            idle: false
                                        }
                                        ColumnLayout {
                                            Layout.fillWidth: true; spacing: 2
                                            Label {
                                                text: String(modelData.label || "process") + "  (PID " + modelData.pid + ")"
                                                font.pixelSize: Theme.label
                                                font.features: ({ "tnum": 1 })
                                                color: Theme.ink
                                                elide: Text.ElideRight
                                                Layout.fillWidth: true
                                            }
                                            Label {
                                                text: (modelData.isOrphan ? "孤儿进程  " : "") + String(modelData.command || "")
                                                font.pixelSize: Theme.caption
                                                color: modelData.isOrphan ? Theme.warning : Theme.inkFaint
                                                elide: Text.ElideMiddle
                                                Layout.fillWidth: true
                                            }
                                        }
                                        Label {
                                            text: root.formatCpu(modelData.cpuPercent)
                                            font.pixelSize: Theme.caption
                                            font.features: ({ "tnum": 1 })
                                            color: Theme.inkMuted
                                            Layout.preferredWidth: 54
                                            horizontalAlignment: Text.AlignRight
                                        }
                                        Label {
                                            text: root.formatBytes(modelData.memoryBytes)
                                            font.pixelSize: Theme.label
                                            font.features: ({ "tnum": 1 })
                                            color: Theme.ink
                                            Layout.preferredWidth: 80
                                            horizontalAlignment: Text.AlignRight
                                        }
                                        ActionButton {
                                            text: "结束"
                                            danger: true
                                            visible: Boolean(modelData.canTerminate)
                                            enabled: !host.resourceActionBusy
                                            onClicked: root.askConfirm(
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
            }
        }

        // Shared Agent Services Card
        Card {
            visible: sharedServices.length > 0
            Layout.fillWidth: true
            ColumnLayout {
                anchors.fill: parent; spacing: 10
                Label { text: "共享 Agent 后台服务"; font.pixelSize: Theme.title; font.weight: Font.DemiBold; color: Theme.ink }
                Repeater {
                    model: sharedServices
                    delegate: Rectangle {
                        required property var modelData
                        Layout.fillWidth: true
                        radius: Theme.radiusSm
                        color: Theme.surfaceLift
                        implicitHeight: 54
                        RowLayout {
                            anchors.fill: parent; anchors.leftMargin: 12; anchors.rightMargin: 12; spacing: 10
                            AgentMark { kind: String(modelData.agentKind || "codex"); Layout.preferredWidth: 18; Layout.preferredHeight: 18 }
                            ColumnLayout {
                                Layout.fillWidth: true; spacing: 2
                                Label { text: String(modelData.label || ""); font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink }
                                Label {
                                    text: (modelData.status === "attached" ? "桌面端托管" : modelData.status === "starting" ? "启动中" : "运行中")
                                        + (modelData.pid ? ("  PID " + modelData.pid) : "")
                                    font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.inkMuted
                                }
                            }
                            Label {
                                visible: Boolean(modelData.pid)
                                text: root.formatCpu(modelData.cpuPercent)
                                font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: Theme.inkMuted
                                Layout.preferredWidth: 56; horizontalAlignment: Text.AlignRight
                            }
                            Label {
                                visible: Boolean(modelData.pid)
                                text: root.formatBytes(modelData.memoryBytes)
                                font.pixelSize: Theme.body; font.weight: Font.DemiBold; font.features: ({ "tnum": 1 }); color: Theme.ink
                                Layout.preferredWidth: 84; horizontalAlignment: Text.AlignRight
                            }
                            ActionButton {
                                text: "重启"
                                visible: Boolean(modelData.canRestart)
                                enabled: !host.resourceActionBusy
                                onClicked: root.askConfirm(
                                    "重启 " + String(modelData.label) + "？",
                                    "重启期间相关会话连接会短暂中断并自动重连。",
                                    { kind: "restart_service", serviceId: modelData.id },
                                    false
                                )
                            }
                            ActionButton {
                                text: "结束"
                                danger: true
                                visible: Boolean(modelData.canTerminate)
                                enabled: !host.resourceActionBusy
                                onClicked: root.askConfirm(
                                    "结束 " + String(modelData.label) + "？",
                                    "由 Orbis 托管的后台服务将被停止，后续会话请求会按需重新拉起。",
                                    { kind: "terminate_service", serviceId: modelData.id },
                                    true
                                )
                            }
                        }
                    }
                }
            }
        }

        // Orbis Host Self Breakdown Card
        Card {
            Layout.fillWidth: true
            ColumnLayout {
                anchors.fill: parent; spacing: 10
                MouseArea {
                    Layout.fillWidth: true
                    implicitHeight: 40
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.hostExpanded = !root.hostExpanded
                    RowLayout {
                        anchors.fill: parent; spacing: 10
                        SymbolIcon {
                            name: root.hostExpanded ? "keyboard_arrow_down" : "chevron_right"
                            color: Theme.inkMuted
                            Layout.preferredWidth: Theme.iconSm; Layout.preferredHeight: Theme.iconSm
                        }
                        SymbolIcon { name: "computer"; color: Theme.accent; Layout.preferredWidth: Theme.iconSm; Layout.preferredHeight: Theme.iconSm }
                        Label { text: "Orbis Host 自身占用"; font.pixelSize: Theme.title; font.weight: Font.DemiBold; color: Theme.ink; Layout.fillWidth: true }
                        SparklineCanvas { values: hostSelf.history || []; strokeColor: Theme.accent }
                        Label {
                            text: root.formatCpu(hostSelf.total ? hostSelf.total.cpuPercent : 0)
                            font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: Theme.inkMuted
                            Layout.preferredWidth: 56; horizontalAlignment: Text.AlignRight
                        }
                        Label {
                            text: root.formatBytes(hostSelf.total ? hostSelf.total.memoryBytes : 0)
                            font.pixelSize: Theme.body; font.weight: Font.DemiBold; font.features: ({ "tnum": 1 }); color: Theme.ink
                            Layout.preferredWidth: 84; horizontalAlignment: Text.AlignRight
                        }
                    }
                }

                ColumnLayout {
                    visible: root.hostExpanded
                    Layout.fillWidth: true; Layout.leftMargin: 28; spacing: 8
                    RowLayout {
                        visible: hostSelf.ui !== undefined
                        Layout.fillWidth: true
                        Label { text: "桌面界面" + (hostSelf.ui && hostSelf.ui.pid ? (" (PID " + hostSelf.ui.pid + ")") : ""); font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: Theme.inkMuted; Layout.fillWidth: true }
                        Label { text: root.formatCpu(hostSelf.ui ? hostSelf.ui.cpuPercent : 0); font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.inkMuted; Layout.preferredWidth: 56; horizontalAlignment: Text.AlignRight }
                        Label { text: root.formatBytes(hostSelf.ui ? hostSelf.ui.memoryBytes : 0); font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: Theme.ink; Layout.preferredWidth: 84; horizontalAlignment: Text.AlignRight }
                    }
                    RowLayout {
                        Layout.fillWidth: true
                        Label { text: "Host 核心" + (hostSelf.core && hostSelf.core.pid ? (" (PID " + hostSelf.core.pid + ")") : ""); font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: Theme.inkMuted; Layout.fillWidth: true }
                        Label { text: root.formatCpu(hostSelf.core ? hostSelf.core.cpuPercent : 0); font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.inkMuted; Layout.preferredWidth: 56; horizontalAlignment: Text.AlignRight }
                        Label { text: root.formatBytes(hostSelf.core ? hostSelf.core.memoryBytes : 0); font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: Theme.ink; Layout.preferredWidth: 84; horizontalAlignment: Text.AlignRight }
                    }
                    RowLayout {
                        visible: hostSelf.helpers && hostSelf.helpers.pidCount > 0
                        Layout.fillWidth: true
                        Label { text: "辅助子进程 (" + (hostSelf.helpers ? hostSelf.helpers.pidCount : 0) + " 个)"; font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: Theme.inkMuted; Layout.fillWidth: true }
                        Label { text: root.formatCpu(hostSelf.helpers ? hostSelf.helpers.cpuPercent : 0); font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.inkMuted; Layout.preferredWidth: 56; horizontalAlignment: Text.AlignRight }
                        Label { text: root.formatBytes(hostSelf.helpers ? hostSelf.helpers.memoryBytes : 0); font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: Theme.ink; Layout.preferredWidth: 84; horizontalAlignment: Text.AlignRight }
                    }
                }
            }
        }
    }

    // ==================== TAB 2: PROCESSES ====================
    Card {
        visible: root.activeTab === "processes"
        Layout.fillWidth: true
        ColumnLayout {
            anchors.fill: parent; spacing: 12
            RowLayout {
                Layout.fillWidth: true; spacing: 10
                Label {
                    text: "受管进程列表 (" + flatProcesses.length + ")"
                    font.pixelSize: Theme.title; font.weight: Font.DemiBold; color: Theme.ink
                }
                Item { Layout.fillWidth: true }
                ActionButton {
                    text: root.selectedCount() > 0 && root.selectedCount() >= root.terminableProcessCount() ? "取消全选" : "全选"
                    visible: root.terminableProcessCount() > 0
                    onClicked: root.toggleSelectAll()
                }
                ActionButton {
                    text: "结束已选 (" + root.selectedCount() + ")"
                    danger: true
                    visible: root.selectedCount() > 0
                    enabled: !host.resourceActionBusy
                    onClicked: {
                        var targets = []
                        for (var i = 0; i < flatProcesses.length; ++i) {
                            var p = flatProcesses[i]
                            if (p.canTerminate && selectedTargetIds[p.id]) {
                                targets.push({ targetId: p.id, pid: p.pid })
                            }
                        }
                        if (targets.length === 0) return
                        root.askConfirm(
                            "结束已选的 " + targets.length + " 个进程？",
                            "所选受管进程及其子进程树将被立即终止。",
                            { kind: "terminate_processes", targets: targets },
                            true
                        )
                    }
                }
            }

            Label {
                visible: flatProcesses.length === 0
                text: "当前没有由 Orbis 拉起或托管的子进程。"
                font.pixelSize: Theme.body
                color: Theme.inkMuted
                Layout.topMargin: 4; Layout.bottomMargin: 4
            }

            Repeater {
                model: flatProcesses
                delegate: Rectangle {
                    required property var modelData
                    Layout.fillWidth: true
                    radius: Theme.radiusSm
                    color: Theme.surfaceLift
                    implicitHeight: 58

                    RowLayout {
                        anchors.fill: parent; anchors.leftMargin: 12; anchors.rightMargin: 12; spacing: 10
                        Button {
                            visible: Boolean(modelData.canTerminate)
                            implicitWidth: 28; implicitHeight: 28
                            onClicked: root.toggleProcessSelected(modelData.id)
                            background: Surface {
                                anchors.fill: parent; anchors.margins: -6; margin: 6
                                cornerRadius: Theme.radiusXs
                                inset: true
                                surface: root.selectedTargetIds[modelData.id] ? Theme.accentSoft : Theme.surfaceBase
                            }
                            contentItem: Item {
                                SymbolIcon {
                                    anchors.centerIn: parent
                                    width: 16; height: 16
                                    visible: Boolean(root.selectedTargetIds[modelData.id])
                                    name: "check"
                                    color: Theme.accent
                                }
                            }
                        }
                        StatusDot {
                            color: modelData.isOrphan ? Theme.warning : modelData.kind === "service" ? Theme.accent : Theme.success
                            idle: false
                        }
                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 2
                            RowLayout {
                                spacing: 8
                                Label {
                                    text: String(modelData.label || "process")
                                    font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink
                                }
                                Label {
                                    text: "PID " + modelData.pid + (modelData.pidCount > 1 ? (" · " + modelData.pidCount + " 进程") : "")
                                    font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.inkMuted
                                }
                                Label {
                                    visible: Boolean(modelData.isOrphan)
                                    text: "未关联会话"
                                    font.pixelSize: Theme.caption; color: Theme.warning
                                }
                            }
                            Label {
                                text: (modelData.sessionTitle ? (modelData.sessionTitle + " — ") : "") + String(modelData.cwd || modelData.command || "")
                                font.pixelSize: Theme.caption; color: Theme.inkFaint
                                elide: Text.ElideMiddle; Layout.fillWidth: true
                            }
                        }
                        Label {
                            text: root.formatCpu(modelData.cpuPercent)
                            font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: Theme.inkMuted
                            Layout.preferredWidth: 56; horizontalAlignment: Text.AlignRight
                        }
                        Label {
                            text: root.formatBytes(modelData.memoryBytes)
                            font.pixelSize: Theme.body; font.weight: Font.DemiBold; font.features: ({ "tnum": 1 }); color: Theme.ink
                            Layout.preferredWidth: 84; horizontalAlignment: Text.AlignRight
                        }
                        ActionButton {
                            text: "结束"
                            danger: true
                            visible: Boolean(modelData.canTerminate)
                            enabled: !host.resourceActionBusy
                            onClicked: root.askConfirm(
                                "结束进程 " + String(modelData.label) + " (PID " + modelData.pid + ")？",
                                "将安全验证进程身份并结束该进程树。",
                                { kind: "terminate_process", targetId: modelData.id, pid: modelData.pid },
                                true
                            )
                        }
                    }
                }
            }
        }
    }

    // F5 Confirmation Modal Dialog
    Item {
        Layout.preferredWidth: 0; Layout.preferredHeight: 0; visible: false
        Popup {
            id: confirmPopup
            objectName: "resourceConfirmPopup"
            parent: Overlay.overlay
            x: Math.round(((parent ? parent.width : 800) - width) / 2)
            y: Math.round(((parent ? parent.height : 600) - implicitHeight) / 2)
            width: 420
            padding: 24
            modal: true
            focus: true
            closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
            onClosed: if (root.confirmDialogState) root.confirmDialogState = null
            Overlay.modal: Rectangle { color: Qt.rgba(Theme.scrim.r, Theme.scrim.g, Theme.scrim.b, Theme.dark ? 0.52 : 0.32) }
            background: Surface {
                anchors.fill: parent; anchors.margins: -16; margin: 16
                cornerRadius: Theme.radiusXl
                floatsOverModal: true
                surface: Theme.surfaceTop
            }
        contentItem: ColumnLayout {
            spacing: 16
            Label {
                Layout.fillWidth: true
                wrapMode: Text.WordWrap
                text: root.confirmDialogState ? root.confirmDialogState.title : ""
                font.pixelSize: Theme.title; font.weight: Font.DemiBold; color: Theme.ink
            }
            Label {
                Layout.fillWidth: true
                wrapMode: Text.WordWrap
                text: root.confirmDialogState ? root.confirmDialogState.detail : ""
                font.pixelSize: Theme.body; color: Theme.inkMuted
            }
            RowLayout {
                Layout.fillWidth: true; Layout.topMargin: 6; spacing: 10
                Item { Layout.fillWidth: true }
                ActionButton {
                    text: "取消"
                    onClicked: root.confirmDialogState = null
                }
                ActionButton {
                    text: root.confirmDialogState && root.confirmDialogState.destructive ? "确认结束" : "确认重启"
                    danger: Boolean(root.confirmDialogState && root.confirmDialogState.destructive)
                    primary: Boolean(root.confirmDialogState && !root.confirmDialogState.destructive)
                    onClicked: {
                        var payload = root.confirmDialogState ? root.confirmDialogState.action : null
                        root.confirmDialogState = null
                        if (payload) {
                            root.selectedTargetIds = ({})
                            host.runResourceAction(payload)
                        }
                    }
                }
                }
            }
        }
    }
}
