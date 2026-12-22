import QtQuick

Item {
    id: root
    property color color: Theme.inkFaint
    property real diameter: 8
    property bool idle: false
    property bool syncing: false
    implicitWidth: 16; implicitHeight: 16
    Rectangle {
        objectName: "statusDotInk"
        anchors.centerIn: parent
        width: root.syncing ? 6 : root.diameter; height: width; radius: width / 2
        color: root.idle ? "transparent" : root.color
        border.width: root.idle ? 1.5 : 0; border.color: root.color
    }
    Loader {
        anchors.centerIn: parent; width: 16; height: 16
        active: root.syncing
        sourceComponent: Canvas {
            id: arc
            anchors.fill: parent
            onPaint: {
                var ctx = getContext("2d")
                ctx.clearRect(0, 0, width, height)
                ctx.lineWidth = 1.5; ctx.lineCap = "round"
                for (var i = 0; i < 20; i++) {
                    ctx.strokeStyle = Qt.alpha(root.color, (i + 1) / 20)
                    ctx.beginPath(); ctx.arc(8, 8, 6.5, i * 0.2, (i + 1) * 0.2); ctx.stroke()
                }
            }
            SequentialAnimation on rotation {
                loops: Animation.Infinite
                running: root.syncing && Theme.motionEnabled
                NumberAnimation { from: 0; to: 215; duration: Math.round(Theme.durOrbitOrganic * 0.46); easing.type: Easing.InOutSine }
                NumberAnimation { from: 215; to: 360; duration: Math.round(Theme.durOrbitOrganic * 0.54); easing.type: Easing.InOutSine }
            }
            Connections { target: root; function onColorChanged() { arc.requestPaint() } }
        }
    }
    Accessible.ignored: true
}
