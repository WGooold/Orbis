import QtQuick
import Orbis.Host
import "BotAvatarCatalog.js" as BotAvatarCatalog

Item {
    id: root
    property string avatarId: "mochi"
    property bool useEntryIcon: false
    property string status: "idle" // "idle" | "running" | "needs_you" | "offline" | "failed"
    property bool showStatusDot: false
    property color ringColor: Theme.surfaceTop
    property bool interactive: false
    property bool selected: false
    signal clicked()

    readonly property var validIds: BotAvatarCatalog.validIds
    readonly property string resolvedId: BotAvatarCatalog.resolveId(avatarId)
    readonly property color dotColor: {
        if (status === "needs_you") return Theme.warning
        if (status === "running") return Theme.success
        if (status === "failed") return Theme.danger
        if (status === "offline") return Theme.inkFaint
        return "transparent"
    }

    implicitWidth: 44
    implicitHeight: 44

    Image {
        id: img
        anchors.fill: parent
        source: root.useEntryIcon ? BotAvatarCatalog.entryIconUrl : BotAvatarCatalog.resourceUrl(root.resolvedId)
        fillMode: Image.PreserveAspectFit
        smooth: true
        mipmap: true
        opacity: root.status === "offline" ? 0.52 : 1.0
        scale: root.interactive && hoverArea.containsMouse ? 1.05 : 1.0
        Behavior on scale {
            enabled: Theme.motionEnabled
            NumberAnimation { duration: 140; easing.type: Easing.OutCubic }
        }
        Behavior on opacity {
            enabled: Theme.motionEnabled
            NumberAnimation { duration: 160 }
        }
    }

    Rectangle {
        visible: root.selected
        anchors.fill: parent
        anchors.margins: -3
        radius: Math.round(width * 0.25)
        color: "transparent"
        border.width: 2.5
        border.color: Theme.accent
    }

    Rectangle {
        visible: root.showStatusDot && root.status !== "idle"
        width: Math.max(10, Math.round(root.width * 0.27))
        height: width
        radius: width / 2
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.rightMargin: -2
        anchors.bottomMargin: -2
        color: root.dotColor
        border.width: 2
        border.color: root.ringColor
    }

    MouseArea {
        id: hoverArea
        anchors.fill: parent
        enabled: root.interactive
        hoverEnabled: root.interactive
        cursorShape: root.interactive ? Qt.PointingHandCursor : Qt.ArrowCursor
        onClicked: root.clicked()
    }
}
