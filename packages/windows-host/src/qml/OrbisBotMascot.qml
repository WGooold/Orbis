import QtQuick
import Orbis.Host

Item {
    id: root
    implicitWidth: 44
    implicitHeight: 44

    // "idle" | "running" | "needs_you" | "offline"
    property string status: "idle"
    // Backing agent kind: "claude" | "codex" | "codexDesktop" | "pi" | "dsh" | "dshDesktop" | "opencode" | "hermes" | "agy" | ""
    property string agentKind: ""
    property bool hovered: false
    property bool interactive: false

    readonly property bool isOffline: status === "offline"
    readonly property bool isRunning: status === "running"
    readonly property bool isNeedsYou: status === "needs_you"
    readonly property bool animate: Theme.motionEnabled && visible

    readonly property string persona: {
        const k = String(agentKind || "").trim()
        if (k === "claude") return "claude"
        if (k === "codex" || k === "codexDesktop") return "codex"
        if (k === "pi") return "pi"
        if (k === "dsh" || k === "dshDesktop") return "dsh"
        if (k === "opencode") return "opencode"
        if (k === "hermes") return "hermes"
        if (k === "agy") return "agy"
        return "default"
    }

    // Animation state properties (driven by timers & animations, painted on Canvas)
    property real bobY: 0          // vertical bounce / hover offset in normalized units (-1..1)
    property real tiltDeg: 0       // whole-cube slight tilt (-12..12)
    property real eyeOffsetX: 0    // deadpan side-glance (-1..1)
    property real eyeOpen: 1.0     // 1 = open, 0.08 = blink/closed
    property real wavePhase: 0     // goofy arm wave (-1..1)
    property real armRaise: 0      // 0 = arms down/stiff, 1 = arm raised waving
    property real antennaSwing: 0  // antenna tip lag swing (-1..1)
    property real blushAlpha: 0    // shy pixel blush when hovered/excited
    property real glowPulse: 0.4   // antenna tip & screen glow intensity (0..1)
    property real spinDeg: 0       // subtle rotation for starburst accents
    property bool greetActive: false
    property bool _ready: false

    Component.onCompleted: _ready = true

    // Trigger a brief goofy greeting burst (also plays when switching engine persona)
    function poke() {
        if (!animate || isOffline) return
        greetActive = true
        pokeResetTimer.restart()
        greetAnim.restart()
    }

    onAgentKindChanged: {
        canvas.requestPaint()
        if (_ready && animate && !isOffline) {
            poke()
        }
    }

    onHoveredChanged: {
        if (hovered && animate && !isOffline) {
            greetActive = true
            pokeResetTimer.stop()
            greetAnim.restart()
        } else if (!hovered) {
            greetActive = false
            greetAnim.stop()
            calmDownAnim.restart()
        }
    }

    onStatusChanged: canvas.requestPaint()
    onBobYChanged: canvas.requestPaint()
    onTiltDegChanged: canvas.requestPaint()
    onEyeOffsetXChanged: canvas.requestPaint()
    onEyeOpenChanged: canvas.requestPaint()
    onWavePhaseChanged: canvas.requestPaint()
    onArmRaiseChanged: canvas.requestPaint()
    onAntennaSwingChanged: canvas.requestPaint()
    onBlushAlphaChanged: canvas.requestPaint()
    onGlowPulseChanged: canvas.requestPaint()
    onSpinDegChanged: canvas.requestPaint()

    Connections {
        target: Theme
        function onThemeIdChanged() { canvas.requestPaint() }
    }

    // Gentle starburst rotation for Claude persona while running or greeting
    NumberAnimation {
        id: claudeSpinAnim
        target: root
        property: "spinDeg"
        from: 0
        to: 360
        duration: 4200
        loops: Animation.Infinite
        running: root.animate && root.persona === "claude" && (root.isRunning || root.greetActive || root.hovered) && !root.isOffline
    }

    Timer {
        id: pokeResetTimer
        interval: 1350
        repeat: false
        onTriggered: {
            if (!root.hovered) {
                root.greetActive = false
                calmDownAnim.restart()
            }
        }
    }

    // ─── Idle deadpan micro-behaviors: side-glance, quick double-blink, goofy head-tilt ───
    Timer {
        id: idleQuirkTimer
        interval: 3200
        running: root.animate && root.status === "idle" && !root.hovered && !root.greetActive
        repeat: true
        property int step: 0
        onTriggered: {
            step = (step + 1) % 4
            if (step === 1) {
                sideGlanceAnim.restart()
            } else if (step === 2) {
                doubleBlinkAnim.restart()
            } else if (step === 3) {
                goofyTiltAnim.restart()
            } else {
                singleBlinkAnim.restart()
            }
        }
    }

    // Subtle idle breathing
    SequentialAnimation {
        id: idleBreathAnim
        running: root.animate && root.status === "idle" && !root.hovered && !root.greetActive
        loops: Animation.Infinite
        NumberAnimation { target: root; property: "bobY"; from: 0; to: -0.35; duration: 1500; easing.type: Easing.InOutSine }
        NumberAnimation { target: root; property: "bobY"; from: -0.35; to: 0; duration: 1500; easing.type: Easing.InOutSine }
    }

    // Deadpan side-glance: glances left, pauses seriously, glances right, snaps back
    SequentialAnimation {
        id: sideGlanceAnim
        NumberAnimation { target: root; property: "eyeOffsetX"; to: -0.85; duration: 140; easing.type: Easing.OutCubic }
        PauseAnimation { duration: 480 }
        NumberAnimation { target: root; property: "eyeOffsetX"; to: 0.85; duration: 160; easing.type: Easing.InOutCubic }
        PauseAnimation { duration: 420 }
        NumberAnimation { target: root; property: "eyeOffsetX"; to: 0; duration: 140; easing.type: Easing.OutCubic }
    }

    SequentialAnimation {
        id: singleBlinkAnim
        NumberAnimation { target: root; property: "eyeOpen"; to: 0.08; duration: 75 }
        NumberAnimation { target: root; property: "eyeOpen"; to: 1.0; duration: 95 }
    }

    SequentialAnimation {
        id: doubleBlinkAnim
        NumberAnimation { target: root; property: "eyeOpen"; to: 0.08; duration: 65 }
        NumberAnimation { target: root; property: "eyeOpen"; to: 1.0; duration: 75 }
        PauseAnimation { duration: 90 }
        NumberAnimation { target: root; property: "eyeOpen"; to: 0.08; duration: 65 }
        NumberAnimation { target: root; property: "eyeOpen"; to: 1.0; duration: 85 }
    }

    // Goofy deadpan head tilt with lagging antenna flop
    SequentialAnimation {
        id: goofyTiltAnim
        ParallelAnimation {
            NumberAnimation { target: root; property: "tiltDeg"; to: -8.5; duration: 240; easing.type: Easing.OutBack }
            NumberAnimation { target: root; property: "antennaSwing"; to: -0.9; duration: 280; easing.type: Easing.OutBack }
            NumberAnimation { target: root; property: "glowPulse"; to: 0.95; duration: 200 }
        }
        PauseAnimation { duration: 520 }
        ParallelAnimation {
            NumberAnimation { target: root; property: "tiltDeg"; to: 0; duration: 260; easing.type: Easing.OutBack }
            NumberAnimation { target: root; property: "antennaSwing"; to: 0; duration: 320; easing.type: Easing.OutElastic }
            NumberAnimation { target: root; property: "glowPulse"; to: 0.4; duration: 260 }
        }
    }

    // ─── Hovered / Poke: goofy startled hop + deadpan furious little arm wave + blush ───
    SequentialAnimation {
        id: greetAnim
        ParallelAnimation {
            NumberAnimation { target: root; property: "bobY"; to: -1.1; duration: 130; easing.type: Easing.OutQuad }
            NumberAnimation { target: root; property: "tiltDeg"; to: 7.5; duration: 150; easing.type: Easing.OutBack }
            NumberAnimation { target: root; property: "armRaise"; to: 1.0; duration: 140; easing.type: Easing.OutBack }
            NumberAnimation { target: root; property: "blushAlpha"; to: 0.85; duration: 180 }
            NumberAnimation { target: root; property: "glowPulse"; to: 1.0; duration: 150 }
            NumberAnimation { target: root; property: "eyeOffsetX"; to: 0; duration: 100 }
        }
        NumberAnimation { target: root; property: "bobY"; to: 0; duration: 160; easing.type: Easing.OutBounce }
        // Silly stiff-faced rapid wave (3 times)
        SequentialAnimation {
            loops: 3
            ParallelAnimation {
                NumberAnimation { target: root; property: "wavePhase"; to: 1.0; duration: 120; easing.type: Easing.InOutSine }
                NumberAnimation { target: root; property: "antennaSwing"; to: 0.85; duration: 130; easing.type: Easing.InOutSine }
                NumberAnimation { target: root; property: "tiltDeg"; to: 9.0; duration: 120 }
            }
            ParallelAnimation {
                NumberAnimation { target: root; property: "wavePhase"; to: -1.0; duration: 120; easing.type: Easing.InOutSine }
                NumberAnimation { target: root; property: "antennaSwing"; to: -0.75; duration: 130; easing.type: Easing.InOutSine }
                NumberAnimation { target: root; property: "tiltDeg"; to: 4.5; duration: 120 }
            }
        }
    }

    ParallelAnimation {
        id: calmDownAnim
        NumberAnimation { target: root; property: "bobY"; to: 0; duration: 180; easing.type: Easing.OutCubic }
        NumberAnimation { target: root; property: "tiltDeg"; to: 0; duration: 200; easing.type: Easing.OutBack }
        NumberAnimation { target: root; property: "armRaise"; to: 0; duration: 180; easing.type: Easing.OutCubic }
        NumberAnimation { target: root; property: "wavePhase"; to: 0; duration: 140 }
        NumberAnimation { target: root; property: "antennaSwing"; to: 0; duration: 220; easing.type: Easing.OutCubic }
        NumberAnimation { target: root; property: "blushAlpha"; to: 0; duration: 220 }
        NumberAnimation { target: root; property: "glowPulse"; to: 0.4; duration: 220 }
    }

    // ─── Running: overly-serious rapid code-scanning eyes + rhythmic tiny nod + antenna pulse ───
    ParallelAnimation {
        id: runningAnim
        running: root.animate && root.isRunning && !root.hovered && !root.greetActive
        loops: Animation.Infinite
        SequentialAnimation {
            NumberAnimation { target: root; property: "eyeOffsetX"; from: -0.9; to: 0.9; duration: 420; easing.type: Easing.InOutQuad }
            NumberAnimation { target: root; property: "eyeOffsetX"; from: 0.9; to: -0.9; duration: 420; easing.type: Easing.InOutQuad }
        }
        SequentialAnimation {
            NumberAnimation { target: root; property: "bobY"; from: 0; to: -0.45; duration: 260; easing.type: Easing.InOutSine }
            NumberAnimation { target: root; property: "bobY"; from: -0.45; to: 0; duration: 260; easing.type: Easing.InOutSine }
        }
        SequentialAnimation {
            NumberAnimation { target: root; property: "glowPulse"; from: 0.35; to: 1.0; duration: 420 }
            NumberAnimation { target: root; property: "glowPulse"; from: 1.0; to: 0.35; duration: 420 }
        }
        SequentialAnimation {
            NumberAnimation { target: root; property: "antennaSwing"; from: -0.4; to: 0.4; duration: 420; easing.type: Easing.InOutSine }
            NumberAnimation { target: root; property: "antennaSwing"; from: 0.4; to: -0.4; duration: 420; easing.type: Easing.InOutSine }
        }
    }

    // ─── Needs You: urgent goofy little hops + waving arms to grab attention ───
    SequentialAnimation {
        id: needsYouAnim
        running: root.animate && root.isNeedsYou && !root.hovered && !root.greetActive
        loops: Animation.Infinite
        ParallelAnimation {
            NumberAnimation { target: root; property: "armRaise"; to: 0.9; duration: 150 }
            NumberAnimation { target: root; property: "bobY"; to: -1.15; duration: 180; easing.type: Easing.OutQuad }
            NumberAnimation { target: root; property: "wavePhase"; to: 0.9; duration: 180 }
            NumberAnimation { target: root; property: "glowPulse"; to: 1.0; duration: 180 }
        }
        ParallelAnimation {
            NumberAnimation { target: root; property: "bobY"; to: 0; duration: 200; easing.type: Easing.OutBounce }
            NumberAnimation { target: root; property: "wavePhase"; to: -0.9; duration: 200 }
        }
        ParallelAnimation {
            NumberAnimation { target: root; property: "bobY"; to: -0.8; duration: 150; easing.type: Easing.OutQuad }
            NumberAnimation { target: root; property: "wavePhase"; to: 0.8; duration: 150 }
        }
        ParallelAnimation {
            NumberAnimation { target: root; property: "bobY"; to: 0; duration: 180; easing.type: Easing.OutBounce }
            NumberAnimation { target: root; property: "armRaise"; to: 0.25; duration: 220 }
            NumberAnimation { target: root; property: "wavePhase"; to: 0; duration: 180 }
            NumberAnimation { target: root; property: "glowPulse"; to: 0.45; duration: 220 }
        }
        PauseAnimation { duration: 1100 }
    }

    Canvas {
        id: canvas
        anchors.fill: parent
        antialiasing: true
        renderStrategy: Canvas.Cooperative

        function roundedRectPath(ctx, x, y, w, h, r) {
            const rr = Math.min(r, w / 2, h / 2)
            ctx.beginPath()
            ctx.moveTo(x + rr, y)
            ctx.lineTo(x + w - rr, y)
            ctx.quadraticCurveTo(x + w, y, x + w, y + rr)
            ctx.lineTo(x + w, y + h - rr)
            ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h)
            ctx.lineTo(x + rr, y + h)
            ctx.quadraticCurveTo(x, y + h, x, y + h - rr)
            ctx.lineTo(x, y + rr)
            ctx.quadraticCurveTo(x, y, x + rr, y)
            ctx.closePath()
        }

        function personaEyeTint(p) {
            if (p === "claude") return "#f6c49e"
            if (p === "codex") return "#8be4d4"
            if (p === "pi") return "#f2b6dc"
            if (p === "dsh") return "#a0c4ff"
            if (p === "opencode") return "#c6beff"
            if (p === "hermes") return "#f4de98"
            if (p === "agy") return "#a4ccff"
            return Theme.value("#9ad2ff", "#c4dcf5", "#a8e6b8", "#c2f0d5")
        }

        function drawHeadgear(ctx, p, accentCol, bodyBorder) {
            const swingX = root.antennaSwing * 3.0
            const tipY = -19.5

            if (p === "claude") {
                // Single stem + rotating 8-ray terracotta starburst
                ctx.strokeStyle = bodyBorder
                ctx.lineWidth = 1.9
                ctx.lineCap = "round"
                ctx.beginPath()
                ctx.moveTo(0, -13.5)
                ctx.quadraticCurveTo(swingX * 0.45, -16.8, swingX, tipY)
                ctx.stroke()

                ctx.save()
                ctx.translate(swingX, tipY)
                ctx.rotate((root.spinDeg * Math.PI) / 180.0)
                if (!root.isOffline && root.glowPulse > 0.1) {
                    ctx.fillStyle = Qt.alpha(accentCol, 0.24 * root.glowPulse)
                    ctx.beginPath()
                    ctx.arc(0, 0, 4.8, 0, Math.PI * 2)
                    ctx.fill()
                }
                ctx.strokeStyle = accentCol
                ctx.lineWidth = 1.65
                ctx.lineCap = "round"
                for (let i = 0; i < 4; ++i) {
                    const ang = (i * Math.PI) / 4.0
                    const r = (i % 2 === 0) ? 3.5 : 2.7
                    ctx.beginPath()
                    ctx.moveTo(-Math.cos(ang) * r, -Math.sin(ang) * r)
                    ctx.lineTo(Math.cos(ang) * r, Math.sin(ang) * r)
                    ctx.stroke()
                }
                ctx.fillStyle = accentCol
                ctx.beginPath()
                ctx.arc(0, 0, 1.3, 0, Math.PI * 2)
                ctx.fill()
                ctx.restore()
                return
            }

            if (p === "codex") {
                // Twin short boxy terminal antennae
                const offsets = [-6.2, 6.2]
                for (let i = 0; i < offsets.length; ++i) {
                    const bx = offsets[i]
                    const tx = bx + swingX * 0.55
                    const ty = -18.8
                    ctx.strokeStyle = bodyBorder
                    ctx.lineWidth = 1.8
                    ctx.lineCap = "round"
                    ctx.beginPath()
                    ctx.moveTo(bx, -13.5)
                    ctx.lineTo(tx, ty)
                    ctx.stroke()

                    if (!root.isOffline && root.glowPulse > 0.1) {
                        ctx.fillStyle = Qt.alpha(accentCol, 0.22 * root.glowPulse)
                        ctx.beginPath()
                        ctx.arc(tx, ty, 3.3, 0, Math.PI * 2)
                        ctx.fill()
                    }
                    ctx.fillStyle = accentCol
                    roundedRectPath(ctx, tx - 1.8, ty - 1.8, 3.6, 3.6, 1.0)
                    ctx.fill()
                }
                return
            }

            if (p === "pi") {
                // Crisp scholar π-bar headgear sitting on twin tiny posts
                ctx.save()
                ctx.translate(swingX * 0.25, 0)
                ctx.strokeStyle = accentCol
                ctx.lineWidth = 2.0
                ctx.lineCap = "round"
                ctx.lineJoin = "round"
                ctx.beginPath()
                ctx.moveTo(-3.2, -13.6)
                ctx.lineTo(-3.2, -18.2)
                ctx.moveTo(3.2, -13.6)
                ctx.lineTo(3.2, -18.2)
                ctx.stroke()
                ctx.lineWidth = 2.4
                ctx.beginPath()
                ctx.moveTo(-6.8, -18.4)
                ctx.lineTo(6.8, -18.4)
                ctx.stroke()
                if (!root.isOffline && root.glowPulse > 0.1) {
                    ctx.fillStyle = Qt.alpha(accentCol, 0.28 * root.glowPulse)
                    ctx.beginPath()
                    ctx.arc(6.8, -18.4, 2.8, 0, Math.PI * 2)
                    ctx.fill()
                }
                ctx.restore()
                return
            }

            if (p === "dsh") {
                // Deep-sea whale-tail fin atop antenna
                ctx.strokeStyle = bodyBorder
                ctx.lineWidth = 1.9
                ctx.lineCap = "round"
                ctx.beginPath()
                ctx.moveTo(0, -13.5)
                ctx.quadraticCurveTo(swingX * 0.45, -16.4, swingX, -18.2)
                ctx.stroke()

                ctx.save()
                ctx.translate(swingX, -18.2)
                ctx.rotate(root.antennaSwing * 0.18)
                if (!root.isOffline && root.glowPulse > 0.1) {
                    ctx.fillStyle = Qt.alpha(accentCol, 0.22 * root.glowPulse)
                    ctx.beginPath()
                    ctx.arc(0, -1.0, 4.6, 0, Math.PI * 2)
                    ctx.fill()
                }
                ctx.fillStyle = accentCol
                ctx.beginPath()
                ctx.moveTo(0, 0.6)
                ctx.quadraticCurveTo(-2.6, -0.4, -5.0, -3.2)
                ctx.quadraticCurveTo(-2.0, -2.9, 0, -1.3)
                ctx.quadraticCurveTo(2.0, -2.9, 5.0, -3.2)
                ctx.quadraticCurveTo(2.6, -0.4, 0, 0.6)
                ctx.closePath()
                ctx.fill()
                ctx.restore()
                return
            }

            if (p === "opencode") {
                // Angular stepped bracket frame + glowing center node
                const bx = swingX * 0.35
                ctx.strokeStyle = bodyBorder
                ctx.lineWidth = 1.7
                ctx.lineCap = "round"
                ctx.lineJoin = "round"
                ctx.beginPath()
                ctx.moveTo(-5.6, -13.5)
                ctx.lineTo(-5.6, -18.2)
                ctx.lineTo(-2.6, -18.2)
                ctx.moveTo(5.6, -13.5)
                ctx.lineTo(5.6, -18.2)
                ctx.lineTo(2.6, -18.2)
                ctx.stroke()

                if (!root.isOffline && root.glowPulse > 0.1) {
                    ctx.fillStyle = Qt.alpha(accentCol, 0.25 * root.glowPulse)
                    ctx.beginPath()
                    ctx.arc(bx, -18.2, 3.6, 0, Math.PI * 2)
                    ctx.fill()
                }
                ctx.fillStyle = accentCol
                roundedRectPath(ctx, bx - 1.9, -20.1, 3.8, 3.8, 1.0)
                ctx.fill()
                return
            }

            if (p === "hermes") {
                // Short golden diamond-crest antenna (wings are drawn on the sides!)
                const tx = swingX * 0.7
                const ty = -18.8
                ctx.strokeStyle = bodyBorder
                ctx.lineWidth = 1.8
                ctx.lineCap = "round"
                ctx.beginPath()
                ctx.moveTo(0, -13.5)
                ctx.lineTo(tx, ty)
                ctx.stroke()

                if (!root.isOffline && root.glowPulse > 0.1) {
                    ctx.fillStyle = Qt.alpha(accentCol, 0.26 * root.glowPulse)
                    ctx.beginPath()
                    ctx.arc(tx, ty, 4.0, 0, Math.PI * 2)
                    ctx.fill()
                }
                ctx.fillStyle = accentCol
                ctx.beginPath()
                ctx.moveTo(tx, ty - 2.8)
                ctx.lineTo(tx + 2.4, ty)
                ctx.lineTo(tx, ty + 2.4)
                ctx.lineTo(tx - 2.4, ty)
                ctx.closePath()
                ctx.fill()
                return
            }

            if (p === "agy") {
                // Floating anti-gravity halo bar (hovers slightly opposite to bobY)
                const floatY = -18.6 - root.bobY * 1.1
                if (!root.isOffline && root.glowPulse > 0.1) {
                    ctx.fillStyle = Qt.alpha(accentCol, 0.22 * root.glowPulse)
                    roundedRectPath(ctx, -7.2, floatY - 2.4, 14.4, 4.8, 2.4)
                    ctx.fill()
                }
                ctx.fillStyle = accentCol
                roundedRectPath(ctx, -5.8, floatY - 1.2, 11.6, 2.4, 1.2)
                ctx.fill()
                return
            }

            // Default: classic single ceramic-beaded antenna
            ctx.strokeStyle = bodyBorder
            ctx.lineWidth = 2.0
            ctx.lineCap = "round"
            ctx.beginPath()
            ctx.moveTo(0, -13.5)
            ctx.quadraticCurveTo(swingX * 0.45, -16.8, swingX, tipY)
            ctx.stroke()

            if (!root.isOffline && root.glowPulse > 0.1) {
                ctx.fillStyle = Qt.alpha(accentCol, 0.24 * root.glowPulse)
                ctx.beginPath()
                ctx.arc(swingX, tipY, 4.4, 0, Math.PI * 2)
                ctx.fill()
            }
            ctx.fillStyle = accentCol
            ctx.beginPath()
            ctx.arc(swingX, tipY, 2.3, 0, Math.PI * 2)
            ctx.fill()
        }

        function drawHermesWings(ctx, accentCol, bodyBorder) {
            // Boxy mini pixel wings on left and right shoulders; flap on hop, wave, or running!
            const flap = root.isOffline ? 0 : (root.wavePhase * 0.34 - root.bobY * 0.42 + root.armRaise * 0.18)
            for (let side = -1; side <= 1; side += 2) {
                ctx.save()
                ctx.translate(side * 13.8, -6.8)
                ctx.rotate(side * (-0.22 - flap))
                roundedRectPath(ctx, side > 0 ? -0.5 : -6.3, -2.8, 6.8, 2.9, 1.1)
                ctx.fillStyle = accentCol
                ctx.fill()
                ctx.strokeStyle = bodyBorder
                ctx.lineWidth = 0.85
                ctx.stroke()
                roundedRectPath(ctx, side > 0 ? -0.5 : -4.8, 0.2, 5.3, 2.4, 1.0)
                ctx.fillStyle = Qt.alpha(accentCol, 0.85)
                ctx.fill()
                ctx.stroke()
                ctx.restore()
            }
        }

        function drawChassisDetails(ctx, p, accentCol, bodyBorder) {
            if (p === "codex") {
                // Crisp subtle visor brow accent + tiny >_ mark on lower-left chin
                ctx.fillStyle = Qt.alpha(accentCol, root.isOffline ? 0.35 : 0.85)
                roundedRectPath(ctx, -6.5, -11.9, 13.0, 1.4, 0.7)
                ctx.fill()

                ctx.strokeStyle = root.isOffline ? String(Theme.inkFaint) : accentCol
                ctx.lineWidth = 1.1
                ctx.lineCap = "round"
                ctx.lineJoin = "round"
                ctx.beginPath()
                ctx.moveTo(-9.6, 8.6)
                ctx.lineTo(-7.8, 9.6)
                ctx.lineTo(-9.6, 10.6)
                ctx.moveTo(-6.4, 10.6)
                ctx.lineTo(-4.4, 10.6)
                ctx.stroke()
            } else if (p === "dsh") {
                // Dual submarine cheek vents on chassis sides
                ctx.fillStyle = Qt.alpha(accentCol, root.isOffline ? 0.3 : 0.75)
                roundedRectPath(ctx, -12.9, -4.0, 1.4, 3.2, 0.6)
                ctx.fill()
                roundedRectPath(ctx, -12.9, 0.2, 1.4, 3.2, 0.6)
                ctx.fill()
                roundedRectPath(ctx, 11.5, -4.0, 1.4, 3.2, 0.6)
                ctx.fill()
                roundedRectPath(ctx, 11.5, 0.2, 1.4, 3.2, 0.6)
                ctx.fill()
            } else if (p === "claude") {
                // Tiny warm terracotta micro-bar on lower-left chin
                ctx.fillStyle = Qt.alpha(accentCol, root.isOffline ? 0.3 : 0.85)
                roundedRectPath(ctx, -9.8, 8.9, 4.6, 1.6, 0.8)
                ctx.fill()
            } else if (p === "pi") {
                // Two tiny scholarly dots on lower-left chin
                ctx.fillStyle = Qt.alpha(accentCol, root.isOffline ? 0.3 : 0.85)
                ctx.beginPath()
                ctx.arc(-8.8, 9.6, 1.0, 0, Math.PI * 2)
                ctx.arc(-5.8, 9.6, 1.0, 0, Math.PI * 2)
                ctx.fill()
            } else if (p === "opencode") {
                // Minimal twin code-bracket ticks on lower-left chin
                ctx.strokeStyle = root.isOffline ? String(Theme.inkFaint) : accentCol
                ctx.lineWidth = 1.1
                ctx.lineCap = "round"
                ctx.beginPath()
                ctx.moveTo(-8.2, 8.6)
                ctx.lineTo(-9.8, 9.6)
                ctx.lineTo(-8.2, 10.6)
                ctx.moveTo(-6.2, 8.6)
                ctx.lineTo(-4.6, 9.6)
                ctx.lineTo(-6.2, 10.6)
                ctx.stroke()
            } else if (p === "hermes") {
                // Tiny golden chevron crest on lower-left chin
                ctx.strokeStyle = root.isOffline ? String(Theme.inkFaint) : accentCol
                ctx.lineWidth = 1.15
                ctx.lineCap = "round"
                ctx.lineJoin = "round"
                ctx.beginPath()
                ctx.moveTo(-9.6, 9.0)
                ctx.lineTo(-7.2, 10.3)
                ctx.lineTo(-4.8, 9.0)
                ctx.stroke()
            }
        }

        onPaint: {
            const ctx = getContext("2d")
            const w = width
            const h = height
            ctx.clearRect(0, 0, w, h)
            if (w <= 2 || h <= 2) return

            const s = Math.min(w, h) / 48.0
            ctx.save()
            ctx.scale(s, s)

            const p = root.persona

            // Theme-matched Orbis ceramic palette (Mist 雾蓝 & Sage 灰绿, Light & Dark)
            const bodyTop = Theme.value("#f7f9fd", "#3c4352", "#f4f8f2", "#455054")
            const bodyBottom = Theme.value("#dce3ef", "#292e39", "#d5e0d4", "#323b3e")
            const bodyBorder = Theme.value("#bcc7d9", "#4f586b", "#b8c7b6", "#586669")
            const armColor = Theme.value("#cdd7e8", "#353c4a", "#c8d6c7", "#3f4a4e")
            const screenBg = Theme.value("#1e2736", "#131720", "#1f2e25", "#151c19")
            const screenBorder = Theme.value("#323f54", "#272e3d", "#33473a", "#2b3632")

            const baseAccent = p !== "default"
                ? String(Theme.agent(root.agentKind))
                : Theme.value("#4a79bd", "#afc6e6", "#5a8a57", "#a9ddc1")
            const accentCol = root.isNeedsYou
                ? String(Theme.warning)
                : root.isOffline
                    ? String(Theme.inkFaint)
                    : baseAccent
            const eyeColor = root.isNeedsYou
                ? (Theme.dark ? "#f5cc7d" : "#f5b841")
                : root.isOffline
                    ? String(Theme.inkFaint)
                    : personaEyeTint(p)

            // Subtle floor shadow (shrinks when hopping)
            const hopLift = root.bobY * 2.6
            const shadowScale = Math.max(0.62, 1.0 + root.bobY * 0.16)
            ctx.save()
            ctx.fillStyle = Theme.dark ? "rgba(0, 0, 0, 0.34)" : "rgba(42, 51, 68, 0.14)"
            ctx.beginPath()
            ctx.ellipse(24 - 11 * shadowScale, 43.2 - 1.6, 22 * shadowScale, 3.2, 0, 0, Math.PI * 2)
            ctx.fill()
            ctx.restore()

            // Transform whole cube body around its center-bottom pivot
            ctx.translate(24, 27 + hopLift)
            const tiltRad = ((root.isOffline ? -3.0 : root.tiltDeg) * Math.PI) / 180.0
            ctx.rotate(tiltRad)

            // 1. Persona-specific headgear / antenna on top
            drawHeadgear(ctx, p, accentCol, bodyBorder)

            // 1b. Hermes shoulder wings (behind chassis edges)
            if (p === "hermes") {
                drawHermesWings(ctx, accentCol, bodyBorder)
            }

            // 2. Stubby boxy arms (left arm raises & waves goofily; right arm stays stiffly by side)
            ctx.save()
            ctx.translate(-14.2, 1.5)
            const leftArmAngle = (-0.12 - root.armRaise * 2.25 + root.wavePhase * 0.42 * root.armRaise)
            ctx.rotate(leftArmAngle)
            roundedRectPath(ctx, -3.2, -1.5, 4.2, 8.8, 1.8)
            ctx.fillStyle = armColor
            ctx.fill()
            ctx.strokeStyle = bodyBorder
            ctx.lineWidth = 1.0
            ctx.stroke()
            ctx.restore()

            ctx.save()
            ctx.translate(14.2, 1.5)
            const rightArmAngle = (0.12 + (root.isNeedsYou ? root.armRaise * 1.9 - root.wavePhase * 0.35 : 0))
            ctx.rotate(rightArmAngle)
            roundedRectPath(ctx, -1.0, -1.5, 4.2, 8.8, 1.8)
            ctx.fillStyle = armColor
            ctx.fill()
            ctx.strokeStyle = bodyBorder
            ctx.lineWidth = 1.0
            ctx.stroke()
            ctx.restore()

            // 3. Tiny boxy feet
            ctx.fillStyle = armColor
            ctx.strokeStyle = bodyBorder
            ctx.lineWidth = 1.0
            roundedRectPath(ctx, -9.5, 11.2, 6.2, 3.6, 1.2)
            ctx.fill()
            ctx.stroke()
            roundedRectPath(ctx, 3.3, 11.2, 6.2, 3.6, 1.2)
            ctx.fill()
            ctx.stroke()

            // 4. Main boxy ceramic chassis (clean crisp squircle-cube, radius 5.5)
            const grad = ctx.createLinearGradient(0, -14, 0, 13)
            grad.addColorStop(0, bodyTop)
            grad.addColorStop(1, bodyBottom)
            roundedRectPath(ctx, -14, -14, 28, 26.5, 5.5)
            ctx.fillStyle = grad
            ctx.fill()
            ctx.strokeStyle = bodyBorder
            ctx.lineWidth = 1.25
            ctx.stroke()

            // Subtle top-edge ceramic bevel highlight
            ctx.strokeStyle = Theme.dark ? "rgba(255,255,255,0.12)" : "rgba(255,255,255,0.85)"
            ctx.lineWidth = 1.1
            ctx.beginPath()
            ctx.moveTo(-9.5, -12.6)
            ctx.lineTo(9.5, -12.6)
            ctx.stroke()

            // 5. Recessed boxy dark visor screen
            roundedRectPath(ctx, -10.6, -9.6, 21.2, 16.4, 3.2)
            ctx.fillStyle = screenBg
            ctx.fill()
            ctx.strokeStyle = screenBorder
            ctx.lineWidth = 1.0
            ctx.stroke()

            // 5b. Persona-specific micro-details on chassis
            drawChassisDetails(ctx, p, accentCol, bodyBorder)

            // 6. Deadpan expressive face inside visor
            const gx = root.eyeOffsetX * 2.1
            const eyeY = -2.2
            const eyeH = root.isOffline ? 1.4 : Math.max(1.2, 4.2 * root.eyeOpen)

            ctx.fillStyle = eyeColor
            if (root.isOffline) {
                // Sleeping flat dashes
                roundedRectPath(ctx, -6.8, eyeY, 4.2, 1.5, 0.7)
                ctx.fill()
                roundedRectPath(ctx, 2.6, eyeY, 4.2, 1.5, 0.7)
                ctx.fill()
            } else {
                // Serious boxy pixel-ish eyes (▪ ▪)
                const eyTop = eyeY - eyeH / 2
                roundedRectPath(ctx, -6.4 + gx, eyTop, 3.6, eyeH, 1.0)
                ctx.fill()
                roundedRectPath(ctx, 2.8 + gx, eyTop, 3.6, eyeH, 1.0)
                ctx.fill()
            }

            // Shy tiny blush pixels when greeting / hovered
            if (root.blushAlpha > 0.05 && !root.isOffline) {
                ctx.fillStyle = "rgba(235, 125, 145, " + (0.55 * root.blushAlpha).toFixed(2) + ")"
                roundedRectPath(ctx, -8.8 + gx * 0.5, 1.1, 2.8, 1.5, 0.6)
                ctx.fill()
                roundedRectPath(ctx, 6.0 + gx * 0.5, 1.1, 2.8, 1.5, 0.6)
                ctx.fill()
            }

            // Mouth: deadpan straight line normally; tiny goofy open/curved smile when greeting or needs_you
            ctx.strokeStyle = eyeColor
            ctx.lineWidth = 1.45
            ctx.lineCap = "round"
            ctx.beginPath()
            if (root.isOffline) {
                ctx.moveTo(-2.0, 3.0)
                ctx.lineTo(2.0, 3.0)
            } else if (root.greetActive || root.hovered) {
                // Tiny unexpectedly cute smile while keeping deadpan eyes
                ctx.moveTo(-2.6 + gx * 0.4, 2.4)
                ctx.quadraticCurveTo(gx * 0.4, 4.6, 2.6 + gx * 0.4, 2.4)
            } else if (root.isNeedsYou) {
                // Tiny surprised "o" mouth
                ctx.arc(gx * 0.3, 3.0, 1.5, 0, Math.PI * 2)
            } else {
                // Deadpan straight horizontal mouth (一)
                ctx.moveTo(-2.8 + gx * 0.4, 3.1)
                ctx.lineTo(2.8 + gx * 0.4, 3.1)
            }
            ctx.stroke()

            // Tiny industrial power LED on lower-right chin of chassis (tinted by persona)
            ctx.fillStyle = root.isOffline ? String(Theme.inkFaint) : accentCol
            ctx.beginPath()
            ctx.arc(9.8, 9.6, 1.15, 0, Math.PI * 2)
            ctx.fill()

            ctx.restore()
        }
    }

    MouseArea {
        anchors.fill: parent
        enabled: root.interactive
        hoverEnabled: root.interactive
        cursorShape: root.interactive ? Qt.PointingHandCursor : Qt.ArrowCursor
        onEntered: root.hovered = true
        onExited: root.hovered = false
        onClicked: root.poke()
    }
}
