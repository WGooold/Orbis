import QtQuick
import Orbis.Host

NeuSurface {
    id: root
    // Controls own the surface; search above the owning control for its container.
    readonly property var containerSurface: {
        var item = parent ? parent.parent : null
        while (item) {
            if (item.orbisSurfaceLevel !== undefined) return item
            if (item.background && item.background !== root && item.background.orbisMaterial) return item.background
            item = item.parent
        }
        return null
    }
    readonly property bool orbisMaterial: true
    readonly property int orbisSurfaceLevel: inset ? parentLevel : containerSurface ? Math.min(parentLevel + 1, 2) : 0
    property bool disabled: false
    property bool hovered: false
    // S67: elevation across an overlay uses a tinted cast shadow, not a raised-card halo.
    property bool floatsOverModal: false
    // ADR-0125: semi-translucent frosted jade floater (menus / transient notices) and active well aura.
    property bool frostedFloater: false
    property bool activeAura: false
    property color auraColor: Theme.accent
    readonly property int parentLevel: containerSurface ? containerSurface.orbisSurfaceLevel : 0
    surface: frostedFloater
        ? Qt.alpha(Theme.surfaceTop, Theme.motionEnabled ? Theme.frostedOpacity : 0.95)
        : Theme.surfaceAt(inset ? parentLevel : containerSurface ? Math.min(parentLevel + 1, 2) : hovered ? 1 : 0)
    highlightColor: Theme.highlight
    shadeColor: (floatsOverModal || frostedFloater) ? Theme.scrim : Theme.shade
    focusColor: Theme.accent
    outlineColor: (floatsOverModal || frostedFloater) && !disabled ? Qt.alpha(Theme.hairline, 0.55) : Theme.hairline
    highlightOpacity: Theme.highlightOpacity
    shadeOpacity: (floatsOverModal || frostedFloater) ? (Theme.dark ? 0.48 : 0.24) : Theme.shadeOpacity
    flat: disabled
    outerShadowEnabled: floatsOverModal || frostedFloater || containerSurface === null
    outerHighlightEnabled: !floatsOverModal && !frostedFloater
    outlined: disabled || ((floatsOverModal || frostedFloater) && Theme.dark)
    cornerRadius: Theme.radiusMd
    shadowScale: 0.65
    relief: inset ? -1 : 1
    Behavior on relief {
        enabled: Theme.motionEnabled
        NumberAnimation {
            duration: root.inset ? Theme.durPress : 240
            easing.type: root.inset ? Easing.OutCubic : Easing.OutBack
            easing.overshoot: 0.85
        }
    }
    Behavior on surface { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }

    readonly property bool showsGlazeRim: !root.disabled && !root.inset && (root.frostedFloater || (!root.floatsOverModal && root.containerSurface === null))
    readonly property bool needsVitalityOverlay: root.visible && !root.disabled && (root.showsGlazeRim || root.activeAura || (root.hovered && !root.inset && Theme.motionEnabled))

    Loader {
        id: vitalityLoader
        anchors.fill: parent
        anchors.margins: root.margin
        active: root.needsVitalityOverlay
        Accessible.ignored: true
        sourceComponent: Item {
            id: vitalityFrame
            anchors.fill: parent
            Accessible.ignored: true
            readonly property bool showsPointerSpot: !root.disabled && !root.inset && root.hovered && Theme.motionEnabled && pointerTracker.hovered
            property real auraPhase: 0

            HoverHandler {
                id: pointerTracker
                enabled: !root.disabled && !root.inset && Theme.motionEnabled
                acceptedButtons: Qt.NoButton
                onPointChanged: if (vitalityFrame.showsPointerSpot) vitalityCanvas.requestPaint()
                onHoveredChanged: vitalityCanvas.requestPaint()
            }

            NumberAnimation on auraPhase {
                from: 0; to: 1; duration: Theme.durAura; loops: Animation.Infinite
                running: root.activeAura && Theme.motionEnabled && root.visible
            }
            onAuraPhaseChanged: if (root.activeAura) vitalityCanvas.requestPaint()

            Canvas {
                id: vitalityCanvas
                objectName: "surfaceVitalityOverlay"
                anchors.fill: parent
                enabled: false
                visible: width > 2 && height > 2
                Accessible.ignored: true

                function traceRoundedRect(ctx, x, y, w, h, r) {
                    var rr = Math.max(0, Math.min(r, w / 2, h / 2))
                    ctx.beginPath()
                    ctx.moveTo(x + rr, y)
                    ctx.lineTo(x + w - rr, y)
                    ctx.arcTo(x + w, y, x + w, y + rr, rr)
                    ctx.lineTo(x + w, y + h - rr)
                    ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr)
                    ctx.lineTo(x + rr, y + h)
                    ctx.arcTo(x, y + h, x, y + h - rr, rr)
                    ctx.lineTo(x, y + rr)
                    ctx.arcTo(x, y, x + rr, y, rr)
                    ctx.closePath()
                }

                onPaint: {
                    var ctx = getContext("2d")
                    ctx.clearRect(0, 0, width, height)
                    if (width <= 2 || height <= 2) return
                    var radius = Math.min(root.cornerRadius, width / 2, height / 2)

                    ctx.save()
                    traceRoundedRect(ctx, 0, 0, width, height, radius)
                    ctx.clip()

                    if (vitalityFrame.showsPointerSpot) {
                        var px = pointerTracker.point.position.x
                        var py = pointerTracker.point.position.y
                        var spotR = Math.max(64, Theme.pointerSpotRadius)
                        var spot = ctx.createRadialGradient(px, py, 0, px, py, spotR)
                        spot.addColorStop(0, Qt.alpha(Theme.highlight, Theme.pointerSpotOpacity))
                        spot.addColorStop(1, Qt.alpha(Theme.highlight, 0))
                        ctx.fillStyle = spot
                        ctx.fillRect(0, 0, width, height)
                    }

                    if (root.activeAura) {
                        var u = Theme.motionEnabled ? vitalityFrame.auraPhase : 0.375
                        var rad = (u * Math.PI * 2) + Math.sin(u * Math.PI * 2) * 0.45
                        var cx = width / 2, cy = height / 2
                        var gx0 = cx + Math.cos(rad) * cx
                        var gy0 = cy + Math.sin(rad) * cy
                        var gx1 = cx - Math.cos(rad) * cx
                        var gy1 = cy - Math.sin(rad) * cy
                        var auraGrad = ctx.createLinearGradient(gx0, gy0, gx1, gy1)
                        auraGrad.addColorStop(0, Qt.alpha(root.auraColor, Theme.auraTintOpacity))
                        auraGrad.addColorStop(0.55, Qt.alpha(root.auraColor, Theme.auraTintOpacity * 0.35))
                        auraGrad.addColorStop(1, Qt.alpha(root.auraColor, 0))

                        traceRoundedRect(ctx, 2, 2, width - 4, height - 4, Math.max(0, radius - 2))
                        ctx.lineWidth = 4
                        ctx.strokeStyle = auraGrad
                        ctx.globalAlpha = 0.45
                        ctx.stroke()
                        ctx.globalAlpha = 1.0

                        traceRoundedRect(ctx, 0.8, 0.8, width - 1.6, height - 1.6, Math.max(0, radius - 0.8))
                        ctx.lineWidth = 1.6
                        ctx.strokeStyle = auraGrad
                        ctx.stroke()
                    }

                    if (root.showsGlazeRim) {
                        var rim = ctx.createLinearGradient(0, 0, width, height)
                        var topAlpha = Theme.specularRimOpacity * (root.frostedFloater ? 0.65 : 0.48)
                        rim.addColorStop(0, Qt.alpha(Theme.highlight, topAlpha))
                        rim.addColorStop(0.48, root.frostedFloater ? Qt.alpha(Theme.hairline, 0.38) : Qt.alpha(Theme.highlight, 0))
                        rim.addColorStop(1, Qt.alpha(Theme.shade, 0.16))
                        traceRoundedRect(ctx, 0.5, 0.5, width - 1, height - 1, Math.max(0, radius - 0.5))
                        ctx.lineWidth = 1
                        ctx.strokeStyle = rim
                        ctx.stroke()
                    }

                    ctx.restore()
                }

                onWidthChanged: requestPaint()
                onHeightChanged: requestPaint()
            }

            Connections {
                target: root
                function onAppearanceChanged() { vitalityCanvas.requestPaint() }
                function onHoveredChanged() { vitalityCanvas.requestPaint() }
                function onInsetChanged() { vitalityCanvas.requestPaint() }
                function onActiveAuraChanged() { vitalityCanvas.requestPaint() }
                function onAuraColorChanged() { vitalityCanvas.requestPaint() }
                function onFrostedFloaterChanged() { vitalityCanvas.requestPaint() }
            }
            Connections {
                target: Theme
                function onThemeIdChanged() { vitalityCanvas.requestPaint() }
                function onMotionEnabledChanged() { vitalityCanvas.requestPaint() }
            }
        }
    }
}
