import QtQuick
import QtQuick.Controls
import Orbis.Host

Button {
    id: button
    property bool primary: false
    property bool danger: false
    property bool loading: false
    property bool compact: false
    property bool pill: false
    property string symbol: ""
    property string mark: ""
    readonly property bool showsGlyph: mark.length > 0 || symbol.length > 0 || loading
    readonly property int glyphSize: implicitHeight <= 34 ? 15 : 18
    readonly property int glyphGap: showsGlyph ? (implicitHeight <= 34 ? 6 : 8) : 0
    readonly property real leadingPad: showsGlyph
        ? Theme.capsuleIconPadding(implicitHeight, glyphSize)
        : Theme.capsuleTextPadding(implicitHeight)
    readonly property real trailingPad: Theme.capsuleTextPadding(implicitHeight)
    readonly property real naturalContentWidth: (showsGlyph ? glyphSize + glyphGap : 0) + caption.implicitWidth
    implicitHeight: Theme.controlHeight
    implicitWidth: Math.max(compact ? 0 : 100, Math.ceil(naturalContentWidth + leadingPad + trailingPad))
    padding: 0
    leftPadding: 0
    rightPadding: 0
    topPadding: 0
    bottomPadding: 0
    font.pixelSize: Theme.body
    font.weight: Font.DemiBold
    hoverEnabled: true
    Accessible.description: loading ? "处理中" : ""
    contentItem: Item {
        // CAPSULE-OPTICAL-01: Dynamic Island optical alignment keeps icon concentric with the
        // leading arc while giving the trailing text edge extra breathing room.
        implicitWidth: button.naturalContentWidth
        implicitHeight: Math.max(20, caption.implicitHeight)
        clip: true
        scale: button.down ? 0.94 : 1
        opacity: button.down ? 0.82 : 1
        Behavior on scale {
            enabled: Theme.motionEnabled
            NumberAnimation {
                duration: button.down ? Theme.durPress : 220
                easing.type: button.down ? Easing.OutCubic : Easing.OutBack
                easing.overshoot: 0.9
            }
        }
        Row {
            id: row
            anchors.centerIn: parent
            anchors.horizontalCenterOffset: Theme.capsuleOpticalShift(button.height, button.showsGlyph, false)
            spacing: button.glyphGap
            Item {
                id: glyph
                objectName: "actionButtonGlyph"
                width: button.showsGlyph ? button.glyphSize : 0
                height: button.glyphSize
                anchors.verticalCenter: parent.verticalCenter
                visible: button.showsGlyph
                AgentMark {
                    anchors.fill: parent; visible: button.mark.length > 0 && !button.loading
                    kind: button.mark
                }
                SymbolIcon {
                    anchors.fill: parent; visible: button.symbol.length > 0 && button.mark.length === 0 && !button.loading
                    name: button.symbol; color: caption.color
                }
                Loader {
                    anchors.centerIn: parent; width: button.glyphSize; height: button.glyphSize
                    active: button.loading
                    sourceComponent: Canvas {
                        id: loadingArc
                        objectName: "actionButtonSpinner"
                        anchors.fill: parent
                        visible: button.loading
                        property color color: caption.color
                        // HOST-ACTIVITY-06: retain a full-size, full-contrast arc even
                        // while disabled; reduced motion stops rotation, not visibility.
                        onColorChanged: requestPaint()
                        onPaint: {
                            var ctx = getContext("2d")
                            ctx.clearRect(0, 0, width, height)
                            ctx.strokeStyle = color
                            ctx.lineWidth = 2; ctx.lineCap = "round"
                            ctx.beginPath()
                            ctx.arc(width / 2, height / 2, width / 2 - 2, -Math.PI / 2, Math.PI)
                            ctx.stroke()
                        }
                        RotationAnimator on rotation {
                            from: 0; to: 360; duration: Theme.durOrbitOrganic; loops: Animation.Infinite
                            running: loadingArc.visible && Theme.motionEnabled
                        }
                        Accessible.ignored: true
                    }
                }
            }
            MotionText {
                id: caption
                objectName: "actionButtonCaption"
                anchors.verticalCenter: parent.verticalCenter
                width: Math.min(implicitWidth, Math.max(0, button.width - button.leadingPad - button.trailingPad - (button.showsGlyph ? glyph.width + row.spacing : 0)))
                text: button.text; font: button.font
                elide: Text.ElideRight
                horizontalAlignment: Text.AlignHCenter
                color: !button.enabled && !button.loading ? Theme.inkFaint : button.danger ? Theme.danger : button.primary ? Theme.accent : Theme.ink
                Accessible.ignored: true
            }
        }
    }
    background: Surface {
        anchors.fill: parent; anchors.margins: -12; margin: 12
        cornerRadius: button.pill ? Math.round(button.height / 2) : Theme.radiusMd
        inset: button.down
        focused: button.activeFocus
        disabled: !button.enabled && !button.loading
        hovered: button.hovered
    }
}
