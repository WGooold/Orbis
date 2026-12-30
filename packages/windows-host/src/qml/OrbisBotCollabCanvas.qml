import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Orbis.Host
import "AgentCatalog.js" as AgentCatalog
import "BotWorkbench.js" as Workbench

Popup {
    id: root
    objectName: "orbisBotCollabCanvasModal"
    parent: Overlay.overlay
    x: parent ? Math.round((parent.width - width) / 2) : 0
    y: parent ? Math.round((parent.height - height) / 2) : 0
    width: Math.min(Math.max(460, (Overlay.overlay ? Overlay.overlay.width : 980) - 56), 960)
    height: Math.min(Math.max(460, (Overlay.overlay ? Overlay.overlay.height : 720) - 56), 660)
    padding: 24
    modal: true
    closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside

    property var group: null
    property var members: []
    property bool connected: true
    signal closeRequested()
    signal controlRequested(string action, string groupId, string nodeId)
    signal openItemRequested(var item)

    property string selectedNodeId: ""

    readonly property bool splitLayout: availableWidth >= 680
    readonly property var nodes: group && group.nodes ? group.nodes : []
    readonly property var edges: resolveEffectiveEdges()
    readonly property var artifacts: group && group.sharedArtifacts ? group.sharedArtifacts : []
    readonly property var selectedNode: {
        for (let i = 0; i < nodes.length; ++i) {
            if (nodes[i].nodeId === selectedNodeId) return nodes[i]
        }
        return nodes.length > 0 ? nodes[0] : null
    }
    readonly property bool hasDispatchNodes: nodes.some(n => n && String(n.nodeId).startsWith("dispatch:"))
    readonly property var linkedMember: {
        const node = selectedNode
        if (!node || !node.itemId || node.status === "queued" || !members) return null
        const matches = members.filter(i => i && i.id === node.itemId)
        if (matches.length !== 1) return null
        const item = matches[0]
        if (item.origin === "watched" || item.agentKind !== node.agentKind) return null
        return String(item.sessionId || "").trim() || String(item.runtimeId || "").trim() ? item : null
    }
    readonly property bool canOpenSelectedSession: root.connected && linkedMember !== null
    readonly property var feedbackEdges: edges.filter(e => e && e.kind === "review_feedback")
    readonly property int completedNodesCount: nodes.filter(n => n && n.status === "completed").length
    readonly property var layoutMetrics: computeLayoutMetrics()

    onClosed: root.closeRequested()
    onVisibleChanged: if (visible) graphCanvas.requestPaint()

    onGroupChanged: {
        if (group) {
            if (nodes.length > 0 && (!selectedNodeId || !nodes.some(n => n.nodeId === selectedNodeId))) {
                selectedNodeId = nodes[0].nodeId
            }
            if (!visible) open()
            graphCanvas.requestPaint()
        } else if (visible) {
            close()
        }
    }

    onSelectedNodeIdChanged: graphCanvas.requestPaint()
    onEdgesChanged: graphCanvas.requestPaint()

    function resolveEffectiveEdges() {
        if (!group) return []
        if (group.edges && group.edges.length > 0) return group.edges
        const list = group.nodes || []
        const byId = {}
        for (let i = 0; i < list.length; ++i) {
            if (list[i] && list[i].nodeId) byId[list[i].nodeId] = list[i]
        }
        const out = []
        for (let i = 0; i < list.length; ++i) {
            const n = list[i]
            if (!n || !n.nodeId) continue
            const deps = n.dependsOn || []
            for (let di = 0; di < deps.length; ++di) {
                const depId = String(deps[di] || "")
                if (!depId || !byId[depId]) continue
                const src = byId[depId]
                out.push({
                    fromNodeId: depId,
                    toNodeId: n.nodeId,
                    kind: group.mode === "race" ? "race_compete" : "data",
                    active: src.status === "completed" || n.status === "running" || n.status === "completed"
                })
            }
            const rw = n.reworkTarget
            const rwTarget = typeof rw === "string" ? rw : (rw && (rw.nodeId || rw.targetNodeId) ? String(rw.nodeId || rw.targetNodeId) : "")
            if (rwTarget && byId[rwTarget]) {
                out.push({
                    fromNodeId: n.nodeId,
                    toNodeId: rwTarget,
                    kind: "review_feedback",
                    active: n.status === "running" || n.status === "needs_you"
                })
            }
        }
        return out
    }

    function modeLabel(mode) {
        if (mode === "dag") return "并行分治"
        if (mode === "review_loop") return "写 + 审"
        if (mode === "race") return "双模型比稿"
        return "自由编排"
    }

    function roleLabel(role) {
        if (role === "planner") return "规划"
        if (role === "implementer") return "实现"
        if (role === "reviewer") return "只读审查"
        if (role === "verifier") return "验证"
        if (role === "integrator") return "汇聚集成"
        if (role === "contestant") return "候选方案"
        return role || "节点"
    }

    function statusColor(st) {
        if (st === "draft") return Theme.accent
        if (st === "completed") return Theme.success
        if (st === "running") return Theme.accent
        if (st === "needs_you") return Theme.warning
        if (st === "failed" || st === "rejected" || st === "cancelled") return Theme.danger
        return Theme.inkFaint
    }

    function nodeTrait(node) {
        if (!node) return ""
        if (node.joinMode === "pick_one") return "择优定标门"
        if (node.reworkTarget) {
            if (typeof node.reworkTarget === "object" && node.reworkTarget.maxRounds) {
                return "打回上限 " + node.reworkTarget.maxRounds + " 轮"
            }
            return "支持打回返工"
        }
        if (node.workspaceFrom && String(node.workspaceFrom).length > 0) return "共享上游工作树"
        return ""
    }

    function computeLayoutMetrics() {
        const hasExplicitLayers = nodes.some(n => n && Number(n.layer || 0) > 0)
        const layerOf = {}
        if (hasExplicitLayers) {
            for (let i = 0; i < nodes.length; ++i) {
                layerOf[nodes[i].nodeId] = Math.max(0, Number(nodes[i].layer || 0))
            }
        } else {
            const incoming = {}
            for (let i = 0; i < nodes.length; ++i) {
                layerOf[nodes[i].nodeId] = 0
                incoming[nodes[i].nodeId] = []
            }
            for (let i = 0; i < edges.length; ++i) {
                const e = edges[i]
                if (!e || e.kind === "review_feedback") continue
                if (incoming[e.toNodeId] !== undefined && layerOf[e.fromNodeId] !== undefined && e.fromNodeId !== e.toNodeId) {
                    incoming[e.toNodeId].push(e.fromNodeId)
                }
            }
            // Longest-path layering bounded by nodes.length to stay safe on any graph cycle.
            for (let iter = 0; iter < nodes.length; ++iter) {
                let changed = false
                for (let i = 0; i < nodes.length; ++i) {
                    const id = nodes[i].nodeId
                    const deps = incoming[id] || []
                    let best = layerOf[id]
                    for (let di = 0; di < deps.length; ++di) {
                        const cand = layerOf[deps[di]] + 1
                        if (cand > best && cand < nodes.length) best = cand
                    }
                    if (best !== layerOf[id]) {
                        layerOf[id] = best
                        changed = true
                    }
                }
                if (!changed) break
            }
        }
        const byLayer = {}
        const layers = []
        let maxPerLayer = 1
        for (let i = 0; i < nodes.length; ++i) {
            const l = layerOf[nodes[i].nodeId] || 0
            if (!byLayer[l]) { byLayer[l] = []; layers.push(l) }
            byLayer[l].push(nodes[i])
            if (byLayer[l].length > maxPerLayer) maxPerLayer = byLayer[l].length
        }
        layers.sort((a, b) => a - b)
        return {
            byLayer: byLayer,
            layers: layers,
            layerCount: Math.max(1, layers.length),
            maxPerLayer: maxPerLayer
        }
    }

    function computePositions(width, height) {
        const metrics = layoutMetrics
        const layers = metrics.layers
        const byLayer = metrics.byLayer
        const pos = {}
        const nodeW = 140
        const padX = Math.max(nodeW / 2 + 16, 86)
        const usableW = Math.max(120, width - padX * 2)
        const stepX = layers.length > 1 ? usableW / (layers.length - 1) : 0
        const hasLoop = feedbackEdges.length > 0 || (group && group.mode === "review_loop")
        const loopSpace = hasLoop ? 54 : 16
        const usableH = Math.max(120, height - loopSpace)
        for (let li = 0; li < layers.length; ++li) {
            const list = byLayer[layers[li]] || []
            const x = layers.length === 1 ? width / 2 : padX + li * stepX
            const stepY = usableH / (list.length + 1)
            for (let ni = 0; ni < list.length; ++ni) {
                pos[list[ni].nodeId] = { x: x, y: Math.max(44, stepY * (ni + 1)) }
            }
        }
        return pos
    }

    Overlay.modal: Rectangle {
        color: Qt.alpha(Theme.scrim, 0.34)
    }

    enter: Transition {
        enabled: Theme.motionEnabled
        ParallelAnimation {
            NumberAnimation { property: "opacity"; from: 0; to: 1; duration: Theme.durPanel; easing.type: Easing.OutCubic }
            NumberAnimation { property: "scale"; from: 0.96; to: 1; duration: Theme.durPanel; easing.type: Easing.OutCubic }
        }
    }
    exit: Transition {
        enabled: Theme.motionEnabled
        ParallelAnimation {
            NumberAnimation { property: "opacity"; from: 1; to: 0; duration: Theme.durExit; easing.type: Easing.InCubic }
            NumberAnimation { property: "scale"; from: 1; to: 0.96; duration: Theme.durExit; easing.type: Easing.InCubic }
        }
    }

    background: Surface {
        anchors.fill: parent
        anchors.margins: -16
        margin: 16
        cornerRadius: Theme.radiusXl
        shadowScale: 1
        surface: Theme.surfaceBase
        floatsOverModal: true
    }

    contentItem: ColumnLayout {
        readonly property int orbisSurfaceLevel: 0
        spacing: 16

        // Header
        RowLayout {
            Layout.fillWidth: true
            spacing: 12

            ColumnLayout {
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                spacing: 4

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 10
                    Label {
                        text: group && group.status === "draft" ? "协作阵型草案" : "协作拓扑画布"
                        font.pixelSize: Theme.title
                        font.weight: Font.DemiBold
                        color: Theme.ink
                    }
                    Rectangle {
                        visible: !!group
                        implicitHeight: 24
                        implicitWidth: Theme.capsuleWidth(24, canvasModeLbl.implicitWidth, false, false, 0, 0)
                        radius: 12
                        color: Theme.accentSoft
                        Label {
                            id: canvasModeLbl
                            anchors.centerIn: parent
                            text: group ? root.modeLabel(group.mode) : ""
                            color: Theme.accent
                            font.pixelSize: Theme.caption
                            font.weight: Font.DemiBold
                        }
                    }
                    Label {
                        visible: !!group
                        text: root.completedNodesCount + "/" + root.nodes.length + " 节点完成"
                        color: Theme.inkMuted
                        font.pixelSize: Theme.caption
                        font.features: ({ "tnum": 1 })
                    }
                    Item { Layout.fillWidth: true }
                }

                Label {
                    text: group ? (group.title || "") : ""
                    font.pixelSize: Theme.label
                    color: Theme.inkMuted
                    elide: Text.ElideRight
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                }
            }

            ActionButton {
                visible: !!root.group && root.group.status === "draft"
                text: "开始执行"
                primary: true
                compact: true
                pill: true
                implicitHeight: 40
                font.pixelSize: Theme.label
                enabled: root.connected
                onClicked: root.controlRequested("start_collab_group", root.group.groupId, "")
            }

            ActionButton {
                text: "关闭"
                compact: true
                pill: true
                implicitHeight: 40
                font.pixelSize: Theme.label
                onClicked: root.close()
            }
        }

        // Draft guidance strip
        Rectangle {
            visible: !!root.group && root.group.status === "draft"
            Layout.fillWidth: true
            implicitHeight: draftHintLbl.implicitHeight + 16
            radius: Theme.radiusSm
            color: Theme.accentSoft
            Label {
                id: draftHintLbl
                anchors.fill: parent
                anchors.leftMargin: 14
                anchors.rightMargin: 14
                anchors.topMargin: 8
                anchors.bottomMargin: 8
                text: "草案预览中，尚未启动底层进程。点选节点核对分工与依赖，确认后点击开始执行。"
                color: Theme.accent
                font.pixelSize: Theme.caption
                wrapMode: Text.WordWrap
            }
        }

        // Main Split Stage: Graph Left + Inspector Right (stacks vertically on narrow windows)
        GridLayout {
            Layout.fillWidth: true
            Layout.fillHeight: true
            columns: root.splitLayout ? 2 : 1
            columnSpacing: 16
            rowSpacing: 14

            // Left: Recessed Interactive Graph Stage
            Item {
                id: graphStageBox
                Layout.fillWidth: true
                Layout.fillHeight: root.splitLayout
                Layout.preferredWidth: root.splitLayout ? Math.round(root.availableWidth * 0.60) : -1
                Layout.preferredHeight: root.splitLayout ? -1 : 250
                Layout.minimumHeight: 230

                Surface {
                    anchors.fill: parent
                    anchors.margins: -8
                    margin: 8
                    cornerRadius: Theme.radiusLg
                    inset: true
                    shadowScale: 0.45
                }

                Flickable {
                    id: graphFlick
                    anchors.fill: parent
                    anchors.margins: 4
                    clip: true
                    boundsBehavior: Flickable.StopAtBounds
                    contentWidth: Math.max(width, root.layoutMetrics.layerCount * 168 + 16)
                    contentHeight: Math.max(height, root.layoutMetrics.maxPerLayer * 92 + (root.feedbackEdges.length > 0 ? 72 : 32))
                    ScrollBar.horizontal: ScrollBar { policy: ScrollBar.AsNeeded }
                    ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }

                    Item {
                        width: graphFlick.contentWidth
                        height: graphFlick.contentHeight

                        Canvas {
                            id: graphCanvas
                            anchors.fill: parent
                            onWidthChanged: requestPaint()
                            onHeightChanged: requestPaint()
                            Connections {
                                target: Theme
                                function onThemeIdChanged() { graphCanvas.requestPaint() }
                            }
                            onPaint: {
                                const ctx = getContext("2d")
                                ctx.clearRect(0, 0, width, height)
                                const pos = root.computePositions(width, height)
                                const halfW = 70

                                for (let i = 0; i < root.edges.length; ++i) {
                                    const e = root.edges[i]
                                    const a = pos[e.fromNodeId]
                                    const b = pos[e.toNodeId]
                                    if (!a || !b) continue
                                    ctx.save()
                                    ctx.beginPath()
                                    if (e.kind === "review_feedback") {
                                        const col = e.active ? String(Theme.warning) : Qt.alpha(Theme.warning, 0.48)
                                        ctx.strokeStyle = col
                                        ctx.fillStyle = col
                                        ctx.lineWidth = e.active ? 2.2 : 1.6
                                        ctx.setLineDash([6, 4])
                                        const sy = a.y + 34
                                        const ey = b.y + 34
                                        const ctrlY = Math.min(height - 14, Math.max(sy, ey) + 42)
                                        ctx.moveTo(a.x, sy)
                                        ctx.quadraticCurveTo((a.x + b.x) / 2, ctrlY, b.x, ey)
                                        ctx.stroke()
                                        // Arrowhead pointing up into rework target
                                        ctx.setLineDash([])
                                        ctx.beginPath()
                                        ctx.moveTo(b.x, ey)
                                        ctx.lineTo(b.x - 5, ey + 7)
                                        ctx.lineTo(b.x + 5, ey + 7)
                                        ctx.closePath()
                                        ctx.fill()
                                    } else {
                                        const col = e.active ? String(Theme.accent) : String(Theme.hairline)
                                        ctx.strokeStyle = col
                                        ctx.fillStyle = col
                                        ctx.lineWidth = e.active ? 2.2 : 1.5
                                        if (e.kind === "race_compete" && !e.active) ctx.setLineDash([5, 4])
                                        const sx = a.x + halfW
                                        const ex = b.x - halfW
                                        const midX = (sx + ex) / 2
                                        ctx.moveTo(sx, a.y)
                                        ctx.bezierCurveTo(midX, a.y, midX, b.y, ex - 4, b.y)
                                        ctx.stroke()
                                        // Directional arrowhead
                                        ctx.setLineDash([])
                                        ctx.beginPath()
                                        ctx.moveTo(ex, b.y)
                                        ctx.lineTo(ex - 7, b.y - 4.5)
                                        ctx.lineTo(ex - 7, b.y + 4.5)
                                        ctx.closePath()
                                        ctx.fill()
                                    }
                                    ctx.restore()
                                }
                            }
                        }

                        Repeater {
                            model: root.nodes
                            delegate: AbstractButton {
                                id: nodeBtn
                                required property var modelData
                                readonly property var pt: root.computePositions(graphCanvas.width, graphCanvas.height)[modelData.nodeId] || { x: 100, y: 90 }
                                readonly property bool isSel: modelData.nodeId === root.selectedNodeId
                                readonly property color stCol: root.group && root.group.status === "draft" ? Theme.accent : root.statusColor(modelData.status)
                                x: Math.round(pt.x - width / 2)
                                y: Math.round(pt.y - height / 2)
                                width: 140
                                height: 68
                                padding: 0
                                hoverEnabled: true
                                opacity: modelData.status === "skipped" ? 0.55 : 1.0
                                Accessible.role: Accessible.Button
                                Accessible.name: (modelData.title || modelData.nodeId) + " " + AgentCatalog.botDisplayName(modelData.agentKind || "codex") + " " + Workbench.statusLabel(modelData.status)
                                Accessible.selected: isSel
                                HoverHandler { cursorShape: Qt.PointingHandCursor }
                                onClicked: {
                                    root.selectedNodeId = modelData.nodeId
                                    graphCanvas.requestPaint()
                                }

                                background: Surface {
                                    anchors.fill: parent
                                    anchors.margins: -8
                                    margin: 8
                                    cornerRadius: Theme.concentricRadius(Theme.radiusLg, 12)
                                    inset: nodeBtn.isSel || nodeBtn.down
                                    hovered: nodeBtn.hovered
                                    focused: nodeBtn.activeFocus
                                    shadowScale: 0.45
                                }

                                contentItem: Item {
                                    clip: true
                                    ColumnLayout {
                                        anchors.fill: parent
                                        anchors.leftMargin: 10
                                        anchors.rightMargin: 10
                                        anchors.topMargin: 8
                                        anchors.bottomMargin: 8
                                        spacing: 4

                                        RowLayout {
                                            Layout.fillWidth: true
                                            spacing: 6
                                            AgentMark {
                                                kind: nodeBtn.modelData.agentKind || "codex"
                                                Layout.preferredWidth: 16
                                                Layout.preferredHeight: 16
                                            }
                                            Label {
                                                text: nodeBtn.modelData.title || nodeBtn.modelData.nodeId
                                                font.pixelSize: Theme.caption
                                                font.weight: Font.DemiBold
                                                color: nodeBtn.isSel ? Theme.accent : Theme.ink
                                                elide: Text.ElideRight
                                                Layout.fillWidth: true
                                                Layout.minimumWidth: 0
                                            }
                                            StatusDot {
                                                color: nodeBtn.stCol
                                                idle: nodeBtn.modelData.status === "queued" || nodeBtn.modelData.status === "skipped"
                                                syncing: nodeBtn.modelData.status === "running"
                                            }
                                        }

                                        RowLayout {
                                            Layout.fillWidth: true
                                            spacing: 6
                                            Label {
                                                text: AgentCatalog.botDisplayName(nodeBtn.modelData.agentKind || "codex")
                                                font.pixelSize: Theme.caption
                                                font.weight: Font.Medium
                                                color: Theme.agent(nodeBtn.modelData.agentKind || "codex")
                                                elide: Text.ElideRight
                                            }
                                            Label {
                                                text: root.group && root.group.status === "draft" ? "待启动" : Workbench.statusLabel(nodeBtn.modelData.status)
                                                font.pixelSize: Theme.caption
                                                color: nodeBtn.stCol
                                                elide: Text.ElideRight
                                                Layout.fillWidth: true
                                                horizontalAlignment: Text.AlignRight
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        // Review feedback round badge anchored near bottom center of canvas
                        Rectangle {
                            visible: root.feedbackEdges.length > 0
                            anchors.horizontalCenter: parent.horizontalCenter
                            anchors.bottom: parent.bottom
                            anchors.bottomMargin: 8
                            implicitHeight: 24
                            implicitWidth: Theme.capsuleWidth(24, feedbackLbl.implicitWidth, false, false, 0, 0)
                            radius: 12
                            color: Qt.alpha(Theme.warning, Theme.dark ? 0.20 : 0.12)
                            Label {
                                id: feedbackLbl
                                anchors.centerIn: parent
                                text: {
                                    if (root.feedbackEdges.length > 0 && root.feedbackEdges[0].label) return root.feedbackEdges[0].label
                                    return "审查回环 第 " + (root.group ? (root.group.currentRound || 1) : 1) + "/" + (root.group ? (root.group.maxRounds || 3) : 3) + " 轮"
                                }
                                color: Theme.warning
                                font.pixelSize: Theme.caption
                                font.weight: Font.DemiBold
                                font.features: ({ "tnum": 1 })
                            }
                        }
                    }
                }
            }

            // Right: Selected Node Inspector Panel
            Rectangle {
                visible: root.selectedNode !== null
                Layout.fillWidth: true
                Layout.fillHeight: true
                Layout.preferredWidth: root.splitLayout ? Math.round(root.availableWidth * 0.40) : -1
                radius: Theme.radiusLg
                color: Theme.surfaceLift

                ColumnLayout {
                    readonly property int orbisSurfaceLevel: 1
                    anchors.fill: parent
                    anchors.margins: 16
                    spacing: 12

                    // Node Title & Status
                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 10
                        AgentMark {
                            kind: root.selectedNode ? (root.selectedNode.agentKind || "codex") : "codex"
                            Layout.preferredWidth: 22
                            Layout.preferredHeight: 22
                        }
                        ColumnLayout {
                            Layout.fillWidth: true
                            Layout.minimumWidth: 0
                            spacing: 2
                            Label {
                                text: root.selectedNode ? (root.selectedNode.title || root.selectedNode.nodeId) : ""
                                font.pixelSize: Theme.body
                                font.weight: Font.DemiBold
                                color: Theme.ink
                                wrapMode: Text.WordWrap
                                maximumLineCount: 2
                                elide: Text.ElideRight
                                Layout.fillWidth: true
                            }
                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 8
                                Label {
                                    text: root.selectedNode ? AgentCatalog.botDisplayName(root.selectedNode.agentKind || "codex") : ""
                                    font.pixelSize: Theme.caption
                                    font.weight: Font.DemiBold
                                    color: root.selectedNode ? Theme.agent(root.selectedNode.agentKind || "codex") : Theme.inkMuted
                                }
                                Label {
                                    text: root.selectedNode ? root.roleLabel(root.selectedNode.role)
                                        + (root.selectedNode.verdict === "request_changes" ? "  需要修改"
                                            : root.selectedNode.verdict === "approve" ? "  审查通过" : "") : ""
                                    font.pixelSize: Theme.caption
                                    color: Theme.inkMuted
                                }
                                Item { Layout.fillWidth: true }
                                StatusLabel {
                                    text: root.selectedNode ? (root.group && root.group.status === "draft" ? "待启动" : Workbench.statusLabel(root.selectedNode.status)) : ""
                                    color: root.selectedNode ? root.statusColor(root.selectedNode.status) : Theme.inkMuted
                                    dotColor: color
                                    idle: !root.selectedNode || root.selectedNode.status === "queued" || root.selectedNode.status === "skipped"
                                    syncing: !!root.selectedNode && root.selectedNode.status === "running"
                                    font.pixelSize: Theme.caption
                                    font.weight: Font.DemiBold
                                }
                            }
                        }
                    }

                    // Branch, Diff, Trait Metadata
                    Flow {
                        Layout.fillWidth: true
                        spacing: 8
                        Label {
                            visible: !!root.selectedNode
                            text: root.selectedNode && root.selectedNode.branch ? root.selectedNode.branch : "主目录"
                            font.family: Theme.monoFont
                            font.pixelSize: Theme.caption
                            color: Theme.inkMuted
                        }
                        Label {
                            visible: !!root.selectedNode && (root.selectedNode.diffAdditions !== undefined || root.selectedNode.diffDeletions !== undefined)
                            text: "+" + (root.selectedNode ? (root.selectedNode.diffAdditions || 0) : 0) + " / -" + (root.selectedNode ? (root.selectedNode.diffDeletions || 0) : 0)
                            font.family: Theme.monoFont
                            font.pixelSize: Theme.caption
                            font.weight: Font.DemiBold
                            font.features: ({ "tnum": 1 })
                            color: Theme.accent
                        }
                        Label {
                            visible: root.nodeTrait(root.selectedNode).length > 0
                            text: root.nodeTrait(root.selectedNode)
                            font.pixelSize: Theme.caption
                            font.weight: Font.DemiBold
                            color: root.selectedNode && root.selectedNode.reworkTarget ? Theme.warning : Theme.accent
                        }
                    }

                    // Scrollable Inspector Body
                    Flickable {
                        id: inspectorFlick
                        Layout.fillWidth: true
                        Layout.fillHeight: true
                        contentWidth: width
                        contentHeight: inspectorBodyCol.implicitHeight
                        clip: true
                        boundsBehavior: Flickable.StopAtBounds
                        ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }

                        ColumnLayout {
                            id: inspectorBodyCol
                            width: inspectorFlick.width
                            spacing: 12

                            // Calm flat luminance summary block (avoids clipped shadow edges inside ScrollView)
                            Rectangle {
                                Layout.fillWidth: true
                                implicitHeight: nodeSummaryLbl.implicitHeight + 20
                                radius: Theme.concentricRadius(Theme.radiusLg, 16)
                                color: Theme.surfaceBase
                                Label {
                                    id: nodeSummaryLbl
                                    anchors.fill: parent
                                    anchors.margins: 10
                                    textFormat: Text.PlainText
                                    text: root.selectedNode
                                        ? ((root.selectedNode.status === "running" && root.selectedNode.activitySummary)
                                            || root.selectedNode.summary
                                            || root.selectedNode.activitySummary
                                            || (root.group && root.group.status === "draft" ? "等待开始执行"
                                                : root.selectedNode.status === "queued" ? "等待调度中" : ""))
                                        : ""
                                    font.pixelSize: Theme.label
                                    color: Theme.ink
                                    wrapMode: Text.WordWrap
                                }
                            }

                            // Collapsible Activity Log
                            ColumnLayout {
                                readonly property var lines: root.selectedNode && root.selectedNode.activityLog || []
                                visible: lines.length > 0
                                Layout.fillWidth: true
                                spacing: 6
                                Connections {
                                    target: root
                                    function onSelectedNodeIdChanged() { activityToggle.expanded = false }
                                }
                                ActionButton {
                                    id: activityToggle
                                    property bool expanded: false
                                    text: (expanded ? "收起" : "展开") + "任务活动 (" + parent.lines.length + ")"
                                    symbol: "keyboard_arrow_down"
                                    compact: true
                                    pill: true
                                    implicitHeight: 34
                                    font.pixelSize: Theme.caption
                                    onClicked: expanded = !expanded
                                }
                                Rectangle {
                                    visible: activityToggle.expanded
                                    Layout.fillWidth: true
                                    implicitHeight: actLogLbl.implicitHeight + 16
                                    radius: Theme.concentricRadius(Theme.radiusLg, 16)
                                    color: Theme.surfaceBase
                                    Label {
                                        id: actLogLbl
                                        anchors.fill: parent
                                        anchors.margins: 8
                                        text: Array.prototype.join.call(parent.parent.lines, "\n")
                                        textFormat: Text.PlainText
                                        color: Theme.inkMuted
                                        font.family: Theme.monoFont
                                        font.pixelSize: Theme.caption
                                        wrapMode: Text.WordWrap
                                    }
                                }
                            }

                            // Shared Handoff Artifacts (on-demand context)
                            ColumnLayout {
                                visible: root.artifacts.length > 0
                                Layout.fillWidth: true
                                spacing: 8
                                Label {
                                    text: "共享交接包 (" + root.artifacts.length + ")"
                                    font.pixelSize: Theme.caption
                                    font.weight: Font.DemiBold
                                    color: Theme.inkMuted
                                    font.features: ({ "tnum": 1 })
                                }
                                Repeater {
                                    model: root.artifacts.slice(-4)
                                    delegate: Rectangle {
                                        required property var modelData
                                        Layout.fillWidth: true
                                        implicitHeight: artCol.implicitHeight + 18
                                        radius: Theme.concentricRadius(Theme.radiusLg, 16)
                                        color: Theme.surfaceBase
                                        ColumnLayout {
                                            id: artCol
                                            anchors.fill: parent
                                            anchors.margins: 9
                                            spacing: 3
                                            Label {
                                                text: (modelData.nodeId || "") + "  " + (modelData.kind || "")
                                                font.pixelSize: Theme.caption
                                                font.weight: Font.DemiBold
                                                color: Theme.accent
                                                Layout.fillWidth: true
                                                elide: Text.ElideRight
                                            }
                                            Label {
                                                text: modelData.summary || ""
                                                font.pixelSize: Theme.caption
                                                color: Theme.inkMuted
                                                wrapMode: Text.WordWrap
                                                Layout.fillWidth: true
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Inspector Footer Actions
                    Flow {
                        Layout.fillWidth: true
                        spacing: 8

                        ActionButton {
                            objectName: "botCanvasOrigin"
                            enabled: root.canOpenSelectedSession
                            visible: enabled
                            text: "查看原会话与 Diff"
                            primary: true
                            compact: true
                            pill: true
                            implicitHeight: 36
                            font.pixelSize: Theme.caption
                            onClicked: {
                                const it = root.linkedMember
                                root.close()
                                if (it) root.openItemRequested(it)
                            }
                        }

                        ActionButton {
                            visible: !root.hasDispatchNodes && !!root.selectedNode && root.selectedNode.status === "failed"
                            text: "重跑节点"
                            primary: true
                            compact: true
                            pill: true
                            implicitHeight: 36
                            font.pixelSize: Theme.caption
                            enabled: root.connected
                            onClicked: root.controlRequested("retry_collab_node", root.group.groupId, root.selectedNode.nodeId)
                        }

                        ActionButton {
                            visible: !root.hasDispatchNodes && !!root.selectedNode && root.selectedNode.status === "failed"
                            text: "跳过节点"
                            compact: true
                            pill: true
                            implicitHeight: 36
                            font.pixelSize: Theme.caption
                            enabled: root.connected
                            onClicked: root.controlRequested("skip_collab_node", root.group.groupId, root.selectedNode.nodeId)
                        }

                        ActionButton {
                            objectName: "botCanvasStop"
                            visible: !!root.group && !root.hasDispatchNodes && (root.group.status === "running" || root.group.status === "needs_you")
                            text: "停止协作组"
                            danger: true
                            compact: true
                            pill: true
                            implicitHeight: 36
                            font.pixelSize: Theme.caption
                            enabled: root.connected
                            onClicked: root.controlRequested("stop_collab_group", root.group.groupId, "")
                        }
                    }
                }
            }
        }
    }
}
