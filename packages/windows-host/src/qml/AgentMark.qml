import QtQuick
import "AgentCatalog.js" as AgentCatalog
import "AgentMarks.js" as AgentMarks

// Agent identity mark shared with the mobile apps. Sits inside the caller's icon slot so
// buttons and rows keep one optical size; the mark itself is inset to match symbol icons.
Item {
    id: mark
    property string kind: ""
    property color tint: Theme.agent(kind)
    readonly property bool isOrbisBot: kind === "orbisBot"
    readonly property bool isExtAgent: AgentCatalog.isExtKind(kind)
    readonly property string monogramText: {
        void Theme.customAgentsRevision
        return isExtAgent ? AgentCatalog.monogram(kind) : ""
    }
    readonly property string imageSource: (isOrbisBot || isExtAgent) ? "" : AgentMarks.source(kind, tint, Theme.dark)
    readonly property bool hasMark: isOrbisBot || isExtAgent || imageSource.length > 0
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
    Rectangle {
        visible: mark.isExtAgent
        objectName: "agentMarkMonogram"
        anchors.centerIn: parent
        width: Math.min(mark.width, mark.height) * 0.92
        height: width
        radius: Math.max(4, Math.round(width * 0.28))
        color: Qt.alpha(mark.tint, Theme.dark ? 0.16 : 0.11)
        border.width: 1
        border.color: Qt.alpha(mark.tint, Theme.dark ? 0.38 : 0.28)
        Accessible.ignored: true
        Text {
            anchors.centerIn: parent
            text: mark.monogramText
            color: mark.tint
            font.pixelSize: Math.max(7, Math.round(parent.height * (mark.monogramText.length >= 3 ? 0.42 : 0.50)))
            font.weight: Font.Bold
            font.letterSpacing: -0.3
            Accessible.ignored: true
        }
    }
    Image {
        visible: !mark.isOrbisBot && !mark.isExtAgent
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
