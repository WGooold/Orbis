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
    property bool animated: false
    signal clicked()

    readonly property var validIds: BotAvatarCatalog.validIds
    readonly property string resolvedId: BotAvatarCatalog.resolveId(avatarId)
    readonly property bool playAnimated: (root.animated || (root.interactive && hoverArea.containsMouse))
                                         && Theme.motionEnabled
                                         && root.status !== "offline"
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
        visible: !root.playAnimated || animImg.status !== AnimatedImage.Ready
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

    AnimatedImage {
        id: animImg
        anchors.fill: parent
        visible: root.playAnimated && status === AnimatedImage.Ready
        source: root.playAnimated
                ? (root.useEntryIcon ? BotAvatarCatalog.entryAnimatedUrl : BotAvatarCatalog.animatedResourceUrl(root.resolvedId))
                : ""
        playing: root.playAnimated
        asynchronous: true
        cache: true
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
        radius: root.width >= 44 ? Theme.radiusSm : Theme.radiusXs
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
