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
    property bool modelsExpanded: false
    readonly property int collapsedModelLimit: 6
    property int hoveredTrendIndex: -1
    property int hoveredHeatIndex: -1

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

    readonly property var visibleModels: {
        const all = effectiveModels
        if (modelsExpanded || all.length <= collapsedModelLimit) return all
        const sliced = all.slice(0, collapsedModelLimit)
        if (selectedModel !== "all" && sliced.indexOf(selectedModel) < 0) {
            sliced[sliced.length - 1] = selectedModel
        }
        return sliced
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
    spacing: 16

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

    // Top filter & sync toolbar
    RowLayout {
        Layout.fillWidth: true
        spacing: 10

        RowLayout {
            spacing: 6
            Repeater {
                model: root.rangeOptions
                delegate: AbstractButton {
                    id: rangePill
                    required property var modelData
                    readonly property bool selected: root.selectedRange === modelData.id
                    objectName: "usage-range-" + modelData.id
                    implicitHeight: 34
                    leftPadding: 12; rightPadding: 12
                    topPadding: 6; bottomPadding: 6
                    hoverEnabled: true
                    onClicked: {
                        if (root.selectedRange !== modelData.id) {
                            root.selectedRange = modelData.id
                            root.requestLoad(false, false)
                        }
                    }
                    contentItem: Label {
                        text: rangePill.modelData.label
                        font.pixelSize: Theme.label
                        font.weight: rangePill.selected ? Font.DemiBold : Font.Normal
                        color: rangePill.selected ? Theme.accent : Theme.inkMuted
                        verticalAlignment: Text.AlignVCenter
                        horizontalAlignment: Text.AlignHCenter
                    }
                    background: Surface {
                        anchors.fill: parent
                        anchors.margins: -8
                        margin: 8
                        cornerRadius: Theme.radiusSm
                        inset: rangePill.selected || rangePill.down
                        opacity: rangePill.selected || rangePill.hovered || rangePill.down ? 1 : 0.6
                    }
                }
            }
        }

        Item { Layout.fillWidth: true }

        Label {
            objectName: "usageLastSyncedLabel"
            text: root.loading ? "正在同步…" : root.formatSyncTime(root.snapshot.lastSyncedAt)
            font.pixelSize: Theme.caption
            color: Theme.inkMuted
        }

        AbstractButton {
            id: infoButton
            objectName: "usageInfoButton"
            implicitWidth: 34; implicitHeight: 34
            hoverEnabled: true
            Accessible.name: "统计说明"
            onClicked: root.infoExpanded = !root.infoExpanded
            contentItem: Item {
                SymbolIcon {
                    anchors.centerIn: parent
                    name: "info"
                    color: root.infoExpanded || infoButton.hovered ? Theme.accent : Theme.inkMuted
                    width: 18; height: 18
                }
            }
            background: Surface {
                anchors.fill: parent
                anchors.margins: -8
                margin: 8
                cornerRadius: Theme.radiusSm
                inset: root.infoExpanded || infoButton.down
                opacity: root.infoExpanded || infoButton.hovered ? 1 : 0
            }
        }

        ActionButton {
            objectName: "usageSyncButton"
            text: root.loading ? "同步中" : "立即同步"
            enabled: root.ready && !root.loading
            onClicked: root.requestSync(false)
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
                text: "已覆盖：Claude Code、Codex、Pi、DeepSeek、OpenCode、Kimi Code、Antigravity。OpenClaw 与 Hermes 当前暂不支持本地 Token 日志统计。"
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
                    enabled: root.ready && !root.loading
                    onClicked: root.requestSync(true)
                }
            }
        }
    }

    // Agent filter pills
    Flow {
        Layout.fillWidth: true
        spacing: 8
        visible: root.effectiveAgents.length > 0

        AbstractButton {
            id: allAgentPill
            objectName: "usage-agent-all"
            readonly property bool selected: root.selectedAgent === "all"
            implicitHeight: 32
            leftPadding: 12; rightPadding: 12
            hoverEnabled: true
            onClicked: {
                if (root.selectedAgent !== "all") {
                    root.selectedAgent = "all"
                    root.requestLoad(false, false)
                }
            }
            contentItem: Label {
                text: "全部 Agent"
                font.pixelSize: Theme.caption
                font.weight: allAgentPill.selected ? Font.DemiBold : Font.Normal
                color: allAgentPill.selected ? Theme.accent : Theme.inkMuted
                verticalAlignment: Text.AlignVCenter
            }
            background: Surface {
                anchors.fill: parent
                anchors.margins: -6
                margin: 6
                cornerRadius: Theme.radiusSm
                inset: allAgentPill.selected || allAgentPill.down
                opacity: allAgentPill.selected || allAgentPill.hovered ? 1 : 0.55
            }
        }

        Repeater {
            model: root.effectiveAgents
            delegate: AbstractButton {
                id: agentPill
                required property string modelData
                readonly property bool selected: root.selectedAgent === modelData
                objectName: "usage-agent-" + modelData
                implicitHeight: 32
                leftPadding: 10; rightPadding: 12
                hoverEnabled: true
                onClicked: {
                    if (root.selectedAgent !== modelData) {
                        root.selectedAgent = modelData
                        if (root.selectedModel !== "all") {
                            root.selectedModel = "all"
                        }
                        root.requestLoad(false, false)
                    }
                }
                contentItem: RowLayout {
                    spacing: 6
                    AgentMark {
                        kind: agentPill.modelData
                        Layout.preferredWidth: 16
                        Layout.preferredHeight: 16
                    }
                    Label {
                        text: root.agentLabel(agentPill.modelData)
                        font.pixelSize: Theme.caption
                        font.weight: agentPill.selected ? Font.DemiBold : Font.Normal
                        color: agentPill.selected ? Theme.agent(agentPill.modelData) : Theme.inkMuted
                        verticalAlignment: Text.AlignVCenter
                    }
                }
                background: Surface {
                    anchors.fill: parent
                    anchors.margins: -6
                    margin: 6
                    cornerRadius: Theme.radiusSm
                    inset: agentPill.selected || agentPill.down
                    opacity: agentPill.selected || agentPill.hovered ? 1 : 0.55
                }
            }
        }
    }

    // Model filter pills (collapsed to top 6 by default to avoid multi-row chip walls)
    Flow {
        Layout.fillWidth: true
        spacing: 8
        visible: root.effectiveModels.length > 0

        AbstractButton {
            id: allModelPill
            objectName: "usage-model-all"
            readonly property bool selected: root.selectedModel === "all"
            implicitHeight: 30
            leftPadding: 12; rightPadding: 12
            hoverEnabled: true
            onClicked: {
                if (root.selectedModel !== "all") {
                    root.selectedModel = "all"
                    root.requestLoad(false, false)
                }
            }
            contentItem: Label {
                text: "全部模型"
                font.pixelSize: Theme.caption
                font.weight: allModelPill.selected ? Font.DemiBold : Font.Normal
                color: allModelPill.selected ? Theme.accent : Theme.inkMuted
                verticalAlignment: Text.AlignVCenter
            }
            background: Surface {
                anchors.fill: parent
                anchors.margins: -6
                margin: 6
                cornerRadius: Theme.radiusXs
                inset: allModelPill.selected || allModelPill.down
                opacity: allModelPill.selected || allModelPill.hovered ? 1 : 0.5
            }
        }

        Repeater {
            model: root.visibleModels
            delegate: AbstractButton {
                id: modelPill
                required property string modelData
                readonly property bool selected: root.selectedModel === modelData
                objectName: "usage-model-" + modelData
                implicitHeight: 30
                leftPadding: 10; rightPadding: 10
                hoverEnabled: true
                onClicked: {
                    if (root.selectedModel !== modelData) {
                        root.selectedModel = modelData
                        root.requestLoad(false, false)
                    }
                }
                contentItem: Label {
                    text: modelPill.modelData
                    font.pixelSize: Theme.caption
                    font.weight: modelPill.selected ? Font.DemiBold : Font.Normal
                    color: modelPill.selected ? Theme.accent : Theme.inkMuted
                    verticalAlignment: Text.AlignVCenter
                }
                background: Surface {
                    anchors.fill: parent
                    anchors.margins: -6
                    margin: 6
                    cornerRadius: Theme.radiusXs
                    inset: modelPill.selected || modelPill.down
                    opacity: modelPill.selected || modelPill.hovered ? 1 : 0.5
                }
            }
        }

        AbstractButton {
            id: moreModelsPill
            objectName: "usageToggleModels"
            visible: root.effectiveModels.length > root.collapsedModelLimit
            implicitHeight: 30
            leftPadding: 10; rightPadding: 10
            hoverEnabled: true
            onClicked: root.modelsExpanded = !root.modelsExpanded
            contentItem: Label {
                text: root.modelsExpanded
                    ? "收起"
                    : ("+" + (root.effectiveModels.length - root.visibleModels.length) + " 个模型")
                font.pixelSize: Theme.caption
                font.weight: Font.Medium
                color: Theme.accent
                verticalAlignment: Text.AlignVCenter
            }
            background: Surface {
                anchors.fill: parent
                anchors.margins: -6
                margin: 6
                cornerRadius: Theme.radiusXs
                inset: moreModelsPill.down
                opacity: moreModelsPill.hovered || root.modelsExpanded ? 1 : 0.65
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
                            color: Theme.accent
                        }
                    }
                }
                Label {
                    objectName: "usageTotalTokensValue"
                    text: root.formatTokens(root.summary.totalTokens)
                    font.pixelSize: Theme.title
                    font.weight: Font.DemiBold
                    color: Theme.ink
                }
                Label {
                    text: "输入 " + root.formatTokens(root.summary.inputTokens) + " · 输出 " + root.formatTokens(root.summary.outputTokens)
                    font.pixelSize: Theme.caption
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
                    color: Theme.ink
                }
                Label {
                    text: Number(root.summary.unpricedRequests || 0) > 0
                        ? ("含 " + Number(root.summary.unpricedRequests) + " 条未定价")
                        : "按内置单价估算"
                    font.pixelSize: Theme.caption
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
                    color: Theme.ink
                }
                Label {
                    text: root.byAgentRows.length > 0 ? (root.byAgentRows.length + " 个活跃 Agent") : "暂无记录"
                    font.pixelSize: Theme.caption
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
                    color: Theme.success
                }
                Label {
                    text: "命中 " + root.formatTokens(root.summary.cacheReadTokens) + " · 写入 " + root.formatTokens(root.summary.cacheCreationTokens)
                    font.pixelSize: Theme.caption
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
        contentHeight: breakdownGrid.implicitHeight
        GridLayout {
            id: breakdownGrid
            width: parent.width
            columns: 4
            columnSpacing: 16
            ColumnLayout {
                Layout.fillWidth: true
                spacing: 4
                Label { text: "新增输入"; font.pixelSize: Theme.caption; color: Theme.inkMuted }
                Label { text: root.formatTokens(root.summary.inputTokens); font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink }
            }
            ColumnLayout {
                Layout.fillWidth: true
                spacing: 4
                Label { text: "输出"; font.pixelSize: Theme.caption; color: Theme.inkMuted }
                Label { text: root.formatTokens(root.summary.outputTokens); font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink }
            }
            ColumnLayout {
                Layout.fillWidth: true
                spacing: 4
                Label { text: "缓存读取"; font.pixelSize: Theme.caption; color: Theme.inkMuted }
                Label { text: root.formatTokens(root.summary.cacheReadTokens); font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.success }
            }
            ColumnLayout {
                Layout.fillWidth: true
                spacing: 4
                Label { text: "缓存写入"; font.pixelSize: Theme.caption; color: Theme.inkMuted }
                Label { text: root.formatTokens(root.summary.cacheCreationTokens); font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink }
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
                    color: Theme.inkMuted
                    Layout.fillWidth: true
                    elide: Text.ElideRight
                }
                RowLayout {
                    spacing: 4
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
                            implicitHeight: 28
                            leftPadding: 10; rightPadding: 10
                            hoverEnabled: true
                            onClicked: root.trendMetric = modelData.id
                            contentItem: Label {
                                text: metricBtn.modelData.label
                                font.pixelSize: Theme.caption
                                font.weight: metricBtn.selected ? Font.DemiBold : Font.Normal
                                color: metricBtn.selected ? Theme.accent : Theme.inkMuted
                                verticalAlignment: Text.AlignVCenter
                            }
                            background: Surface {
                                anchors.fill: parent
                                anchors.margins: -6
                                margin: 6
                                cornerRadius: Theme.radiusXs
                                inset: metricBtn.selected || metricBtn.down
                                opacity: metricBtn.selected || metricBtn.hovered ? 1 : 0.45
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
                spacing: 8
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
                        implicitHeight: 32
                        leftPadding: 12; rightPadding: 12
                        hoverEnabled: true
                        onClicked: root.detailTab = modelData.id
                        contentItem: Label {
                            text: detailBtn.modelData.label
                            font.pixelSize: Theme.label
                            font.weight: detailBtn.selected ? Font.DemiBold : Font.Normal
                            color: detailBtn.selected ? Theme.accent : Theme.inkMuted
                            verticalAlignment: Text.AlignVCenter
                        }
                        background: Surface {
                            anchors.fill: parent
                            anchors.margins: -6
                            margin: 6
                            cornerRadius: Theme.radiusSm
                            inset: detailBtn.selected || detailBtn.down
                            opacity: detailBtn.selected || detailBtn.hovered ? 1 : 0.5
                        }
                    }
                }
                Item { Layout.fillWidth: true }
            }

            // Tab 1: By Agent
            ColumnLayout {
                visible: root.detailTab === "agent"
                Layout.fillWidth: true
                spacing: 8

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
                        Layout.fillWidth: true
                        spacing: 6
                        Rectangle { Layout.fillWidth: true; height: 1; color: Qt.alpha(Theme.hairline, 0.55) }
                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 8
                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 8
                                AgentMark { kind: modelData.agentKind; Layout.preferredWidth: 18; Layout.preferredHeight: 18 }
                                Label {
                                    text: root.agentLabel(modelData.agentKind)
                                    font.pixelSize: Theme.label
                                    font.weight: Font.Medium
                                    color: Theme.ink
                                    elide: Text.ElideRight
                                    Layout.fillWidth: true
                                }
                            }
                            Label { text: String(Number(modelData.requestCount || 0)); font.pixelSize: Theme.label; color: Theme.inkMuted; Layout.preferredWidth: 64; horizontalAlignment: Text.AlignRight }
                            Label { text: root.formatTokens(modelData.inputTokens); font.pixelSize: Theme.label; color: Theme.inkMuted; Layout.preferredWidth: 82; horizontalAlignment: Text.AlignRight }
                            Label { text: root.formatTokens(modelData.outputTokens); font.pixelSize: Theme.label; color: Theme.inkMuted; Layout.preferredWidth: 76; horizontalAlignment: Text.AlignRight }
                            Label { text: root.formatPercent(modelData.cacheHitRate); font.pixelSize: Theme.label; color: Theme.success; Layout.preferredWidth: 78; horizontalAlignment: Text.AlignRight }
                            Label { text: root.formatTokens(modelData.totalTokens); font.pixelSize: Theme.label; font.weight: Font.DemiBold; color: Theme.ink; Layout.preferredWidth: 88; horizontalAlignment: Text.AlignRight }
                            Label {
                                objectName: "usage-agent-cost-" + modelData.agentKind
                                text: root.formatCost(modelData.costUsd, modelData.priced)
                                font.pixelSize: Theme.label
                                color: modelData.priced === false ? Theme.inkFaint : Theme.ink
                                Layout.preferredWidth: 88
                                horizontalAlignment: Text.AlignRight
                            }
                        }
                    }
                }
            }

            // Tab 2: By Model
            ColumnLayout {
                visible: root.detailTab === "model"
                Layout.fillWidth: true
                spacing: 8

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
                        Layout.fillWidth: true
                        spacing: 6
                        Rectangle { Layout.fillWidth: true; height: 1; color: Qt.alpha(Theme.hairline, 0.55) }
                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 8
                            Label {
                                text: String(modelData.model || "unknown")
                                font.pixelSize: Theme.label
                                font.weight: Font.Medium
                                color: Theme.ink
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
                            Label { text: String(Number(modelData.requestCount || 0)); font.pixelSize: Theme.label; color: Theme.inkMuted; Layout.preferredWidth: 64; horizontalAlignment: Text.AlignRight }
                            Label { text: root.formatTokens(modelData.totalTokens); font.pixelSize: Theme.label; font.weight: Font.DemiBold; color: Theme.ink; Layout.preferredWidth: 88; horizontalAlignment: Text.AlignRight }
                            Label { text: root.formatPercent(modelData.cacheHitRate); font.pixelSize: Theme.label; color: Theme.success; Layout.preferredWidth: 78; horizontalAlignment: Text.AlignRight }
                            Label { text: root.formatCost(modelData.costUsd, modelData.priced); font.pixelSize: Theme.label; color: modelData.priced === false ? Theme.inkFaint : Theme.ink; Layout.preferredWidth: 88; horizontalAlignment: Text.AlignRight }
                        }
                    }
                }
            }

            // Tab 3: Recent Requests
            ColumnLayout {
                visible: root.detailTab === "requests"
                Layout.fillWidth: true
                spacing: 8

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
                        Rectangle { Layout.fillWidth: true; height: 1; color: Qt.alpha(Theme.hairline, 0.55) }
                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 8
                            Label { text: root.formatRequestTime(modelData.timestampMs); font.pixelSize: Theme.caption; color: Theme.inkMuted; Layout.preferredWidth: 100 }
                            Label { text: root.agentLabel(modelData.agentKind); font.pixelSize: Theme.caption; color: Theme.agent(modelData.agentKind); elide: Text.ElideRight; Layout.preferredWidth: 100 }
                            Label { text: String(modelData.model || "unknown"); font.pixelSize: Theme.caption; color: Theme.ink; elide: Text.ElideRight; Layout.fillWidth: true }
                            Label { text: root.formatTokens(modelData.inputTokens); font.pixelSize: Theme.caption; color: Theme.inkMuted; Layout.preferredWidth: 74; horizontalAlignment: Text.AlignRight }
                            Label { text: root.formatTokens(modelData.outputTokens); font.pixelSize: Theme.caption; color: Theme.inkMuted; Layout.preferredWidth: 74; horizontalAlignment: Text.AlignRight }
                            Label { text: root.formatTokens(modelData.cacheReadTokens); font.pixelSize: Theme.caption; color: Theme.success; Layout.preferredWidth: 78; horizontalAlignment: Text.AlignRight }
                            Label { text: root.formatCost(modelData.costUsd, modelData.priced); font.pixelSize: Theme.caption; color: modelData.priced === false ? Theme.inkFaint : Theme.ink; Layout.preferredWidth: 84; horizontalAlignment: Text.AlignRight }
                        }
                    }
                }
            }
        }
    }
}
