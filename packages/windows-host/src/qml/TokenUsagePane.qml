import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import QtQuick.Window
import Orbis.Host
import "AgentCatalog.js" as AgentCatalog

ColumnLayout {
    id: root
    objectName: "tokenUsagePane"
    property var controller: typeof host !== "undefined" ? host : null

    property string selectedRange: "7d"
    property string selectedAgent: "all"
    property string selectedModel: "all"
    property string trendMetric: "tokens" // "tokens" | "cost" | "requests"
    property string detailTab: "agent" // "agent" | "model" | "requests"
    property bool infoExpanded: false
    property bool tokenBreakdownExpanded: false
    property string modelSearchQuery: ""
    property int hoveredTrendIndex: -1
    property int hoveredHeatIndex: -1

    readonly property color onAccentColor: Theme.colorFor("on-accent", Theme.sage, Theme.dark)
    readonly property bool hasActiveFilters: selectedAgent !== "all" || selectedModel !== "all"

    readonly property var snapshot: controller && controller.tokenUsage ? controller.tokenUsage : ({})
    readonly property bool loading: controller ? controller.tokenUsageLoading === true : false
    readonly property bool ready: controller ? controller.bridgeReady === true : false
    readonly property string errorText: controller ? (controller.tokenUsageError || "") : ""
    readonly property var summary: snapshot.summary || ({})
    readonly property var trendPoints: snapshot.trend || []
    readonly property var heatmapCells: snapshot.heatmap || []
    readonly property var byAgentRows: snapshot.byAgent || []
    readonly property var byModelRows: snapshot.byModel || []
    readonly property var recentRows: snapshot.recentRequests || []
    readonly property var availableAgents: snapshot.availableAgents || []
    readonly property var availableModels: snapshot.availableModels || []

    readonly property var effectiveAgents: {
        const base = availableAgents ? availableAgents.slice() : []
        if (selectedAgent !== "all" && base.indexOf(selectedAgent) < 0) {
            base.push(selectedAgent)
        }
        return base
    }

    readonly property var effectiveModels: {
        const base = availableModels ? availableModels.slice() : []
        if (selectedModel !== "all" && base.indexOf(selectedModel) < 0) {
            base.push(selectedModel)
        }
        return base
    }

    readonly property var filteredModels: {
        const q = (modelSearchQuery || "").trim().toLowerCase()
        if (!q) return effectiveModels
        const out = []
        for (let i = 0; i < effectiveModels.length; i++) {
            const m = String(effectiveModels[i] || "")
            if (m.toLowerCase().indexOf(q) >= 0) {
                out.push(m)
            }
        }
        return out
    }

    readonly property var rangeOptions: [
        { id: "today", label: "今天" },
        { id: "24h", label: "24 小时" },
        { id: "7d", label: "7 天" },
        { id: "14d", label: "14 天" },
        { id: "30d", label: "30 天" },
        { id: "all", label: "全部" }
    ]

    Layout.fillWidth: true
    spacing: 14

    function requestLoad(syncLogs, forceSync) {
        if (!controller || !ready) return
        controller.loadTokenUsage({
            range: selectedRange,
            agent: selectedAgent,
            model: selectedModel,
            sync: syncLogs === true,
            forceSync: forceSync === true
        })
    }

    function requestSync(forceSync) {
        if (!controller || !ready) return
        controller.syncTokenUsage({
            range: selectedRange,
            agent: selectedAgent,
            model: selectedModel,
            force: forceSync === true
        })
    }

    function selectAgentFilter(agentId) {
        if (selectedAgent === agentId) return
        selectedAgent = agentId
        if (selectedModel !== "all") {
            selectedModel = "all"
        }
        requestLoad(false, false)
    }

    function selectModelFilter(modelId) {
        if (selectedModel === modelId) return
        selectedModel = modelId
        requestLoad(false, false)
    }

    function resetFilters() {
        if (!hasActiveFilters) return
        selectedAgent = "all"
        selectedModel = "all"
        requestLoad(false, false)
    }

    function openPopupBelow(popup, anchorItem) {
        const overlay = Overlay.overlay
        if (!overlay || !anchorItem) {
            popup.open()
            return
        }
        const pt = anchorItem.mapToItem(overlay, 0, anchorItem.height + 6)
        const maxX = Math.max(12, overlay.width - popup.width - 12)
        const maxY = Math.max(12, overlay.height - popup.implicitHeight - 12)
        popup.x = Math.max(12, Math.min(pt.x, maxX))
        popup.y = Math.max(12, Math.min(pt.y, maxY))
        popup.open()
    }

    function formatTokens(n) {
        const v = Number(n || 0)
        if (!isFinite(v) || v <= 0) return "0"
        if (v >= 1000000000) return (v / 1000000000).toFixed(2) + "B"
        if (v >= 1000000) return (v / 1000000).toFixed(v >= 10000000 ? 1 : 2) + "M"
        if (v >= 1000) return (v / 1000).toFixed(v >= 100000 ? 0 : 1) + "K"
        return String(Math.round(v))
    }

    function formatCost(usd, priced) {
        if (priced === false) return "未定价"
        const v = Number(usd || 0)
        if (!isFinite(v) || v <= 0) return "$0.00"
        if (v < 0.01) return "$" + v.toFixed(4)
        if (v < 10) return "$" + v.toFixed(3)
        return "$" + v.toFixed(2)
    }

    function formatPercent(rate) {
        const v = Number(rate || 0) * 100
        if (!isFinite(v) || v <= 0) return "0.0%"
        return v.toFixed(1) + "%"
    }

    function formatSyncTime(ms) {
        const n = Number(ms || 0)
        if (!isFinite(n) || n <= 0) return "尚未同步"
        const d = new Date(n)
        const hh = String(d.getHours()).padStart(2, "0")
        const mm = String(d.getMinutes()).padStart(2, "0")
        const ss = String(d.getSeconds()).padStart(2, "0")
        return "更新于 " + hh + ":" + mm + ":" + ss
    }

    function formatRequestTime(ms) {
        const n = Number(ms || 0)
        if (!isFinite(n) || n <= 0) return "-"
        const d = new Date(n)
        const mo = String(d.getMonth() + 1).padStart(2, "0")
        const da = String(d.getDate()).padStart(2, "0")
        const hh = String(d.getHours()).padStart(2, "0")
        const mm = String(d.getMinutes()).padStart(2, "0")
        return mo + "-" + da + " " + hh + ":" + mm
    }

    function agentLabel(kind) {
        if (kind === "orbisBot") return "Orbis Bot"
        return AgentCatalog.hostAgentName(kind) || kind
    }

    function trendValue(point) {
        if (!point) return 0
        if (trendMetric === "cost") return Number(point.costUsd || 0)
        if (trendMetric === "requests") return Number(point.requestCount || 0)
        return Number(point.totalTokens || 0)
    }

    function trendReadout(point) {
        if (!point) return ""
        return (point.bucket || "") + " · " + formatTokens(point.totalTokens) + " Tokens · " + formatCost(point.costUsd, true) + " · " + Number(point.requestCount || 0) + " 次"
    }

    function heatReadout(cell) {
        if (!cell) return ""
        return (cell.date || "") + " · " + formatTokens(cell.totalTokens) + " Tokens · " + Number(cell.requestCount || 0) + " 次 · " + formatCost(cell.costUsd, true)
    }

    onSnapshotChanged: {
        hoveredTrendIndex = -1
        hoveredHeatIndex = -1
        trendCanvas.requestPaint()
        heatmapCanvas.requestPaint()
    }
    onTrendMetricChanged: trendCanvas.requestPaint()
    Connections {
        target: Theme
        function onThemeIdChanged() {
            trendCanvas.requestPaint()
            heatmapCanvas.requestPaint()
        }
    }

    Timer {
        interval: 60000
        repeat: true
        running: root.visible && (!root.Window.window || root.Window.window.visible) && root.ready && !root.loading
        onTriggered: root.requestSync(false)
    }

    // Unified Filter & Sync Control Bar
    Card {
        Layout.fillWidth: true
        padding: 14
        contentWidth: availableWidth
        contentHeight: controlBarCol.implicitHeight

        ColumnLayout {
            id: controlBarCol
            width: parent.width
            spacing: 12

            // Row 1: Inset Segmented Time Range + Sync Status & Actions
            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                Item {
                    id: rangeTrack
                    implicitWidth: rangeRow.implicitWidth + 8
                    implicitHeight: 38

                    Surface {
                        anchors.fill: parent
                        anchors.margins: -4
                        cornerRadius: 19
                        inset: true
                        margin: 4
                        shadowScale: 0.4
                    }

                    Row {
                        id: rangeRow
                        anchors.centerIn: parent
                        spacing: 2

                        Repeater {
                            model: root.rangeOptions
                            delegate: AbstractButton {
                                id: rangeBtn
                                required property var modelData
                                readonly property bool selected: root.selectedRange === modelData.id
                                objectName: "usage-range-" + modelData.id
                                padding: 0
                                implicitHeight: 30
                                implicitWidth: Math.max(52, Theme.capsuleWidth(30, rangeLbl.implicitWidth, false, false, 0, 0))
                                hoverEnabled: true
                                HoverHandler { cursorShape: Qt.PointingHandCursor }
                                onClicked: {
                                    if (root.selectedRange !== modelData.id) {
                                        root.selectedRange = modelData.id
                                        root.requestLoad(false, false)
                                    }
                                }
                                background: Rectangle {
                                    radius: 15
                                    color: rangeBtn.selected
                                        ? Theme.surfaceTop
                                        : (rangeBtn.hovered ? Qt.alpha(Theme.surfaceTop, 0.55) : "transparent")
                                    Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                                }
                                contentItem: Label {
                                    id: rangeLbl
                                    text: rangeBtn.modelData.label
                                    font.pixelSize: Theme.caption
                                    font.weight: rangeBtn.selected ? Font.DemiBold : Font.Medium
                                    color: rangeBtn.selected ? Theme.accent : (rangeBtn.hovered ? Theme.ink : Theme.inkMuted)
                                    verticalAlignment: Text.AlignVCenter
                                    horizontalAlignment: Text.AlignHCenter
                                }
                            }
                        }
                    }
                }

                Item { Layout.fillWidth: true }

                Label {
                    objectName: "usageLastSyncedLabel"
                    text: root.loading ? "正在同步…" : root.formatSyncTime(root.snapshot.lastSyncedAt)
                    font.pixelSize: Theme.caption
                    font.features: ({ "tnum": 1 })
                    color: Theme.inkMuted
                }

                AbstractButton {
                    id: infoButton
                    objectName: "usageInfoButton"
                    padding: 0
                    implicitWidth: 34; implicitHeight: 34
                    hoverEnabled: true
                    Accessible.name: "统计说明"
                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                    onClicked: root.infoExpanded = !root.infoExpanded
                    contentItem: Item {
                        SymbolIcon {
                            anchors.centerIn: parent
                            name: "info"
                            color: root.infoExpanded || infoButton.hovered ? Theme.accent : Theme.inkMuted
                            width: 17; height: 17
                        }
                    }
                    background: Surface {
                        anchors.fill: parent
                        anchors.margins: -6
                        margin: 6
                        cornerRadius: 17
                        shadowScale: 0.4
                        inset: root.infoExpanded || infoButton.down
                        hovered: infoButton.hovered && !root.infoExpanded
                        focused: infoButton.activeFocus
                    }
                }

                ActionButton {
                    objectName: "usageSyncButton"
                    text: root.loading ? "同步中" : "立即同步"
                    symbol: "sync"
                    loading: root.loading
                    implicitHeight: 36
                    font.pixelSize: Theme.label
                    enabled: root.ready && !root.loading
                    onClicked: root.requestSync(false)
                }
            }

            // Subtle divider separating time range from dimensional filters
            Rectangle {
                Layout.fillWidth: true
                height: 1
                color: Qt.alpha(Theme.hairline, 0.5)
                visible: root.effectiveAgents.length > 0 || root.effectiveModels.length > 0
            }

            // Row 2: Dimensional Dropdown Filters (Agent + Model) & Active Filter Reset
            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                visible: root.effectiveAgents.length > 0 || root.effectiveModels.length > 0

                RowLayout {
                    spacing: 6
                    SymbolIcon {
                        name: "filter_list"
                        color: root.hasActiveFilters ? Theme.accent : Theme.inkFaint
                        width: 16; height: 16
                    }
                    Label {
                        text: "筛选"
                        font.pixelSize: Theme.caption
                        font.weight: Font.Medium
                        color: Theme.inkMuted
                    }
                }

                // Agent dropdown selector
                AbstractButton {
                    id: agentSelectorBtn
                    objectName: "usageAgentSelector"
                    readonly property bool active: root.selectedAgent !== "all"
                    visible: root.effectiveAgents.length > 0
                    padding: 0
                    implicitHeight: 34
                    implicitWidth: Theme.capsuleWidth(34, agentSelectorRow.implicitWidth, true, true, 16, 16)
                    hoverEnabled: true
                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                    onClicked: {
                        if (agentPopup.opened) {
                            agentPopup.close()
                        } else {
                            modelPopup.close()
                            root.openPopupBelow(agentPopup, agentSelectorBtn)
                        }
                    }
                    contentItem: Item {
                        RowLayout {
                            id: agentSelectorRow
                            anchors.centerIn: parent
                            spacing: 7
                            AgentMark {
                                visible: agentSelectorBtn.active
                                kind: root.selectedAgent
                                Layout.preferredWidth: 16; Layout.preferredHeight: 16
                            }
                            SymbolIcon {
                                visible: !agentSelectorBtn.active
                                name: "bot"
                                color: Theme.inkMuted
                                Layout.preferredWidth: 16; Layout.preferredHeight: 16
                            }
                            Label {
                                text: agentSelectorBtn.active
                                    ? root.agentLabel(root.selectedAgent)
                                    : ("全部 Agent (" + root.effectiveAgents.length + ")")
                                font.pixelSize: Theme.caption
                                font.weight: agentSelectorBtn.active ? Font.DemiBold : Font.Medium
                                color: agentSelectorBtn.active ? Theme.agent(root.selectedAgent) : Theme.ink
                                verticalAlignment: Text.AlignVCenter
                            }
                            SymbolIcon {
                                name: "keyboard_arrow_down"
                                color: agentSelectorBtn.active ? Theme.accent : Theme.inkFaint
                                Layout.preferredWidth: 16; Layout.preferredHeight: 16
                            }
                        }
                    }
                    background: Surface {
                        anchors.fill: parent
                        anchors.margins: -6
                        margin: 6
                        cornerRadius: 17
                        shadowScale: 0.38
                        inset: agentPopup.opened || agentSelectorBtn.down || agentSelectorBtn.active
                        hovered: agentSelectorBtn.hovered && !agentSelectorBtn.active
                        focused: agentSelectorBtn.activeFocus
                    }
                }

                // Model dropdown selector
                AbstractButton {
                    id: modelSelectorBtn
                    objectName: "usageModelSelector"
                    readonly property bool active: root.selectedModel !== "all"
                    visible: root.effectiveModels.length > 0
                    padding: 0
                    implicitHeight: 34
                    implicitWidth: Math.min(320, Theme.capsuleWidth(34, modelSelectorRow.implicitWidth, true, true, 16, 16))
                    Layout.maximumWidth: 320
                    hoverEnabled: true
                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                    onClicked: {
                        if (modelPopup.opened) {
                            modelPopup.close()
                        } else {
                            agentPopup.close()
                            root.modelSearchQuery = ""
                            root.openPopupBelow(modelPopup, modelSelectorBtn)
                        }
                    }
                    contentItem: Item {
                        RowLayout {
                            id: modelSelectorRow
                            anchors.fill: parent
                            anchors.leftMargin: Theme.capsuleIconPadding(34, 16)
                            anchors.rightMargin: Theme.capsuleIconPadding(34, 16)
                            spacing: 7
                            SymbolIcon {
                                name: "memory"
                                color: modelSelectorBtn.active ? Theme.accent : Theme.inkMuted
                                Layout.preferredWidth: 16; Layout.preferredHeight: 16
                            }
                            Label {
                                text: modelSelectorBtn.active
                                    ? root.selectedModel
                                    : ("全部模型 (" + root.effectiveModels.length + ")")
                                font.pixelSize: Theme.caption
                                font.weight: modelSelectorBtn.active ? Font.DemiBold : Font.Medium
                                color: modelSelectorBtn.active ? Theme.accent : Theme.ink
                                elide: Text.ElideMiddle
                                Layout.fillWidth: true
                                Layout.maximumWidth: 240
                                verticalAlignment: Text.AlignVCenter
                            }
                            SymbolIcon {
                                name: "keyboard_arrow_down"
                                color: modelSelectorBtn.active ? Theme.accent : Theme.inkFaint
                                Layout.preferredWidth: 16; Layout.preferredHeight: 16
                            }
                        }
                    }
                    background: Surface {
                        anchors.fill: parent
                        anchors.margins: -6
                        margin: 6
                        cornerRadius: 17
                        shadowScale: 0.38
                        inset: modelPopup.opened || modelSelectorBtn.down || modelSelectorBtn.active
                        hovered: modelSelectorBtn.hovered && !modelSelectorBtn.active
                        focused: modelSelectorBtn.activeFocus
                    }
                }

                // One-click filter reset
                AbstractButton {
                    id: resetFiltersBtn
                    objectName: "usageResetFiltersButton"
                    visible: root.hasActiveFilters
                    padding: 0
                    implicitHeight: 34
                    implicitWidth: Theme.capsuleWidth(34, resetRow.implicitWidth, true, false, 14, 0)
                    hoverEnabled: true
                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                    onClicked: root.resetFilters()
                    contentItem: Item {
                        Row {
                            id: resetRow
                            anchors.centerIn: parent
                            anchors.horizontalCenterOffset: Theme.capsuleOpticalShift(34, true, false)
                            spacing: 5
                            SymbolIcon {
                                anchors.verticalCenter: parent.verticalCenter
                                name: "close"
                                color: Theme.accent
                                width: 14; height: 14
                            }
                            Label {
                                anchors.verticalCenter: parent.verticalCenter
                                text: "重置筛选"
                                font.pixelSize: Theme.caption
                                font.weight: Font.DemiBold
                                color: Theme.accent
                            }
                        }
                    }
                    background: Rectangle {
                        radius: 17
                        color: resetFiltersBtn.hovered ? Theme.surfaceLift : "transparent"
                    }
                }

                Item { Layout.fillWidth: true }

                Label {
                    visible: !root.hasActiveFilters
                    text: "可点击下方表格行快速按 Agent 或模型筛选"
                    font.pixelSize: Theme.caption
                    color: Theme.inkFaint
                    elide: Text.ElideRight
                }
            }
        }
    }

    // Agent Selector Popup
    Popup {
        id: agentPopup
        objectName: "usageAgentPopup"
        parent: Overlay.overlay
        width: 240
        padding: 8
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        background: Surface {
            anchors.fill: parent
            anchors.margins: -14
            margin: 14
            cornerRadius: Theme.radiusMd
            floatsOverModal: true
            frostedFloater: true
        }
        contentItem: ColumnLayout {
            spacing: 4

            AbstractButton {
                id: allAgentOption
                objectName: "usage-agent-all"
                readonly property bool selected: root.selectedAgent === "all"
                Layout.fillWidth: true
                implicitHeight: 34
                leftPadding: 10; rightPadding: 10
                hoverEnabled: true
                onClicked: {
                    agentPopup.close()
                    root.selectAgentFilter("all")
                }
                background: Rectangle {
                    radius: Theme.radiusXs
                    color: allAgentOption.selected
                        ? Qt.alpha(Theme.accent, 0.14)
                        : (allAgentOption.hovered ? Qt.alpha(Theme.ink, 0.06) : "transparent")
                }
                contentItem: RowLayout {
                    spacing: 8
                    SymbolIcon { name: "bot"; color: allAgentOption.selected ? Theme.accent : Theme.inkMuted; width: 16; height: 16 }
                    Label {
                        text: "全部 Agent"
                        font.pixelSize: Theme.label
                        font.weight: allAgentOption.selected ? Font.DemiBold : Font.Normal
                        color: allAgentOption.selected ? Theme.accent : Theme.ink
                        Layout.fillWidth: true
                        verticalAlignment: Text.AlignVCenter
                    }
                    SymbolIcon {
                        visible: allAgentOption.selected
                        name: "check"
                        color: Theme.accent
                        width: 16; height: 16
                    }
                }
            }

            Rectangle {
                Layout.fillWidth: true
                height: 1
                color: Qt.alpha(Theme.hairline, 0.5)
            }

            Repeater {
                model: root.effectiveAgents
                delegate: AbstractButton {
                    id: agentOption
                    required property string modelData
                    readonly property bool selected: root.selectedAgent === modelData
                    objectName: "usage-agent-" + modelData
                    Layout.fillWidth: true
                    implicitHeight: 34
                    leftPadding: 10; rightPadding: 10
                    hoverEnabled: true
                    onClicked: {
                        agentPopup.close()
                        root.selectAgentFilter(modelData)
                    }
                    background: Rectangle {
                        radius: Theme.radiusXs
                        color: agentOption.selected
                            ? Qt.alpha(Theme.accent, 0.14)
                            : (agentOption.hovered ? Qt.alpha(Theme.ink, 0.06) : "transparent")
                    }
                    contentItem: RowLayout {
                        spacing: 8
                        AgentMark {
                            kind: agentOption.modelData
                            Layout.preferredWidth: 16; Layout.preferredHeight: 16
                        }
                        Label {
                            text: root.agentLabel(agentOption.modelData)
                            font.pixelSize: Theme.label
                            font.weight: agentOption.selected ? Font.DemiBold : Font.Normal
                            color: agentOption.selected ? Theme.agent(agentOption.modelData) : Theme.ink
                            Layout.fillWidth: true
                            elide: Text.ElideRight
                            verticalAlignment: Text.AlignVCenter
                        }
                        SymbolIcon {
                            visible: agentOption.selected
                            name: "check"
                            color: Theme.accent
                            width: 16; height: 16
                        }
                    }
                }
            }
        }
    }

    // Model Selector Popup (with inline search across all models)
    Popup {
        id: modelPopup
        objectName: "usageModelPopup"
        parent: Overlay.overlay
        width: 340
        padding: 10
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        onOpened: {
            modelSearchInput.forceActiveFocus()
        }
        background: Surface {
            anchors.fill: parent
            anchors.margins: -14
            margin: 14
            cornerRadius: Theme.radiusMd
            floatsOverModal: true
            frostedFloater: true
        }
        contentItem: ColumnLayout {
            spacing: 8

            // Search box
            Item {
                Layout.fillWidth: true
                implicitHeight: 36

                Surface {
                    anchors.fill: parent
                    cornerRadius: Theme.radiusSm
                    inset: true
                    margin: 4
                    shadowScale: 0.4
                }

                RowLayout {
                    anchors.fill: parent
                    anchors.leftMargin: 10
                    anchors.rightMargin: 8
                    spacing: 6

                    SymbolIcon {
                        name: "search"
                        color: Theme.inkFaint
                        width: 16; height: 16
                    }

                    TextField {
                        id: modelSearchInput
                        objectName: "usageModelSearchField"
                        Layout.fillWidth: true
                        text: root.modelSearchQuery
                        onTextChanged: root.modelSearchQuery = text
                        placeholderText: "搜索模型…"
                        placeholderTextColor: Theme.inkFaint
                        color: Theme.ink
                        font.pixelSize: Theme.label
                        background: null
                        leftPadding: 0; rightPadding: 0
                        topPadding: 4; bottomPadding: 4
                    }

                    AbstractButton {
                        visible: root.modelSearchQuery.length > 0
                        implicitWidth: 24; implicitHeight: 24
                        onClicked: {
                            root.modelSearchQuery = ""
                            modelSearchInput.forceActiveFocus()
                        }
                        contentItem: Item {
                            SymbolIcon {
                                anchors.centerIn: parent
                                name: "close"
                                color: Theme.inkMuted
                                width: 14; height: 14
                            }
                        }
                        background: Item {}
                    }
                }
            }

            // "全部模型" pinned option
            AbstractButton {
                id: allModelOption
                objectName: "usage-model-all"
                readonly property bool selected: root.selectedModel === "all"
                visible: root.modelSearchQuery.trim().length === 0
                Layout.fillWidth: true
                implicitHeight: 34
                leftPadding: 10; rightPadding: 10
                hoverEnabled: true
                onClicked: {
                    modelPopup.close()
                    root.selectModelFilter("all")
                }
                background: Rectangle {
                    radius: Theme.radiusXs
                    color: allModelOption.selected
                        ? Qt.alpha(Theme.accent, 0.14)
                        : (allModelOption.hovered ? Qt.alpha(Theme.ink, 0.06) : "transparent")
                }
                contentItem: RowLayout {
                    spacing: 8
                    Label {
                        text: "全部模型"
                        font.pixelSize: Theme.label
                        font.weight: allModelOption.selected ? Font.DemiBold : Font.Normal
                        color: allModelOption.selected ? Theme.accent : Theme.ink
                        Layout.fillWidth: true
                        verticalAlignment: Text.AlignVCenter
                    }
                    Label {
                        text: String(root.effectiveModels.length)
                        font.pixelSize: Theme.caption
                        font.features: ({ "tnum": 1 })
                        color: Theme.inkFaint
                    }
                    SymbolIcon {
                        visible: allModelOption.selected
                        name: "check"
                        color: Theme.accent
                        width: 16; height: 16
                    }
                }
            }

            Rectangle {
                visible: root.modelSearchQuery.trim().length === 0
                Layout.fillWidth: true
                height: 1
                color: Qt.alpha(Theme.hairline, 0.5)
            }

            Label {
                visible: root.filteredModels.length === 0
                text: "未找到匹配模型"
                font.pixelSize: Theme.caption
                color: Theme.inkMuted
                horizontalAlignment: Text.AlignHCenter
                Layout.fillWidth: true
                Layout.topMargin: 12; Layout.bottomMargin: 12
            }

            ListView {
                id: modelListView
                visible: root.filteredModels.length > 0
                Layout.fillWidth: true
                Layout.preferredHeight: Math.min(264, root.filteredModels.length * 36)
                clip: true
                spacing: 2
                boundsBehavior: Flickable.StopAtBounds
                ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }
                model: root.filteredModels
                delegate: AbstractButton {
                    id: modelOption
                    required property string modelData
                    readonly property bool selected: root.selectedModel === modelData
                    objectName: "usage-model-" + modelData
                    width: modelListView.width
                    implicitHeight: 34
                    leftPadding: 10; rightPadding: 10
                    hoverEnabled: true
                    onClicked: {
                        modelPopup.close()
                        root.selectModelFilter(modelData)
                    }
                    background: Rectangle {
                        radius: Theme.radiusXs
                        color: modelOption.selected
                            ? Qt.alpha(Theme.accent, 0.14)
                            : (modelOption.hovered ? Qt.alpha(Theme.ink, 0.06) : "transparent")
                    }
                    contentItem: RowLayout {
                        spacing: 8
                        Label {
                            text: modelOption.modelData
                            font.pixelSize: Theme.caption
                            font.weight: modelOption.selected ? Font.DemiBold : Font.Normal
                            color: modelOption.selected ? Theme.accent : Theme.ink
                            Layout.fillWidth: true
                            elide: Text.ElideMiddle
                            verticalAlignment: Text.AlignVCenter
                        }
                        SymbolIcon {
                            visible: modelOption.selected
                            name: "check"
                            color: Theme.accent
                            width: 16; height: 16
                        }
                    }
                }
            }
        }
    }

    // Quiet info panel (hidden by default)
    Card {
        visible: root.infoExpanded
        Layout.fillWidth: true
        contentWidth: availableWidth
        contentHeight: infoCol.implicitHeight
        ColumnLayout {
            id: infoCol
            width: parent.width
            spacing: 6
            Label {
                text: "数据来源：本机各 Agent 会话日志（无需本地代理）"
                font.pixelSize: Theme.label
                font.weight: Font.DemiBold
                color: Theme.ink
                wrapMode: Text.WordWrap
                Layout.fillWidth: true
            }
            Label {
                text: "已覆盖：Orbis Bot（含多项目 Bot 总管会话）、Claude Code、Codex、Pi、DeepSeek、OpenCode、Kimi Code、Antigravity。OpenClaw 与 Hermes 当前暂不支持本地 Token 日志统计。"
                font.pixelSize: Theme.caption
                color: Theme.inkMuted
                wrapMode: Text.WordWrap
                Layout.fillWidth: true
            }
            Label {
                text: "费用按内置模型 API 单价估算，仅供参考，不代表订阅或账号实际扣费。"
                font.pixelSize: Theme.caption
                color: Theme.inkMuted
                wrapMode: Text.WordWrap
                Layout.fillWidth: true
            }
            Rectangle {
                Layout.fillWidth: true
                Layout.topMargin: 4
                height: 1
                color: Qt.alpha(Theme.hairline, 0.6)
            }
            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Label {
                    text: "日常同步仅增量读取新增日志；如清理过历史文件，可重新全量校准。"
                    font.pixelSize: Theme.caption
                    color: Theme.inkMuted
                    wrapMode: Text.WordWrap
                    Layout.fillWidth: true
                }
                ActionButton {
                    objectName: "usageForceRebuildButton"
                    text: root.loading ? "同步中" : "全量重建统计"
                    implicitHeight: 36
                    font.pixelSize: Theme.label
                    enabled: root.ready && !root.loading
                    onClicked: root.requestSync(true)
                }
            }
        }
    }

    // Error card
    Card {
        visible: root.errorText.length > 0
        Layout.fillWidth: true
        contentWidth: availableWidth
        contentHeight: errorRow.implicitHeight
        RowLayout {
            id: errorRow
            width: parent.width
            spacing: 10
            SymbolIcon { name: "warning"; color: Theme.danger; width: 18; height: 18 }
            Label {
                text: root.errorText
                color: Theme.danger
                font.pixelSize: Theme.label
                wrapMode: Text.WordWrap
                Layout.fillWidth: true
            }
            ActionButton {
                text: "关闭"
                implicitHeight: 36
                font.pixelSize: Theme.label
                onClicked: if (root.controller) root.controller.clearTokenUsageError()
            }
        }
    }

    // 4 Hero KPI Cards
    GridLayout {
        Layout.fillWidth: true
        columns: 4
        columnSpacing: 12
        rowSpacing: 12

        Card {
            Layout.fillWidth: true
            contentWidth: availableWidth
            contentHeight: kpiTokensCol.implicitHeight
            ColumnLayout {
                id: kpiTokensCol
                width: parent.width
                spacing: 6
                RowLayout {
                    Layout.fillWidth: true
                    Label { text: "总消耗 Tokens"; font.pixelSize: Theme.caption; color: Theme.inkMuted; Layout.fillWidth: true }
                    AbstractButton {
                        objectName: "usageToggleBreakdown"
                        implicitHeight: 22
                        leftPadding: 4; rightPadding: 4
                        onClicked: root.tokenBreakdownExpanded = !root.tokenBreakdownExpanded
                        contentItem: Label {
                            text: root.tokenBreakdownExpanded ? "收起" : "分项"
                            font.pixelSize: Theme.caption
                            font.weight: Font.Medium
                            color: Theme.accent
                        }
                    }
                }
                Label {
                    objectName: "usageTotalTokensValue"
                    text: root.formatTokens(root.summary.totalTokens)
                    font.pixelSize: Theme.title
                    font.weight: Font.DemiBold
                    font.features: ({ "tnum": 1 })
                    color: Theme.ink
                }
                Label {
                    text: "输入 " + root.formatTokens(root.summary.inputTokens) + " · 输出 " + root.formatTokens(root.summary.outputTokens)
                    font.pixelSize: Theme.caption
                    font.features: ({ "tnum": 1 })
                    color: Theme.inkMuted
                    elide: Text.ElideRight
                    Layout.fillWidth: true
                }
            }
        }

        Card {
            Layout.fillWidth: true
            contentWidth: availableWidth
            contentHeight: kpiCostCol.implicitHeight
            ColumnLayout {
                id: kpiCostCol
                width: parent.width
                spacing: 6
                Label { text: "估算费用"; font.pixelSize: Theme.caption; color: Theme.inkMuted }
                Label {
                    objectName: "usageTotalCostValue"
                    text: root.formatCost(
                        root.summary.totalCostUsd,
                        !(Number(root.summary.requestCount || 0) > 0 && Number(root.summary.unpricedRequests || 0) >= Number(root.summary.requestCount || 0))
                    )
                    font.pixelSize: Theme.title
                    font.weight: Font.DemiBold
                    font.features: ({ "tnum": 1 })
                    color: Theme.ink
                }
                Label {
                    text: Number(root.summary.unpricedRequests || 0) > 0
                        ? ("含 " + Number(root.summary.unpricedRequests) + " 条未定价")
                        : "按内置单价估算"
                    font.pixelSize: Theme.caption
                    font.features: ({ "tnum": 1 })
                    color: Theme.inkMuted
                    elide: Text.ElideRight
                    Layout.fillWidth: true
                }
            }
        }

        Card {
            Layout.fillWidth: true
            contentWidth: availableWidth
            contentHeight: kpiReqCol.implicitHeight
            ColumnLayout {
                id: kpiReqCol
                width: parent.width
                spacing: 6
                Label { text: "请求次数"; font.pixelSize: Theme.caption; color: Theme.inkMuted }
                Label {
                    objectName: "usageRequestCountValue"
                    text: String(Number(root.summary.requestCount || 0))
                    font.pixelSize: Theme.title
                    font.weight: Font.DemiBold
                    font.features: ({ "tnum": 1 })
                    color: Theme.ink
                }
                Label {
                    text: root.byAgentRows.length > 0 ? (root.byAgentRows.length + " 个活跃 Agent") : "暂无记录"
                    font.pixelSize: Theme.caption
                    font.features: ({ "tnum": 1 })
                    color: Theme.inkMuted
                    elide: Text.ElideRight
                    Layout.fillWidth: true
                }
            }
        }

        Card {
            Layout.fillWidth: true
            contentWidth: availableWidth
            contentHeight: kpiCacheCol.implicitHeight
            ColumnLayout {
                id: kpiCacheCol
                width: parent.width
                spacing: 6
                Label { text: "缓存命中率"; font.pixelSize: Theme.caption; color: Theme.inkMuted }
                Label {
                    objectName: "usageCacheHitRateValue"
                    text: root.formatPercent(root.summary.cacheHitRate)
                    font.pixelSize: Theme.title
                    font.weight: Font.DemiBold
                    font.features: ({ "tnum": 1 })
                    color: Theme.success
                }
                Label {
                    text: "命中 " + root.formatTokens(root.summary.cacheReadTokens) + " · 写入 " + root.formatTokens(root.summary.cacheCreationTokens)
                    font.pixelSize: Theme.caption
                    font.features: ({ "tnum": 1 })
                    color: Theme.inkMuted
                    elide: Text.ElideRight
                    Layout.fillWidth: true
                }
            }
        }
    }

    // Optional expanded 4-bucket token breakdown
    Card {
        visible: root.tokenBreakdownExpanded
        Layout.fillWidth: true
        contentWidth: availableWidth
        contentHeight: breakdownCol.implicitHeight
        ColumnLayout {
            id: breakdownCol
            width: parent.width
            spacing: 12

            // Proportional 4-segment bar
            Rectangle {
                readonly property real total: Math.max(1, Number(root.summary.totalTokens || 0))
                readonly property real inputRatio: Number(root.summary.inputTokens || 0) / total
                readonly property real outputRatio: Number(root.summary.outputTokens || 0) / total
                readonly property real cacheReadRatio: Number(root.summary.cacheReadTokens || 0) / total
                readonly property real cacheWriteRatio: Number(root.summary.cacheCreationTokens || 0) / total
                Layout.fillWidth: true
                height: 8
                radius: 4
                color: Qt.alpha(Theme.hairline, 0.5)
                clip: true

                Row {
                    anchors.fill: parent
                    Rectangle { width: parent.width * parent.parent.inputRatio; height: parent.height; color: Theme.accent }
                    Rectangle { width: parent.width * parent.parent.outputRatio; height: parent.height; color: Theme.warning }
                    Rectangle { width: parent.width * parent.parent.cacheReadRatio; height: parent.height; color: Theme.success }
                    Rectangle { width: parent.width * parent.parent.cacheWriteRatio; height: parent.height; color: Qt.alpha(Theme.accent, 0.45) }
                }
            }

            GridLayout {
                Layout.fillWidth: true
                columns: 4
                columnSpacing: 16
                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 4
                    RowLayout {
                        spacing: 6
                        Rectangle { width: 8; height: 8; radius: 4; color: Theme.accent }
                        Label { text: "新增输入"; font.pixelSize: Theme.caption; color: Theme.inkMuted }
                    }
                    Label { text: root.formatTokens(root.summary.inputTokens); font.pixelSize: Theme.body; font.weight: Font.DemiBold; font.features: ({ "tnum": 1 }); color: Theme.ink }
                }
                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 4
                    RowLayout {
                        spacing: 6
                        Rectangle { width: 8; height: 8; radius: 4; color: Theme.warning }
                        Label { text: "输出"; font.pixelSize: Theme.caption; color: Theme.inkMuted }
                    }
                    Label { text: root.formatTokens(root.summary.outputTokens); font.pixelSize: Theme.body; font.weight: Font.DemiBold; font.features: ({ "tnum": 1 }); color: Theme.ink }
                }
                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 4
                    RowLayout {
                        spacing: 6
                        Rectangle { width: 8; height: 8; radius: 4; color: Theme.success }
                        Label { text: "缓存读取"; font.pixelSize: Theme.caption; color: Theme.inkMuted }
                    }
                    Label { text: root.formatTokens(root.summary.cacheReadTokens); font.pixelSize: Theme.body; font.weight: Font.DemiBold; font.features: ({ "tnum": 1 }); color: Theme.success }
                }
                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 4
                    RowLayout {
                        spacing: 6
                        Rectangle { width: 8; height: 8; radius: 4; color: Qt.alpha(Theme.accent, 0.45) }
                        Label { text: "缓存写入"; font.pixelSize: Theme.caption; color: Theme.inkMuted }
                    }
                    Label { text: root.formatTokens(root.summary.cacheCreationTokens); font.pixelSize: Theme.body; font.weight: Font.DemiBold; font.features: ({ "tnum": 1 }); color: Theme.ink }
                }
            }
        }
    }

    // Trend chart card
    Card {
        Layout.fillWidth: true
        contentWidth: availableWidth
        contentHeight: trendCol.implicitHeight
        ColumnLayout {
            id: trendCol
            width: parent.width
            spacing: 12

            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Label { text: "使用趋势"; font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink }
                Label {
                    text: root.hoveredTrendIndex >= 0 && root.hoveredTrendIndex < root.trendPoints.length
                        ? root.trendReadout(root.trendPoints[root.hoveredTrendIndex])
                        : (root.snapshot.trendGranularity === "hour" ? "按小时统计" : "按天统计")
                    font.pixelSize: Theme.caption
                    font.features: ({ "tnum": 1 })
                    color: Theme.inkMuted
                    Layout.fillWidth: true
                    elide: Text.ElideRight
                }

                // Inset segmented track for metric switch
                Item {
                    implicitWidth: metricRow.implicitWidth + 8
                    implicitHeight: 34

                    Surface {
                        anchors.fill: parent
                        anchors.margins: -4
                        cornerRadius: 17
                        inset: true
                        margin: 4
                        shadowScale: 0.4
                    }

                    Row {
                        id: metricRow
                        anchors.centerIn: parent
                        spacing: 2
                        Repeater {
                            model: [
                                { id: "tokens", label: "Tokens" },
                                { id: "cost", label: "费用" },
                                { id: "requests", label: "请求" }
                            ]
                            delegate: AbstractButton {
                                id: metricBtn
                                required property var modelData
                                readonly property bool selected: root.trendMetric === modelData.id
                                objectName: "usage-metric-" + modelData.id
                                padding: 0
                                implicitHeight: 26
                                implicitWidth: Math.max(52, Theme.capsuleWidth(26, metricLbl.implicitWidth, false, false, 0, 0))
                                hoverEnabled: true
                                HoverHandler { cursorShape: Qt.PointingHandCursor }
                                onClicked: root.trendMetric = modelData.id
                                background: Rectangle {
                                    radius: 13
                                    color: metricBtn.selected
                                        ? Theme.surfaceTop
                                        : (metricBtn.hovered ? Qt.alpha(Theme.surfaceTop, 0.55) : "transparent")
                                    Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                                }
                                contentItem: Label {
                                    id: metricLbl
                                    text: metricBtn.modelData.label
                                    font.pixelSize: Theme.caption
                                    font.weight: metricBtn.selected ? Font.DemiBold : Font.Medium
                                    color: metricBtn.selected ? Theme.accent : (metricBtn.hovered ? Theme.ink : Theme.inkMuted)
                                    verticalAlignment: Text.AlignVCenter
                                    horizontalAlignment: Text.AlignHCenter
                                }
                            }
                        }
                    }
                }
            }

            Item {
                objectName: "usageTrendViewport"
                Layout.fillWidth: true
                implicitHeight: 176

                Canvas {
                    id: trendCanvas
                    anchors.fill: parent
                    onWidthChanged: requestPaint()
                    onHeightChanged: requestPaint()
                    onPaint: {
                        const ctx = getContext("2d")
                        ctx.clearRect(0, 0, width, height)
                        const pts = root.trendPoints || []
                        const padLeft = 8
                        const padRight = 8
                        const padTop = 10
                        const padBottom = 26
                        const chartW = Math.max(10, width - padLeft - padRight)
                        const chartH = Math.max(10, height - padTop - padBottom)

                        // Horizontal guide lines
                        ctx.strokeStyle = Qt.alpha(Theme.hairline, 0.7)
                        ctx.lineWidth = 1
                        for (let g = 0; g <= 3; g++) {
                            const y = Math.round(padTop + (chartH * g) / 3) + 0.5
                            ctx.beginPath()
                            ctx.moveTo(padLeft, y)
                            ctx.lineTo(width - padRight, y)
                            ctx.stroke()
                        }

                        if (pts.length === 0) return

                        let maxVal = 0
                        for (let i = 0; i < pts.length; i++) {
                            const v = root.trendValue(pts[i])
                            if (v > maxVal) maxVal = v
                        }

                        const slotW = chartW / pts.length
                        const barW = Math.max(4, Math.min(32, slotW * 0.58))

                        for (let i = 0; i < pts.length; i++) {
                            const v = root.trendValue(pts[i])
                            const ratio = maxVal > 0 ? (v / maxVal) : 0
                            const barH = v > 0 ? Math.max(3, ratio * chartH) : 0
                            const x = padLeft + i * slotW + (slotW - barW) / 2
                            const y = padTop + chartH - barH

                            if (barH > 0) {
                                const active = i === root.hoveredTrendIndex
                                ctx.fillStyle = active ? Theme.accent : Qt.alpha(Theme.accent, Theme.dark ? 0.72 : 0.78)
                                const r = Math.min(4, barW / 2, barH / 2)
                                ctx.beginPath()
                                ctx.moveTo(x, y + barH)
                                ctx.lineTo(x, y + r)
                                ctx.quadraticCurveTo(x, y, x + r, y)
                                ctx.lineTo(x + barW - r, y)
                                ctx.quadraticCurveTo(x + barW, y, x + barW, y + r)
                                ctx.lineTo(x + barW, y + barH)
                                ctx.closePath()
                                ctx.fill()
                            }
                        }
                    }
                }

                Repeater {
                    model: root.trendPoints.length
                    delegate: Label {
                        required property int index
                        readonly property int count: root.trendPoints.length
                        readonly property int stride: Math.max(1, Math.ceil(count / 8))
                        readonly property int minEndGap: Math.max(1, Math.ceil(stride * 0.75))
                        readonly property real chartW: Math.max(10, trendCanvas.width - 16)
                        readonly property real slotW: count > 0 ? (chartW / count) : chartW
                        visible: count > 0 && (index === count - 1 || (index % stride === 0 && (count - 1 - index) >= minEndGap))
                        text: index < count ? String((root.trendPoints[index] && root.trendPoints[index].label) || "") : ""
                        font.pixelSize: Theme.caption
                        font.features: ({ "tnum": 1 })
                        color: Theme.inkMuted
                        x: Math.max(0, Math.min(trendCanvas.width - implicitWidth, 8 + index * slotW + slotW / 2 - implicitWidth / 2))
                        y: trendCanvas.height - implicitHeight - 2
                    }
                }

                MouseArea {
                    anchors.fill: parent
                    hoverEnabled: true
                    onPositionChanged: function(mouse) {
                        const pts = root.trendPoints || []
                        if (pts.length === 0) { root.hoveredTrendIndex = -1; return }
                        const padLeft = 8
                        const chartW = Math.max(1, width - 16)
                        const idx = Math.floor(((mouse.x - padLeft) / chartW) * pts.length)
                        const clamped = idx >= 0 && idx < pts.length ? idx : -1
                        if (clamped !== root.hoveredTrendIndex) {
                            root.hoveredTrendIndex = clamped
                            trendCanvas.requestPaint()
                        }
                    }
                    onExited: {
                        if (root.hoveredTrendIndex !== -1) {
                            root.hoveredTrendIndex = -1
                            trendCanvas.requestPaint()
                        }
                    }
                }
            }
        }
    }

    // 24-week Activity Heatmap Card
    Card {
        Layout.fillWidth: true
        contentWidth: availableWidth
        contentHeight: heatmapCol.implicitHeight
        ColumnLayout {
            id: heatmapCol
            width: parent.width
            spacing: 10

            RowLayout {
                Layout.fillWidth: true
                spacing: 8
                Label { text: "活跃热力图"; font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink }
                Label {
                    text: root.hoveredHeatIndex >= 0 && root.hoveredHeatIndex < root.heatmapCells.length
                        ? root.heatReadout(root.heatmapCells[root.hoveredHeatIndex])
                        : "近 24 周每日用量"
                    font.pixelSize: Theme.caption
                    font.features: ({ "tnum": 1 })
                    color: Theme.inkMuted
                    Layout.fillWidth: true
                    elide: Text.ElideRight
                }
                RowLayout {
                    spacing: 4
                    Label { text: "少"; font.pixelSize: Theme.caption; color: Theme.inkFaint }
                    Repeater {
                        model: [0, 1, 2, 3, 4]
                        delegate: Rectangle {
                            required property int modelData
                            width: 11; height: 11; radius: 3
                            color: modelData === 0
                                ? Qt.alpha(Theme.hairline, Theme.dark ? 0.55 : 0.75)
                                : Qt.alpha(Theme.accent, [0, 0.25, 0.48, 0.72, 0.96][modelData])
                        }
                    }
                    Label { text: "多"; font.pixelSize: Theme.caption; color: Theme.inkFaint }
                }
            }

            Item {
                objectName: "usageHeatmapViewport"
                Layout.fillWidth: true
                implicitHeight: 148

                Canvas {
                    id: heatmapCanvas
                    anchors.fill: parent
                    onWidthChanged: requestPaint()
                    onHeightChanged: requestPaint()
                    onPaint: {
                        const ctx = getContext("2d")
                        ctx.clearRect(0, 0, width, height)
                        const cells = root.heatmapCells || []
                        if (cells.length === 0) return

                        const cols = Math.ceil(cells.length / 7)
                        const rows = 7
                        const gap = 4
                        const cellSize = Math.max(8, Math.min(16, Math.floor((width - (cols - 1) * gap) / cols)))
                        const gridW = cols * cellSize + (cols - 1) * gap
                        const offsetX = Math.max(0, Math.floor((width - gridW) / 2))
                        const offsetY = 4

                        for (let i = 0; i < cells.length; i++) {
                            const col = Math.floor(i / rows)
                            const row = i % rows
                            const x = offsetX + col * (cellSize + gap)
                            const y = offsetY + row * (cellSize + gap)
                            const lvl = Number(cells[i].level || 0)
                            ctx.fillStyle = lvl === 0
                                ? Qt.alpha(Theme.hairline, Theme.dark ? 0.45 : 0.65)
                                : Qt.alpha(Theme.accent, [0, 0.25, 0.48, 0.72, 0.96][Math.min(4, lvl)])
                            ctx.beginPath()
                            ctx.roundedRect(x, y, cellSize, cellSize, 3.5, 3.5)
                            ctx.fill()
                            if (i === root.hoveredHeatIndex) {
                                ctx.strokeStyle = Theme.ink
                                ctx.lineWidth = 1.2
                                ctx.stroke()
                            }
                        }
                    }
                }

                MouseArea {
                    anchors.fill: parent
                    hoverEnabled: true
                    onPositionChanged: function(mouse) {
                        const cells = root.heatmapCells || []
                        if (cells.length === 0) return
                        const cols = Math.ceil(cells.length / 7)
                        const rows = 7
                        const gap = 4
                        const cellSize = Math.max(8, Math.min(16, Math.floor((width - (cols - 1) * gap) / cols)))
                        const gridW = cols * cellSize + (cols - 1) * gap
                        const offsetX = Math.max(0, Math.floor((width - gridW) / 2))
                        const offsetY = 4
                        const col = Math.floor((mouse.x - offsetX) / (cellSize + gap))
                        const row = Math.floor((mouse.y - offsetY) / (cellSize + gap))
                        const idx = (col >= 0 && col < cols && row >= 0 && row < rows) ? (col * rows + row) : -1
                        const validIdx = idx >= 0 && idx < cells.length ? idx : -1
                        if (validIdx !== root.hoveredHeatIndex) {
                            root.hoveredHeatIndex = validIdx
                            heatmapCanvas.requestPaint()
                        }
                    }
                    onExited: {
                        if (root.hoveredHeatIndex !== -1) {
                            root.hoveredHeatIndex = -1
                            heatmapCanvas.requestPaint()
                        }
                    }
                }
            }
        }
    }

    // Detail tables card
    Card {
        Layout.fillWidth: true
        contentWidth: availableWidth
        contentHeight: detailCol.implicitHeight
        ColumnLayout {
            id: detailCol
            width: parent.width
            spacing: 12

            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                // Inset segmented track for detail tabs
                Item {
                    implicitWidth: detailTabRow.implicitWidth + 8
                    implicitHeight: 36

                    Surface {
                        anchors.fill: parent
                        anchors.margins: -4
                        cornerRadius: 18
                        inset: true
                        margin: 4
                        shadowScale: 0.4
                    }

                    Row {
                        id: detailTabRow
                        anchors.centerIn: parent
                        spacing: 2
                        Repeater {
                            model: [
                                { id: "agent", label: "按 Agent" },
                                { id: "model", label: "按模型" },
                                { id: "requests", label: "最近请求" }
                            ]
                            delegate: AbstractButton {
                                id: detailBtn
                                required property var modelData
                                readonly property bool selected: root.detailTab === modelData.id
                                objectName: "usage-tab-" + modelData.id
                                padding: 0
                                implicitHeight: 28
                                implicitWidth: Math.max(72, Theme.capsuleWidth(28, detailTabLbl.implicitWidth, false, false, 0, 0))
                                hoverEnabled: true
                                HoverHandler { cursorShape: Qt.PointingHandCursor }
                                onClicked: root.detailTab = modelData.id
                                background: Rectangle {
                                    radius: 14
                                    color: detailBtn.selected
                                        ? Theme.surfaceTop
                                        : (detailBtn.hovered ? Qt.alpha(Theme.surfaceTop, 0.55) : "transparent")
                                    Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                                }
                                contentItem: Label {
                                    id: detailTabLbl
                                    text: detailBtn.modelData.label
                                    font.pixelSize: Theme.caption
                                    font.weight: detailBtn.selected ? Font.DemiBold : Font.Medium
                                    color: detailBtn.selected ? Theme.accent : (detailBtn.hovered ? Theme.ink : Theme.inkMuted)
                                    verticalAlignment: Text.AlignVCenter
                                    horizontalAlignment: Text.AlignHCenter
                                }
                            }
                        }
                    }
                }

                Item { Layout.fillWidth: true }

                Label {
                    visible: (root.detailTab === "agent" && root.byAgentRows.length > 0)
                        || (root.detailTab === "model" && root.byModelRows.length > 0)
                    text: root.detailTab === "agent" ? "点击行按 Agent 筛选" : "点击行按模型筛选"
                    font.pixelSize: Theme.caption
                    color: Theme.inkFaint
                }
            }

            // Tab 1: By Agent
            ColumnLayout {
                visible: root.detailTab === "agent"
                Layout.fillWidth: true
                spacing: 4

                Label {
                    visible: root.byAgentRows.length === 0
                    text: "当前筛选范围内暂无用量记录"
                    font.pixelSize: Theme.label
                    color: Theme.inkMuted
                    Layout.topMargin: 8; Layout.bottomMargin: 8
                }

                RowLayout {
                    visible: root.byAgentRows.length > 0
                    Layout.fillWidth: true
                    Layout.leftMargin: 8; Layout.rightMargin: 8
                    Layout.bottomMargin: 4
                    spacing: 8
                    Label { text: "Agent"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.fillWidth: true }
                    Label { text: "请求"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 64; horizontalAlignment: Text.AlignRight }
                    Label { text: "新增输入"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 82; horizontalAlignment: Text.AlignRight }
                    Label { text: "输出"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 76; horizontalAlignment: Text.AlignRight }
                    Label { text: "缓存命中"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 78; horizontalAlignment: Text.AlignRight }
                    Label { text: "总 Tokens"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 88; horizontalAlignment: Text.AlignRight }
                    Label { text: "估算费用"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 88; horizontalAlignment: Text.AlignRight }
                }

                Repeater {
                    model: root.byAgentRows
                    delegate: ColumnLayout {
                        required property var modelData
                        readonly property bool isFiltered: root.selectedAgent === modelData.agentKind
                        Layout.fillWidth: true
                        spacing: 2
                        Rectangle { Layout.fillWidth: true; height: 1; color: Qt.alpha(Theme.hairline, 0.5) }
                        AbstractButton {
                            id: agentRowBtn
                            objectName: "usage-row-agent-" + modelData.agentKind
                            Layout.fillWidth: true
                            implicitHeight: 36
                            leftPadding: 8; rightPadding: 8
                            hoverEnabled: true
                            onClicked: root.selectAgentFilter(isFiltered ? "all" : modelData.agentKind)
                            background: Rectangle {
                                radius: Theme.radiusXs
                                color: isFiltered
                                    ? Qt.alpha(Theme.accent, 0.12)
                                    : (agentRowBtn.hovered ? Qt.alpha(Theme.ink, 0.05) : "transparent")
                            }
                            contentItem: RowLayout {
                                spacing: 8
                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 8
                                    AgentMark { kind: modelData.agentKind; Layout.preferredWidth: 18; Layout.preferredHeight: 18 }
                                    Label {
                                        text: root.agentLabel(modelData.agentKind)
                                        font.pixelSize: Theme.label
                                        font.weight: isFiltered ? Font.DemiBold : Font.Medium
                                        color: isFiltered ? Theme.agent(modelData.agentKind) : Theme.ink
                                        elide: Text.ElideRight
                                        Layout.fillWidth: true
                                    }
                                }
                                Label { text: String(Number(modelData.requestCount || 0)); font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: Theme.inkMuted; Layout.preferredWidth: 64; horizontalAlignment: Text.AlignRight }
                                Label { text: root.formatTokens(modelData.inputTokens); font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: Theme.inkMuted; Layout.preferredWidth: 82; horizontalAlignment: Text.AlignRight }
                                Label { text: root.formatTokens(modelData.outputTokens); font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: Theme.inkMuted; Layout.preferredWidth: 76; horizontalAlignment: Text.AlignRight }
                                Label { text: root.formatPercent(modelData.cacheHitRate); font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: Theme.success; Layout.preferredWidth: 78; horizontalAlignment: Text.AlignRight }
                                Label { text: root.formatTokens(modelData.totalTokens); font.pixelSize: Theme.label; font.weight: Font.DemiBold; font.features: ({ "tnum": 1 }); color: Theme.ink; Layout.preferredWidth: 88; horizontalAlignment: Text.AlignRight }
                                Label {
                                    objectName: "usage-agent-cost-" + modelData.agentKind
                                    text: root.formatCost(modelData.costUsd, modelData.priced)
                                    font.pixelSize: Theme.label
                                    font.features: ({ "tnum": 1 })
                                    color: modelData.priced === false ? Theme.inkFaint : Theme.ink
                                    Layout.preferredWidth: 88
                                    horizontalAlignment: Text.AlignRight
                                }
                            }
                        }
                    }
                }
            }

            // Tab 2: By Model
            ColumnLayout {
                visible: root.detailTab === "model"
                Layout.fillWidth: true
                spacing: 4

                Label {
                    visible: root.byModelRows.length === 0
                    text: "当前筛选范围内暂无模型统计"
                    font.pixelSize: Theme.label
                    color: Theme.inkMuted
                    Layout.topMargin: 8; Layout.bottomMargin: 8
                }

                RowLayout {
                    visible: root.byModelRows.length > 0
                    Layout.fillWidth: true
                    Layout.leftMargin: 8; Layout.rightMargin: 8
                    Layout.bottomMargin: 4
                    spacing: 8
                    Label { text: "模型"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.fillWidth: true }
                    Label { text: "Agent"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 110 }
                    Label { text: "请求"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 64; horizontalAlignment: Text.AlignRight }
                    Label { text: "总 Tokens"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 88; horizontalAlignment: Text.AlignRight }
                    Label { text: "缓存命中"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 78; horizontalAlignment: Text.AlignRight }
                    Label { text: "估算费用"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 88; horizontalAlignment: Text.AlignRight }
                }

                Repeater {
                    model: root.byModelRows
                    delegate: ColumnLayout {
                        required property var modelData
                        readonly property string modelId: String(modelData.model || "unknown")
                        readonly property bool isFiltered: root.selectedModel === modelId
                        Layout.fillWidth: true
                        spacing: 2
                        Rectangle { Layout.fillWidth: true; height: 1; color: Qt.alpha(Theme.hairline, 0.5) }
                        AbstractButton {
                            id: modelRowBtn
                            objectName: "usage-row-model-" + modelId
                            Layout.fillWidth: true
                            implicitHeight: 36
                            leftPadding: 8; rightPadding: 8
                            hoverEnabled: true
                            onClicked: root.selectModelFilter(isFiltered ? "all" : modelId)
                            background: Rectangle {
                                radius: Theme.radiusXs
                                color: isFiltered
                                    ? Qt.alpha(Theme.accent, 0.12)
                                    : (modelRowBtn.hovered ? Qt.alpha(Theme.ink, 0.05) : "transparent")
                            }
                            contentItem: RowLayout {
                                spacing: 8
                                Label {
                                    text: modelId
                                    font.pixelSize: Theme.label
                                    font.weight: isFiltered ? Font.DemiBold : Font.Medium
                                    color: isFiltered ? Theme.accent : Theme.ink
                                    elide: Text.ElideRight
                                    Layout.fillWidth: true
                                }
                                Label {
                                    text: root.agentLabel(modelData.agentKind)
                                    font.pixelSize: Theme.caption
                                    color: Theme.agent(modelData.agentKind)
                                    elide: Text.ElideRight
                                    Layout.preferredWidth: 110
                                }
                                Label { text: String(Number(modelData.requestCount || 0)); font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: Theme.inkMuted; Layout.preferredWidth: 64; horizontalAlignment: Text.AlignRight }
                                Label { text: root.formatTokens(modelData.totalTokens); font.pixelSize: Theme.label; font.weight: Font.DemiBold; font.features: ({ "tnum": 1 }); color: Theme.ink; Layout.preferredWidth: 88; horizontalAlignment: Text.AlignRight }
                                Label { text: root.formatPercent(modelData.cacheHitRate); font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: Theme.success; Layout.preferredWidth: 78; horizontalAlignment: Text.AlignRight }
                                Label { text: root.formatCost(modelData.costUsd, modelData.priced); font.pixelSize: Theme.label; font.features: ({ "tnum": 1 }); color: modelData.priced === false ? Theme.inkFaint : Theme.ink; Layout.preferredWidth: 88; horizontalAlignment: Text.AlignRight }
                            }
                        }
                    }
                }
            }

            // Tab 3: Recent Requests
            ColumnLayout {
                visible: root.detailTab === "requests"
                Layout.fillWidth: true
                spacing: 6

                Label {
                    visible: root.recentRows.length === 0
                    text: "当前筛选范围内暂无请求明细"
                    font.pixelSize: Theme.label
                    color: Theme.inkMuted
                    Layout.topMargin: 8; Layout.bottomMargin: 8
                }

                RowLayout {
                    visible: root.recentRows.length > 0
                    Layout.fillWidth: true
                    Layout.leftMargin: 8; Layout.rightMargin: 8
                    spacing: 8
                    Label { text: "时间"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 100 }
                    Label { text: "Agent"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 100 }
                    Label { text: "模型"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.fillWidth: true }
                    Label { text: "输入"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 74; horizontalAlignment: Text.AlignRight }
                    Label { text: "输出"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 74; horizontalAlignment: Text.AlignRight }
                    Label { text: "缓存读"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 78; horizontalAlignment: Text.AlignRight }
                    Label { text: "费用"; font.pixelSize: Theme.caption; color: Theme.inkFaint; Layout.preferredWidth: 84; horizontalAlignment: Text.AlignRight }
                }

                Repeater {
                    model: root.recentRows
                    delegate: ColumnLayout {
                        required property var modelData
                        Layout.fillWidth: true
                        spacing: 6
                        Rectangle { Layout.fillWidth: true; height: 1; color: Qt.alpha(Theme.hairline, 0.5) }
                        RowLayout {
                            Layout.fillWidth: true
                            Layout.leftMargin: 8; Layout.rightMargin: 8
                            spacing: 8
                            Label { text: root.formatRequestTime(modelData.timestampMs); font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.inkMuted; Layout.preferredWidth: 100 }
                            Label { text: root.agentLabel(modelData.agentKind); font.pixelSize: Theme.caption; color: Theme.agent(modelData.agentKind); elide: Text.ElideRight; Layout.preferredWidth: 100 }
                            Label { text: String(modelData.model || "unknown"); font.pixelSize: Theme.caption; color: Theme.ink; elide: Text.ElideRight; Layout.fillWidth: true }
                            Label { text: root.formatTokens(modelData.inputTokens); font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.inkMuted; Layout.preferredWidth: 74; horizontalAlignment: Text.AlignRight }
                            Label { text: root.formatTokens(modelData.outputTokens); font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.inkMuted; Layout.preferredWidth: 74; horizontalAlignment: Text.AlignRight }
                            Label { text: root.formatTokens(modelData.cacheReadTokens); font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: Theme.success; Layout.preferredWidth: 78; horizontalAlignment: Text.AlignRight }
                            Label { text: root.formatCost(modelData.costUsd, modelData.priced); font.pixelSize: Theme.caption; font.features: ({ "tnum": 1 }); color: modelData.priced === false ? Theme.inkFaint : Theme.ink; Layout.preferredWidth: 84; horizontalAlignment: Text.AlignRight }
                        }
                    }
                }
            }
        }
    }
}
