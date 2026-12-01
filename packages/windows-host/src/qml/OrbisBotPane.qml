import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Orbis.Host

ColumnLayout {
    id: root
    objectName: "orbisBotPane"
    required property var controller
    readonly property var snapshot: controller && controller.hostBot ? controller.hostBot : ({})
    readonly property var availableAgents: (snapshot.availableAgents && snapshot.availableAgents.length > 0) ? snapshot.availableAgents : ["claude", "codex", "pi", "dsh", "opencode", "hermes"]
    readonly property var dispatchItems: snapshot.items || []
    readonly property var activityKinds: controller ? (controller.activityKinds || []) : []
    readonly property bool busyWrite: !controller || !controller.bridgeReady || activityKinds.indexOf("bot") >= 0
    readonly property bool reading: activityKinds.indexOf("botRead") >= 0

    property bool draftEnabled: true
    property bool draftAllowApprovalDelegation: false
    property string draftName: "Orbis Bot"
    property string draftAgent: ""
    property string draftSpawnMode: "auto"
    property string draftWorktreeRoot: ""
    property string draftSoul: ""
    property string draftMemory: ""
    property int loadedRevision: -1

    spacing: 20

    function syncFromSnapshot() {
        const rev = snapshot.revision !== undefined ? Number(snapshot.revision) : -1
        if (rev < 0 || rev === loadedRevision) return
        draftEnabled = snapshot.enabled !== false
        draftAllowApprovalDelegation = snapshot.allowApprovalDelegation === true
        draftName = snapshot.name || "Orbis Bot"
        draftAgent = snapshot.agentKind || (availableAgents.length > 0 ? availableAgents[0] : "codex")
        draftSpawnMode = snapshot.spawnMode || "auto"
        draftWorktreeRoot = snapshot.worktreeRoot || ""
        draftSoul = snapshot.soul || ""
        draftMemory = snapshot.memory || ""
        loadedRevision = rev
    }

    function statusText() {
        if (!draftEnabled) return "未启用"
        const nYou = Number(snapshot.needsYouCount || 0)
        const nRun = Number(snapshot.runningCount || 0)
        if (nYou > 0) return nYou + " 个等待审批"
        if (nRun > 0) return nRun + " 个运行中"
        if (snapshot.status === "running") return "运行中"
        return "空闲"
    }

    function statusColor() {
        if (!draftEnabled) return Theme.inkFaint
        if (Number(snapshot.needsYouCount || 0) > 0 || snapshot.status === "needs_you") return Theme.warning
        if (Number(snapshot.runningCount || 0) > 0 || snapshot.status === "running") return Theme.success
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

    Card {
        objectName: "botHeaderCard"
        Layout.fillWidth: true
        padding: 20
        contentWidth: availableWidth
        contentHeight: headerCol.implicitHeight
        ColumnLayout {
            id: headerCol
            width: parent.width
            spacing: 14
            RowLayout {
                Layout.fillWidth: true
                spacing: 12
                StatusLabel {
                    objectName: "botTitleLabel"
                    text: root.draftName
                    font.pixelSize: Theme.title
                    font.weight: Font.DemiBold
                    color: Theme.ink
                    dotColor: root.statusColor()
                    idle: root.snapshot.status === "idle" || root.snapshot.status === "offline" || !root.draftEnabled
                    syncing: root.snapshot.status === "running"
                }
                Label {
                    objectName: "botStatusLabel"
                    text: root.statusText()
                    color: root.statusColor()
                    font.pixelSize: Theme.label
                    font.features: ({ "tnum": 1 })
                }
                Item { Layout.fillWidth: true }
                ActionButton {
                    objectName: "refreshBotBtn"
                    text: "刷新"
                    symbol: "refresh"
                    enabled: root.controller && root.controller.bridgeReady && !root.reading
                    loading: root.reading
                    onClicked: root.controller.loadBot()
                }
                ActionButton {
                    objectName: "resetBotBtn"
                    text: "开启新对话"
                    enabled: !root.busyWrite
                    onClicked: confirmResetPopup.open()
                }
            }
            Label {
                visible: Boolean(root.snapshot.homeDir)
                text: "隔离目录：" + (root.snapshot.homeDir || "")
                color: Theme.inkMuted
                font.pixelSize: Theme.caption
                elide: Text.ElideMiddle
                Layout.fillWidth: true
            }
        }
    }

    Card {
        objectName: "botConfigCard"
        Layout.fillWidth: true
        padding: 20
        contentWidth: availableWidth
        contentHeight: configCol.implicitHeight
        ColumnLayout {
            id: configCol
            width: parent.width
            spacing: 16

            RowLayout {
                Layout.fillWidth: true
                spacing: 12
                Label {
                    text: "在手机首页置顶常驻总管"
                    color: Theme.ink
                    font.pixelSize: Theme.body
                    Layout.fillWidth: true
                }
                ActionButton {
                    objectName: "toggleBotEnabledBtn"
                    text: root.draftEnabled ? "已启用" : "未启用"
                    primary: root.draftEnabled
                    enabled: !root.busyWrite
                    onClicked: root.draftEnabled = !root.draftEnabled
                }
            }

            ColumnLayout {
                Layout.fillWidth: true
                spacing: 8
                Label {
                    text: "承载 Agent"
                    color: Theme.inkMuted
                    font.pixelSize: Theme.label
                }
                Flow {
                    Layout.fillWidth: true
                    spacing: 8
                    Repeater {
                        model: root.availableAgents
                        delegate: ActionButton {
                            required property string modelData
                            objectName: "botAgent_" + modelData
                            text: modelData
                            primary: root.draftAgent === modelData
                            enabled: !root.busyWrite
                            onClicked: root.draftAgent = modelData
                        }
                    }
                }
            }

            ColumnLayout {
                Layout.fillWidth: true
                spacing: 8
                Label {
                    text: "子任务默认启动方式"
                    color: Theme.inkMuted
                    font.pixelSize: Theme.label
                }
                Flow {
                    Layout.fillWidth: true
                    spacing: 8
                    Repeater {
                        model: [
                            { id: "auto", label: "自动" },
                            { id: "headless", label: "后台无头" },
                            { id: "tui", label: "终端窗口" }
                        ]
                        delegate: ActionButton {
                            required property var modelData
                            objectName: "botSpawn_" + modelData.id
                            text: modelData.label
                            primary: root.draftSpawnMode === modelData.id
                            enabled: !root.busyWrite
                            onClicked: root.draftSpawnMode = modelData.id
                        }
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 12
                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 2
                    Label {
                        text: "允许总管代批权限"
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        Layout.fillWidth: true
                    }
                    Label {
                        text: "开启后，总管可替子会话单次批准权限请求；你仍可在手机端亲自拍板。"
                        color: Theme.inkMuted
                        font.pixelSize: Theme.caption
                        wrapMode: Text.WordWrap
                        Layout.fillWidth: true
                    }
                }
                ActionButton {
                    objectName: "toggleBotApprovalDelegationBtn"
                    text: root.draftAllowApprovalDelegation ? "已开启" : "未开启"
                    primary: root.draftAllowApprovalDelegation
                    enabled: !root.busyWrite
                    onClicked: root.draftAllowApprovalDelegation = !root.draftAllowApprovalDelegation
                }
            }

            ColumnLayout {
                Layout.fillWidth: true
                spacing: 8
                Label {
                    text: "行事准则（SOUL.md）"
                    color: Theme.inkMuted
                    font.pixelSize: Theme.label
                }
                ScrollView {
                    Layout.fillWidth: true
                    Layout.preferredHeight: 140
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
                        leftPadding: 16; rightPadding: 16; topPadding: 12; bottomPadding: 12
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        background: null
                    }
                }
            }

            ColumnLayout {
                Layout.fillWidth: true
                spacing: 8
                Label {
                    text: "长期记忆（MEMORY.md）"
                    color: Theme.inkMuted
                    font.pixelSize: Theme.label
                }
                ScrollView {
                    Layout.fillWidth: true
                    Layout.preferredHeight: 140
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
                        leftPadding: 16; rightPadding: 16; topPadding: 12; bottomPadding: 12
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        background: null
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                Item { Layout.fillWidth: true }
                ActionButton {
                    objectName: "saveBotBtn"
                    text: "保存总管设置"
                    primary: true
                    enabled: !root.busyWrite && root.loadedRevision >= 0
                    loading: root.activityKinds.indexOf("bot") >= 0
                    onClicked: {
                        root.controller.saveBot({
                            expectedRevision: root.loadedRevision,
                            enabled: root.draftEnabled,
                            allowApprovalDelegation: root.draftAllowApprovalDelegation,
                            name: root.draftName,
                            agentKind: root.draftAgent,
                            spawnMode: root.draftSpawnMode,
                            soul: root.draftSoul,
                            memory: root.draftMemory
                        })
                    }
                }
            }
        }
    }

    Card {
        objectName: "botDispatchCard"
        visible: root.dispatchItems.length > 0
        Layout.fillWidth: true
        padding: 20
        contentWidth: availableWidth
        contentHeight: dispatchCol.implicitHeight
        ColumnLayout {
            id: dispatchCol
            width: parent.width
            spacing: 10
            Label {
                text: "最近派发的子任务"
                color: Theme.ink
                font.pixelSize: Theme.body
                font.weight: Font.DemiBold
            }
            Repeater {
                model: root.dispatchItems
                delegate: Rectangle {
                    required property var modelData
                    objectName: "botItem_" + (modelData.id || "")
                    Layout.fillWidth: true
                    implicitHeight: Math.max(48, itemRow.implicitHeight + 16)
                    radius: Theme.radiusMd
                    color: Theme.surfaceLift
                    RowLayout {
                        id: itemRow
                        anchors.fill: parent
                        anchors.leftMargin: 14
                        anchors.rightMargin: 12
                        spacing: 12
                        StatusDot {
                            color: modelData.status === "needs_you" ? Theme.warning
                                : modelData.status === "running" || modelData.status === "completed" ? Theme.success
                                : modelData.status === "failed" ? Theme.danger : Theme.inkFaint
                            idle: modelData.status === "completed"
                            syncing: modelData.status === "running"
                        }
                        ColumnLayout {
                            Layout.fillWidth: true
                            spacing: 2
                            Label {
                                text: modelData.title || ""
                                color: Theme.ink
                                font.pixelSize: Theme.body
                                elide: Text.ElideRight
                                Layout.fillWidth: true
                            }
                            Label {
                                text: (modelData.agentKind || "") + "  " + (modelData.branch || modelData.cwd || "")
                                color: Theme.inkMuted
                                font.pixelSize: Theme.caption
                                elide: Text.ElideMiddle
                                Layout.fillWidth: true
                            }
                        }
                        Label {
                            text: modelData.status === "needs_you" ? "等待审批"
                                : modelData.status === "running" ? "运行中"
                                : modelData.status === "failed" ? "失败" : "已完成"
                            color: modelData.status === "needs_you" ? Theme.warning : Theme.inkMuted
                            font.pixelSize: Theme.caption
                        }
                        ActionButton {
                            objectName: "dismissBotItem_" + (modelData.id || "")
                            text: "移除"
                            enabled: !root.busyWrite
                            onClicked: root.controller.dismissBotItem(modelData.id)
                        }
                    }
                }
            }
        }
    }

    Popup {
        id: confirmResetPopup
        objectName: "confirmResetBotPopup"
        parent: Overlay.overlay
        anchors.centerIn: parent
        width: 380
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
                text: "开启新的 " + (root.draftName || "Orbis Bot") + " 对话"
                font.pixelSize: Theme.title
                font.weight: Font.DemiBold
                color: Theme.ink
                wrapMode: Text.Wrap
                Layout.fillWidth: true
            }
            Label {
                text: "要开启新的总管对话吗？当前对话仍保留在会话目录中。"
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
                    text: "开启新对话"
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
