import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import QtQuick.Dialogs
import Orbis.Host

ColumnLayout {
    id: root
    objectName: "sharedWorkspacePane"
    property var controller: typeof host !== "undefined" ? host : null

    readonly property var workspaces: controller ? (controller.sharedWorkspaces || []) : []
    readonly property bool loading: controller ? controller.sharedWorkspacesLoading === true : false
    readonly property bool ready: controller ? controller.bridgeReady === true : false
    readonly property string errorText: controller ? (controller.sharedWorkspaceError || "") : ""

    property bool infoExpanded: false
    property var pendingRemove: null

    readonly property int enabledCount: {
        let count = 0
        for (let i = 0; i < workspaces.length; ++i) {
            if (workspaces[i].enabled !== false) count++
        }
        return count
    }
    readonly property int unavailableCount: {
        let count = 0
        for (let i = 0; i < workspaces.length; ++i) {
            if (workspaces[i].available === false) count++
        }
        return count
    }

    Layout.fillWidth: true
    spacing: 16

    function shortPath(path) {
        if (!path) return ""
        const macMatch = path.match(/^\/Users\/[^/]+(\/.*)?$/)
        if (macMatch) return "~" + (macMatch[1] || "")
        const winMatch = path.match(/^[A-Za-z]:\\Users\\[^\\]+(\\.*)?$/)
        if (winMatch) return "~" + (winMatch[1] || "")
        return path
    }

    function summaryText() {
        if (workspaces.length === 0) return "暂无工作区"
        if (enabledCount > 0) return "共享中 · " + enabledCount + " / " + workspaces.length
        return "已暂停 · " + workspaces.length + " 个"
    }

    function summaryTone() {
        if (workspaces.length === 0 || enabledCount === 0) return Theme.inkMuted
        return Theme.success
    }

    FolderDialog {
        id: sharedFolderDialog
        title: "选择要共享的文件夹"
        onAccepted: {
            if (root.controller) {
                root.controller.addSharedWorkspace(selectedFolder.toString())
            }
        }
    }

    // ─── 1. Compact Status & Action Bar ──────────────────────────────────────
    Card {
        objectName: "sharedWorkspaceHeaderCard"
        Layout.fillWidth: true
        padding: 16
        contentWidth: availableWidth
        contentHeight: headerCol.implicitHeight

        ColumnLayout {
            id: headerCol
            width: parent.width
            spacing: 12

            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                // Summary status pill
                Rectangle {
                    objectName: "sharedWorkspaceSummaryPill"
                    implicitHeight: 34
                    implicitWidth: summaryPillRow.implicitWidth + 22
                    radius: 17
                    color: Qt.alpha(root.summaryTone(), Theme.dark ? 0.16 : 0.10)
                    border.width: 1
                    border.color: Qt.alpha(root.summaryTone(), 0.28)

                    RowLayout {
                        id: summaryPillRow
                        anchors.centerIn: parent
                        spacing: 8
                        StatusDot {
                            color: root.summaryTone()
                            idle: root.enabledCount === 0
                        }
                        Label {
                            text: root.summaryText()
                            color: root.summaryTone()
                            font.pixelSize: Theme.label
                            font.weight: Font.DemiBold
                            font.features: ({ "tnum": 1 })
                        }
                    }
                }

                // Unavailable warning pill
                Rectangle {
                    visible: root.unavailableCount > 0
                    implicitHeight: 34
                    implicitWidth: warnPillRow.implicitWidth + 20
                    radius: 17
                    color: Qt.alpha(Theme.danger, Theme.dark ? 0.18 : 0.10)
                    border.width: 1
                    border.color: Qt.alpha(Theme.danger, 0.30)

                    RowLayout {
                        id: warnPillRow
                        anchors.centerIn: parent
                        spacing: 6
                        SymbolIcon {
                            name: "warning"
                            color: Theme.danger
                            Layout.preferredWidth: 15
                            Layout.preferredHeight: 15
                        }
                        Label {
                            text: root.unavailableCount + " 个目录不可用"
                            color: Theme.danger
                            font.pixelSize: Theme.label
                            font.weight: Font.Medium
                        }
                    }
                }

                // Low-intrusion info toggle
                ToolButton {
                    id: infoToggleBtn
                    objectName: "sharedWorkspaceInfoBtn"
                    implicitWidth: 36
                    implicitHeight: 36
                    hoverEnabled: true
                    checkable: true
                    checked: root.infoExpanded
                    Accessible.name: "共享工作区说明"
                    ToolTip.visible: hovered && !root.infoExpanded
                    ToolTip.delay: 300
                    ToolTip.text: "查看说明"
                    onClicked: root.infoExpanded = !root.infoExpanded
                    contentItem: Item {
                        SymbolIcon {
                            anchors.centerIn: parent
                            width: Theme.iconSm
                            height: Theme.iconSm
                            name: "info"
                            color: root.infoExpanded ? Theme.accent : (infoToggleBtn.hovered ? Theme.ink : Theme.inkMuted)
                        }
                    }
                    background: Rectangle {
                        radius: 18
                        color: root.infoExpanded ? Theme.accentSoft : (infoToggleBtn.hovered ? Theme.surfaceLift : "transparent")
                    }
                }

                Item { Layout.fillWidth: true }

                ActionButton {
                    objectName: "refreshSharedWorkspaceBtn"
                    text: "刷新"
                    symbol: "refresh"
                    implicitHeight: 40
                    enabled: root.ready && !root.loading
                    loading: root.loading
                    onClicked: if (root.controller) root.controller.refreshSharedWorkspaces()
                }

                ActionButton {
                    objectName: "addSharedWorkspaceBtn"
                    text: "添加文件夹"
                    symbol: "add"
                    primary: true
                    implicitHeight: 40
                    enabled: root.ready && !root.loading
                    onClicked: sharedFolderDialog.open()
                }
            }

            // On-demand brief hint (collapsed by default)
            Label {
                objectName: "sharedWorkspaceInfoText"
                visible: root.infoExpanded
                text: "开启共享后，手机端可浏览、预览并引用目录内的文件；权限调整即时同步。"
                font.pixelSize: Theme.label
                color: Theme.inkMuted
                wrapMode: Text.WordWrap
                Layout.fillWidth: true
            }

            // Error banner
            Rectangle {
                objectName: "sharedWorkspaceErrorBanner"
                visible: root.errorText.length > 0
                Layout.fillWidth: true
                implicitHeight: errRow.implicitHeight + 16
                radius: Theme.radiusSm
                color: Qt.alpha(Theme.danger, Theme.dark ? 0.16 : 0.08)
                border.width: 1
                border.color: Qt.alpha(Theme.danger, 0.30)

                RowLayout {
                    id: errRow
                    anchors.fill: parent
                    anchors.leftMargin: 12
                    anchors.rightMargin: 8
                    anchors.topMargin: 8
                    anchors.bottomMargin: 8
                    spacing: 8

                    SymbolIcon {
                        name: "error"
                        color: Theme.danger
                        Layout.preferredWidth: 18
                        Layout.preferredHeight: 18
                    }
                    Label {
                        text: root.errorText
                        color: Theme.danger
                        font.pixelSize: Theme.label
                        wrapMode: Text.WordWrap
                        Layout.fillWidth: true
                    }
                    ToolButton {
                        implicitWidth: 30
                        implicitHeight: 30
                        hoverEnabled: true
                        Accessible.name: "关闭错误提示"
                        onClicked: if (root.controller) root.controller.clearSharedWorkspaceError()
                        contentItem: Item {
                            SymbolIcon {
                                anchors.centerIn: parent
                                width: 16
                                height: 16
                                name: "close"
                                color: Theme.danger
                            }
                        }
                        background: Rectangle {
                            radius: 15
                            color: parent.hovered ? Qt.alpha(Theme.danger, 0.14) : "transparent"
                        }
                    }
                }
            }
        }
    }

    // ─── 2. Clean Empty State ────────────────────────────────────────────────
    Card {
        objectName: "sharedWorkspaceEmptyCard"
        Layout.fillWidth: true
        visible: root.workspaces.length === 0
        padding: 28
        contentWidth: availableWidth
        contentHeight: emptyCol.implicitHeight

        ColumnLayout {
            id: emptyCol
            width: parent.width
            spacing: 12

            Item {
                Layout.alignment: Qt.AlignHCenter
                Layout.preferredWidth: 56
                Layout.preferredHeight: 56
                Surface {
                    anchors.fill: parent
                    anchors.margins: -8
                    margin: 8
                    cornerRadius: 28
                    inset: true
                    shadowScale: 0.45
                }
                SymbolIcon {
                    anchors.centerIn: parent
                    width: 26
                    height: 26
                    name: "folder"
                    color: Theme.accent
                }
            }

            Label {
                Layout.alignment: Qt.AlignHCenter
                text: "尚未添加共享文件夹"
                font.pixelSize: Theme.title
                font.weight: Font.DemiBold
                color: Theme.ink
            }

            Label {
                Layout.alignment: Qt.AlignHCenter
                text: "添加本地目录后，手机端即可随时浏览文件并引用提问"
                font.pixelSize: Theme.body
                color: Theme.inkMuted
                horizontalAlignment: Text.AlignHCenter
                wrapMode: Text.WordWrap
                Layout.fillWidth: true
            }

            ActionButton {
                objectName: "emptyAddSharedWorkspaceBtn"
                Layout.alignment: Qt.AlignHCenter
                Layout.topMargin: 6
                text: "添加文件夹"
                symbol: "add"
                primary: true
                enabled: root.ready && !root.loading
                onClicked: sharedFolderDialog.open()
            }
        }
    }

    // ─── 3. Workspace Cards ──────────────────────────────────────────────────
    Repeater {
        model: root.workspaces
        delegate: Card {
            id: wsCard
            required property var modelData
            required property int index
            readonly property bool isEnabled: modelData.enabled !== false
            readonly property bool isWritable: modelData.readOnly === false
            readonly property bool isAvailable: modelData.available !== false
            readonly property color stateTone: !isAvailable ? Theme.danger : (isEnabled ? Theme.success : Theme.inkFaint)
            readonly property string stateLabel: !isAvailable ? "目录不可用" : (isEnabled ? "共享中" : "已暂停")

            objectName: "workspaceCard_" + (modelData.id || index)
            Layout.fillWidth: true
            padding: 20
            contentWidth: availableWidth
            contentHeight: cardCol.implicitHeight

            ColumnLayout {
                id: cardCol
                width: parent.width
                spacing: 14

                // Top Row: Folder icon + Name/Status/Path + Master Toggle
                RowLayout {
                    Layout.fillWidth: true
                    spacing: 14

                    // Folder emblem disc
                    Item {
                        Layout.preferredWidth: 46
                        Layout.preferredHeight: 46
                        Surface {
                            anchors.fill: parent
                            anchors.margins: -6
                            margin: 6
                            cornerRadius: Theme.radiusMd
                            inset: true
                            shadowScale: 0.42
                        }
                        SymbolIcon {
                            anchors.centerIn: parent
                            width: 22
                            height: 22
                            name: wsCard.isEnabled && wsCard.isAvailable ? "folder.fill" : "folder"
                            color: !wsCard.isAvailable ? Theme.danger : (wsCard.isEnabled ? Theme.accent : Theme.inkFaint)
                        }
                    }

                    // Name, Status Pill, Path
                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 5

                        RowLayout {
                            id: titleRow
                            Layout.fillWidth: true
                            spacing: 10

                            Label {
                                objectName: "workspaceName_" + (wsCard.modelData.id || wsCard.index)
                                text: wsCard.modelData.name || ""
                                font.pixelSize: 17
                                font.weight: Font.DemiBold
                                color: wsCard.isEnabled ? Theme.ink : Theme.inkMuted
                                elide: Text.ElideRight
                                Layout.maximumWidth: Math.max(120, titleRow.width - statusPill.implicitWidth - 16)
                            }

                            Rectangle {
                                id: statusPill
                                objectName: "workspaceStatus_" + (wsCard.modelData.id || wsCard.index)
                                implicitHeight: 26
                                implicitWidth: pillRow.implicitWidth + 16
                                radius: 13
                                color: Qt.alpha(wsCard.stateTone, Theme.dark ? 0.18 : 0.10)
                                border.width: 1
                                border.color: Qt.alpha(wsCard.stateTone, 0.25)

                                RowLayout {
                                    id: pillRow
                                    anchors.centerIn: parent
                                    spacing: 6
                                    StatusDot {
                                        color: wsCard.stateTone
                                        idle: !wsCard.isEnabled || !wsCard.isAvailable
                                    }
                                    Label {
                                        text: wsCard.stateLabel
                                        color: wsCard.stateTone
                                        font.pixelSize: Theme.label
                                        font.weight: Font.Medium
                                    }
                                }
                            }

                            Item { Layout.fillWidth: true }
                        }

                        Label {
                            id: pathLabel
                            text: root.shortPath(wsCard.modelData.path || "")
                            font.family: "monospace"
                            font.pixelSize: Theme.label
                            color: !wsCard.isAvailable ? Theme.danger : Theme.inkMuted
                            elide: Text.ElideMiddle
                            Layout.fillWidth: true
                            HoverHandler { id: pathHover }
                            ToolTip.visible: pathHover.hovered && (wsCard.modelData.path || "").length > 0
                            ToolTip.delay: 300
                            ToolTip.text: wsCard.modelData.path || ""
                        }
                    }

                    // Master share toggle
                    AgentLatch {
                        objectName: "workspaceToggle_" + (wsCard.modelData.id || wsCard.index)
                        powered: wsCard.isEnabled
                        enabled: root.ready && !root.loading
                        Accessible.name: (wsCard.modelData.name || "工作区") + (wsCard.isEnabled ? "，正在共享" : "，已暂停共享")
                        ToolTip.text: wsCard.isEnabled ? "暂停共享" : "开启共享"
                        onClicked: {
                            if (root.controller) {
                                root.controller.updateSharedWorkspace(wsCard.modelData.id, { "enabled": !wsCard.isEnabled })
                            }
                        }
                    }
                }

                Rectangle {
                    Layout.fillWidth: true
                    height: 1
                    color: Qt.alpha(Theme.hairline, 0.7)
                }

                // Bottom Row: Permission Segmented Control + Quick Actions
                RowLayout {
                    Layout.fillWidth: true
                    spacing: 12

                    Label {
                        text: "访问权限"
                        font.pixelSize: Theme.label
                        font.weight: Font.Medium
                        color: wsCard.isEnabled ? Theme.inkMuted : Theme.inkFaint
                    }

                    // Segmented permission control: 仅浏览 | 可读写
                    Item {
                        Layout.preferredHeight: 38
                        Layout.preferredWidth: permRow.implicitWidth + 14
                        opacity: wsCard.isEnabled ? 1.0 : 0.5

                        Surface {
                            anchors.fill: parent
                            cornerRadius: 19
                            inset: true
                            margin: 4
                            shadowScale: 0.4
                        }

                        RowLayout {
                            id: permRow
                            anchors.centerIn: parent
                            spacing: 4

                            Repeater {
                                model: [
                                    { id: "readonly", label: "仅浏览", writable: false, tip: "手机端仅可浏览、预览与引用提问" },
                                    { id: "readwrite", label: "可读写", writable: true, tip: "允许手机端上传文件到此目录或重命名文件" }
                                ]
                                delegate: AbstractButton {
                                    required property var modelData
                                    readonly property bool selected: wsCard.isWritable === modelData.writable
                                    objectName: "workspacePerm_" + modelData.id + "_" + (wsCard.modelData.id || wsCard.index)
                                    implicitHeight: 30
                                    implicitWidth: permLbl.implicitWidth + 24
                                    padding: 0
                                    enabled: root.ready && !root.loading && wsCard.isEnabled
                                    hoverEnabled: true
                                    Accessible.role: Accessible.RadioButton
                                    Accessible.name: modelData.label
                                    Accessible.checked: selected
                                    ToolTip.visible: hovered
                                    ToolTip.delay: 400
                                    ToolTip.text: modelData.tip
                                    onClicked: {
                                        if (!selected && root.controller) {
                                            root.controller.updateSharedWorkspace(wsCard.modelData.id, { "readOnly": !modelData.writable })
                                        }
                                    }

                                    background: Rectangle {
                                        radius: 15
                                        color: selected ? Theme.accent : (parent.hovered && parent.enabled ? Theme.surfaceTop : "transparent")
                                        Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                                    }

                                    contentItem: Label {
                                        id: permLbl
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

                    Item { Layout.fillWidth: true }

                    ActionButton {
                        objectName: "workspaceOpen_" + (wsCard.modelData.id || wsCard.index)
                        text: "打开"
                        symbol: "folder"
                        implicitHeight: 38
                        enabled: wsCard.isAvailable && (wsCard.modelData.path || "").length > 0
                        onClicked: {
                            if (root.controller) {
                                root.controller.openSharedWorkspacePath(wsCard.modelData.path)
                            }
                        }
                    }

                    ActionButton {
                        objectName: "workspaceRemove_" + (wsCard.modelData.id || wsCard.index)
                        text: "移除"
                        symbol: "delete"
                        danger: true
                        implicitHeight: 38
                        enabled: root.ready && !root.loading
                        onClicked: {
                            root.pendingRemove = wsCard.modelData
                            confirmRemovePopup.open()
                        }
                    }
                }
            }
        }
    }

    // ─── 4. Remove Confirmation Popup ────────────────────────────────────────
    Popup {
        id: confirmRemovePopup
        objectName: "confirmRemoveWorkspacePopup"
        parent: Overlay.overlay
        anchors.centerIn: parent
        width: 400
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        background: Surface {
            anchors.fill: parent
            anchors.margins: -14
            margin: 14
            cornerRadius: Theme.radiusLg
            floatsOverModal: true
        }
        contentItem: ColumnLayout {
            spacing: 16
            Label {
                text: "移除共享工作区"
                font.pixelSize: Theme.title
                font.weight: Font.DemiBold
                color: Theme.ink
                wrapMode: Text.Wrap
                Layout.fillWidth: true
            }
            Label {
                text: "要将「" + (root.pendingRemove ? (root.pendingRemove.name || "") : "") + "」从共享列表中移除吗？本地文件夹和文件不会被删除。"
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
                    objectName: "cancelRemoveWorkspaceBtn"
                    text: "取消"
                    onClicked: confirmRemovePopup.close()
                }
                ActionButton {
                    objectName: "confirmRemoveWorkspaceBtn"
                    text: "确认移除"
                    danger: true
                    onClicked: {
                        const target = root.pendingRemove
                        confirmRemovePopup.close()
                        root.pendingRemove = null
                        if (target && target.id && root.controller) {
                            root.controller.removeSharedWorkspace(target.id)
                        }
                    }
                }
            }
        }
    }
}
