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
    anchors.centerIn: parent
    width: Math.min((Overlay.overlay ? Overlay.overlay.width : 800) - 40, 700)
    height: Math.min((Overlay.overlay ? Overlay.overlay.height : 640) - 40, 560)
    padding: 18
    modal: true
    closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside

    property var group: null
    property var members: []
    signal originRequested(var item)
    readonly property bool hasDispatchNodes: nodes.some(n => String(n.nodeId).startsWith("dispatch:"))
    readonly property var originalItem: {
        const node = selectedNode
        if (!node || !node.itemId || node.status === "queued") return null
        const matches = members.filter(i => i.id === node.itemId)
        if (matches.length !== 1) return null
        const item = matches[0]
        if (item.origin === "watched" || item.agentKind !== node.agentKind) return null
        return String(item.sessionId || "").trim() || String(item.runtimeId || "").trim() ? item : null
    }
    property bool connected: true
    signal closeRequested()
    signal controlRequested(string action, string groupId, string nodeId)

    property string selectedNodeId: ""

    readonly property var nodes: group && group.nodes ? group.nodes : []
    readonly property var edges: group && group.edges ? group.edges : []
    readonly property var artifacts: group && group.sharedArtifacts ? group.sharedArtifacts : []
    readonly property var selectedNode: {
        for (let i = 0; i < nodes.length; ++i) {
            if (nodes[i].nodeId === selectedNodeId) return nodes[i]
        }
        return nodes.length > 0 ? nodes[0] : null
    }


    onClosed: root.closeRequested()

    onGroupChanged: {
        if (group !== null) {
            if (nodes.length > 0 && (!selectedNodeId || !nodes.some(n => n.nodeId === selectedNodeId))) {
                selectedNodeId = nodes[0].nodeId
            }
            if (!opened) open()
            graphCanvas.requestPaint()
        } else if (visible) {
            close()
        }
    }

    function modeLabel(mode) {
        if (mode === "dag") return "并行分治"
        if (mode === "review_loop") return "审查闭环"
        if (mode === "race") return "多方案并行"
        return "协作编排"
    }

    function statusColor(st) {
        if (st === "completed") return Theme.success
        if (st === "running") return Theme.accent
        if (st === "needs_you") return Theme.warning
        if (st === "failed" || st === "rejected") return Theme.danger
        return Theme.inkFaint
    }

    function computePositions(width, height) {
        const byLayer = {}
        const layers = []
        for (let i = 0; i < nodes.length; ++i) {
            const l = Number(nodes[i].layer || 0)
            if (!byLayer[l]) { byLayer[l] = []; layers.push(l) }
            byLayer[l].push(nodes[i])
        }
        layers.sort((a, b) => a - b)
        const pos = {}
        const padX = 76
        const usableW = Math.max(120, width - padX * 2)
        const stepX = layers.length > 1 ? usableW / (layers.length - 1) : 0
        const loopSpace = (group && group.mode === "review_loop") ? 36 : 8
        const usableH = Math.max(96, height - loopSpace)
        for (let li = 0; li < layers.length; ++li) {
            const list = byLayer[layers[li]]
            const x = layers.length === 1 ? width / 2 : padX + li * stepX
            const stepY = usableH / (list.length + 1)
            for (let ni = 0; ni < list.length; ++ni) {
                pos[list[ni].nodeId] = { x: x, y: stepY * (ni + 1) }
            }
        }
        return pos
    }

    background: Rectangle {
        radius: 18
        color: Theme.surfaceTop
        border.color: Theme.hairline
        border.width: 1
    }

    contentItem: ColumnLayout {
        spacing: 12

        RowLayout {
            Layout.fillWidth: true
            ColumnLayout {
                Layout.fillWidth: true
                spacing: 2
                Label {
                    text: "协作拓扑画布"
                    font.pixelSize: 18
                    font.weight: Font.DemiBold
                    color: Theme.ink
                }
                Label {
                    text: group ? (modeLabel(group.mode) + "  " + (group.title || "")) : ""
                    font.pixelSize: 12
                    color: Theme.inkMuted
                    elide: Text.ElideRight
                    Layout.fillWidth: true
                }
            }
            ActionButton {
                text: "关闭"
                implicitHeight: 40
                onClicked: root.close()
            }
        }

        Rectangle {
            Layout.fillWidth: true
            Layout.preferredHeight: 220
            radius: 14
            color: Theme.surfaceBase
            border.color: Theme.hairline
            border.width: 1

            Flickable {
                id: viewport
                anchors.fill: parent
                clip: true
                boundsBehavior: Flickable.StopAtBounds
                contentWidth: Math.max(width, (1 + Math.max(0, ...root.nodes.map(n => Number(n.layer || 0)))) * 154)
                contentHeight: Math.max(height, 32 + 65 * Math.max(1, ...root.nodes.map(n =>
                    1 + root.nodes.filter(other => other.layer === n.layer).length)))
                ScrollBar.horizontal: ScrollBar {}
                ScrollBar.vertical: ScrollBar {}
                Canvas {
                    id: graphCanvas
                    onVisibleChanged: if (visible) requestPaint()
                    width: viewport.contentWidth
                    height: viewport.contentHeight
                    onWidthChanged: requestPaint()
                    onHeightChanged: requestPaint()
                    onPaint: {
                        const ctx = getContext("2d")
                        ctx.clearRect(0, 0, width, height)
                        const pos = root.computePositions(width, height)

                        for (let i = 0; i < root.edges.length; ++i) {
                            const e = root.edges[i]
                            const a = pos[e.fromNodeId]
                            const b = pos[e.toNodeId]
                            if (!a || !b) continue
                            ctx.save()
                            ctx.beginPath()
                            if (e.kind === "review_feedback") {
                                ctx.strokeStyle = e.active ? String(Theme.warning) : String(Theme.hairline)
                                ctx.lineWidth = 2
                                ctx.setLineDash([5, 4])
                                ctx.moveTo(a.x, a.y + 22)
                                ctx.quadraticCurveTo((a.x + b.x) / 2, height - 10, b.x, b.y + 22)
                            } else {
                                ctx.strokeStyle = e.active ? String(Theme.accent) : String(Theme.hairline)
                                ctx.lineWidth = e.active ? 2 : 1.4
                                const midX = (a.x + b.x) / 2
                                ctx.moveTo(a.x + 56, a.y)
                                ctx.bezierCurveTo(midX, a.y, midX, b.y, b.x - 56, b.y)
                            }
                            ctx.stroke()
                            ctx.restore()
                        }
                    }
                }

                Repeater {
                    model: root.nodes
                    delegate: Rectangle {
                        readonly property var nodeObj: modelData
                        readonly property var pt: root.computePositions(graphCanvas.width, graphCanvas.height)[nodeObj.nodeId] || { x: 80, y: 80 }
                        readonly property bool isSel: nodeObj.nodeId === root.selectedNodeId
                        x: pt.x - width / 2
                        y: pt.y - height / 2
                        width: 118
                        height: 48
                        radius: 12
                        color: Theme.surfaceLift
                        opacity: nodeObj.status === "skipped" ? 0.5 : 1.0
                        border.width: isSel ? 2 : 1.2
                        border.color: isSel ? Theme.accent : root.statusColor(nodeObj.status)

                        ColumnLayout {
                            anchors.fill: parent
                            anchors.margins: 6
                            spacing: 2
                            RowLayout {
                                spacing: 5
                                Rectangle {
                                    width: 7; height: 7; radius: 4
                                    color: root.statusColor(nodeObj.status)
                                }
                                Label {
                                    text: nodeObj.title || nodeObj.nodeId
                                    font.pixelSize: 12
                                    font.weight: Font.DemiBold
                                    color: Theme.ink
                                    elide: Text.ElideRight
                                    Layout.fillWidth: true
                                }
                            }
                            Label {
                                text: AgentCatalog.botDisplayName(nodeObj.agentKind || "codex") + "  " + Workbench.statusLabel(nodeObj.status)
                                font.pixelSize: 12
                                color: Theme.inkMuted
                                elide: Text.ElideRight
                                Layout.fillWidth: true
                            }
                        }

                        MouseArea {
                            anchors.fill: parent
                            cursorShape: Qt.PointingHandCursor
                            onClicked: {
                                root.selectedNodeId = nodeObj.nodeId
                                graphCanvas.requestPaint()
                            }
                        }
                    }
                }
            }
        }

        Rectangle {
            visible: root.selectedNode !== null
            clip: true
            Button {
                objectName: "botCanvasOrigin"
                anchors.fill: parent
                enabled: root.connected && root.originalItem !== null
                Accessible.ignored: !enabled
                Accessible.name: enabled ? "查看原会话与 Diff：" + root.originalItem.title : ""
                onClicked: {
                    const item = root.originalItem
                    if (!item) return
                    root.close()
                    root.originRequested(item)
                }
                background: Rectangle { radius: 14; color: parent.down ? Theme.surfaceBase : "transparent" }
            }
            Layout.fillWidth: true
            Layout.fillHeight: true
            radius: 14
            color: Theme.surfaceLift
            border.color: Theme.hairline
            border.width: 1

            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 12
                spacing: 8

                RowLayout {
                    Layout.fillWidth: true
                    Label {
                        text: root.selectedNode ? ((root.selectedNode.title || "") + "  " + AgentCatalog.botDisplayName(root.selectedNode.agentKind || "codex")) : ""
                        font.pixelSize: 14
                        font.weight: Font.DemiBold
                        color: Theme.ink
                        Layout.fillWidth: true
                    }
                    Label {
                        text: root.selectedNode ? Workbench.statusLabel(root.selectedNode.status) : ""
                        font.pixelSize: 12
                        font.weight: Font.DemiBold
                        color: root.selectedNode ? root.statusColor(root.selectedNode.status) : Theme.inkMuted
                    }
                }

                Label {
                    text: root.selectedNode ? ((root.selectedNode.role === "reviewer" ? "审查" : root.selectedNode.role === "implementer" ? "实现" : root.selectedNode.role || "")
                        + (root.selectedNode.verdict === "request_changes" ? "  ·  需要修改" : root.selectedNode.verdict === "approve" ? "  ·  审查通过" : "")
                        + "  ·  " + (root.selectedNode.status === "queued" ? "排队中" : "分支 " + (root.selectedNode.branch || "主目录")) + (root.selectedNode.diffAdditions !== undefined ? ("  +" + root.selectedNode.diffAdditions + " / -" + root.selectedNode.diffDeletions) : "")) : ""
                    font.pixelSize: 12
                    color: Theme.inkMuted
                    Layout.fillWidth: true
                    elide: Text.ElideRight
                }

                ActionButton {
                    id: activityToggle
                    readonly property var lines: root.selectedNode && root.selectedNode.activityLog || []
                    property bool expanded: false
                    visible: lines.length > 0
                    text: (expanded ? "▾ " : "▸ ") + "任务活动"
                    onClicked: expanded = !expanded
                }
                Label {
                    visible: activityToggle.visible && activityToggle.expanded
                    text: Array.prototype.join.call(activityToggle.lines, "\n")
                    textFormat: Text.PlainText
                    color: Theme.inkMuted
                    font.pixelSize: Theme.caption
                    wrapMode: Text.WordWrap
                    Layout.fillWidth: true
                }
                Label {
                    text: root.selectedNode ? ((root.selectedNode.status === "running" && root.selectedNode.activitySummary)
                        || root.selectedNode.summary || root.selectedNode.activitySummary
                        || (root.selectedNode.status === "queued" ? "等待调度中" : "")) : ""
                    visible: text.length > 0
                    textFormat: Text.PlainText
                    font.pixelSize: 12
                    color: Theme.inkMuted
                    wrapMode: Text.WordWrap
                    Layout.fillWidth: true
                }

                Item { Layout.fillHeight: true }

                RowLayout {
                    spacing: 8
                    ActionButton {
                        objectName: "botCanvasStop"
                        visible: root.group && !root.hasDispatchNodes && (root.group.status === "running" || root.group.status === "needs_you")
                        text: "停止协作组"
                        implicitHeight: 40
                        enabled: root.connected
                        onClicked: root.controlRequested("stop_collab_group", root.group.groupId, "")
                    }
                }
            }
        }
    }
}
