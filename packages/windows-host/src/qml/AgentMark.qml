import QtQuick
import "AgentMarks.js" as AgentMarks

// Agent identity mark shared with the mobile apps. Sits inside the caller's icon slot so
// buttons and rows keep one optical size; the mark itself is inset to match symbol icons.
Item {
    id: mark
    property string kind: ""
    property color tint: Theme.agent(kind)
    readonly property bool isOrbisBot: kind === "orbisBot"
    readonly property string imageSource: isOrbisBot ? "" : AgentMarks.source(kind, tint, Theme.dark)
    readonly property bool hasMark: isOrbisBot || imageSource.length > 0
    implicitWidth: Theme.iconMd
    implicitHeight: Theme.iconMd
    Accessible.ignored: true
    SymbolIcon {
        visible: mark.isOrbisBot
        anchors.centerIn: parent
        name: "bot"
        color: mark.tint
        width: Math.min(mark.width, mark.height) * 0.9
        height: width
        Accessible.ignored: true
    }
    Image {
        visible: !mark.isOrbisBot
        objectName: "agentMarkImage"
        anchors.centerIn: parent
        width: Math.min(mark.width, mark.height) * 0.9
        height: width
        sourceSize.width: Math.max(1, Math.ceil((width > 0 ? width : mark.implicitWidth * 0.9) * Screen.devicePixelRatio))
        fillMode: Image.PreserveAspectFit
        smooth: true
        source: mark.imageSource
        Accessible.ignored: true
    }
}
