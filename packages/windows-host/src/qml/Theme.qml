pragma Singleton
import QtQuick
import QtCore
import "AgentCatalog.js" as AgentCatalog

QtObject {
    id: theme
    // The same four semantic palettes as the approved design reference.
    property var preferences: Settings {
        category: "Appearance"
        location: typeof orbisAppearanceSettings === "undefined" ? "" : orbisAppearanceSettings
        property string material: "mist"
        property string mode: "system"
    }
    property var systemPalette: SystemPalette { colorGroup: SystemPalette.Active }
    readonly property bool dark: preferences.mode === "dark" || (preferences.mode === "system" && systemPalette.window.hslLightness < 0.5)
    readonly property bool sage: preferences.material === "sage"
    readonly property string themeId: (sage ? "sage-" : "") + (dark ? "dark" : "light")
    readonly property bool motionEnabled: typeof orbisMotionEnabled === "undefined" || orbisMotionEnabled
    function value(light, darkValue, sageLight, sageDark) { return sage ? (dark ? sageDark : sageLight) : (dark ? darkValue : light) }
    readonly property var palettes: {"surface-base":["#e6ebf4","#23262e","#e0e7df","#33393d"],"surface-lift":["#edf1f8","#292d36","#e8eee5","#3a4246"],"surface-top":["#f3f6fb","#2f333d","#f0f5ed","#424b50"],"highlight":["#ffffff","#343946","#f8fbf5","#4a555a"],"shade":["#a6b2c6","#0a0c11","#b2c0b0","#1c2427"],"hairline":["#c9d1de","#3a4150","#c7d1c5","#4a5653"],"scrim":["#2a3344","#05070a","#203626","#0b1214"],"ink":["#232a36","#dde1e9","#2f4235","#eff3f0"],"ink-muted":["#4a5364","#b8c0ce","#4f6153","#bac7c2"],"ink-faint":["#737d90","#858d9c","#6e7f6f","#8e9c97"],"accent":["#2f5287","#afc6e6","#41603f","#a9ddc1"],"accent-soft":["#d0d9e7","#343944","#d3dcd2","#414d4d"],"on-accent":["#ffffff","#16233a","#ffffff","#173322"],"success":["#1a6a4d","#84d6b3","#1a6a4d","#8fddb8"],"warning":["#845000","#f2c26b","#845000","#f2c26b"],"danger":["#ad241c","#ffb4ab","#ad241c","#ffb4ab"],"agent-pi":["#8c3870","#f0a9d3","#8c3870","#f0a9d3"],"agent-codex":["#00655d","#77d6c7","#00655d","#77d6c7"],"agent-deepseek":["#3550cf","#a9bbff","#3550cf","#a9bbff"],"agent-claude":["#9a4521","#f0b48c","#9a4521","#f0b48c"]}
    function colorFor(role, useSage, useDark) { return palettes[role][(useSage ? 2 : 0) + (useDark ? 1 : 0)] }
    function surfaceAt(level) { return level <= 0 ? surfaceBase : level === 1 ? surfaceLift : surfaceTop }
    readonly property color surfaceBase: value("#e6ebf4", "#23262e", "#e0e7df", "#33393d")
    readonly property color surfaceLift: value("#edf1f8", "#292d36", "#e8eee5", "#3a4246")
    readonly property color surfaceTop: value("#f3f6fb", "#2f333d", "#f0f5ed", "#424b50")
    readonly property color highlight: value("#ffffff", "#343946", "#f8fbf5", "#4a555a")
    readonly property color shade: value("#a6b2c6", "#0a0c11", "#b2c0b0", "#1c2427")
    readonly property color hairline: value("#c9d1de", "#3a4150", "#c7d1c5", "#4a5653")
    readonly property color scrim: value("#2a3344", "#05070a", "#203626", "#0b1214")
    readonly property color ink: value("#232a36", "#dde1e9", "#2f4235", "#eff3f0")
    readonly property color inkMuted: value("#4a5364", "#b8c0ce", "#4f6153", "#bac7c2")
    readonly property color inkFaint: value("#737d90", "#858d9c", "#6e7f6f", "#8e9c97")
    readonly property color accent: value("#2f5287", "#afc6e6", "#41603f", "#a9ddc1")
    readonly property color accentSoft: value("#d0d9e7", "#343944", "#d3dcd2", "#414d4d")
    readonly property color success: dark ? (sage ? "#8fddb8" : "#84d6b3") : "#1a6a4d"
    readonly property color warning: dark ? "#f2c26b" : "#845000"
    readonly property color danger: dark ? "#ffb4ab" : "#ad241c"
    readonly property color agentPi: AgentCatalog.brandColor("pi", dark, ink)
    readonly property color agentCodex: AgentCatalog.brandColor("codex", dark, ink)
    readonly property color agentDeepseek: AgentCatalog.brandColor("dsh", dark, ink)
    readonly property color agentClaude: AgentCatalog.brandColor("claude", dark, ink)
    readonly property color agentKimi: AgentCatalog.brandColor("kimiCode", dark, ink)
    readonly property color agentOpenclaw: AgentCatalog.brandColor("openclaw", dark, ink)
    readonly property color agentHermes: AgentCatalog.brandColor("hermes", dark, ink)
    readonly property color agentAgy: AgentCatalog.brandColor("agy", dark, ink)
    readonly property color agentOpencode: AgentCatalog.brandColor("opencode", dark, ink)
    property int customAgentsRevision: 0
    function syncCustomAgents(list) {
        AgentCatalog.updateCustomAgents(list)
        customAgentsRevision += 1
    }
    function agent(kind) {
        void customAgentsRevision
        if (kind === "orbisBot") return accent
        return AgentCatalog.brandColor(kind, dark, ink)
    }
    readonly property real highlightOpacity: dark ? (sage ? 0.7 : 0.8) : (sage ? 0.8 : 0.9)
    readonly property real shadeOpacity: dark ? 0.7 : (sage ? 0.65 : 0.55)
    readonly property int display: 28
    readonly property int title: 20
    readonly property int body: 15
    readonly property int label: 13
    readonly property int caption: 12
    readonly property int radiusXs: 8
    readonly property int radiusSm: 12
    readonly property int radiusMd: 16
    readonly property int radiusLg: 24
    readonly property int radiusXl: 32
    readonly property int touchTarget: 48
    readonly property int fieldHeight: 56
    readonly property int controlHeight: 48
    readonly property int iconMd: 22
    readonly property int iconSm: 18
    readonly property int iconXs: 16
    readonly property int hostSidebar: 232
    readonly property int contentWidth: 880
    readonly property string monoFont: Qt.platform.os === "osx"
        ? "Menlo"
        : Qt.platform.os === "windows"
            ? "Consolas"
            : "DejaVu Sans Mono"
    readonly property int durPress: 80
    readonly property int durRelease: 160
    readonly property int durState: 160
    readonly property int durPanel: 220
    readonly property int durSelection: 260
    readonly property int durCollapse: 260
    readonly property int durExit: 160
    readonly property int durPage: 320
    readonly property int durLoop: 1100
    readonly property int durFadeOut: 90
    readonly property int durFadeIn: 210
    // ADR-0125 (VITALITY-01..05): tactile porcelain & living ink parameters
    readonly property real specularRimOpacity: 0.82
    readonly property real pointerSpotOpacity: 0.11
    readonly property int pointerSpotRadius: 180
    readonly property real auraTintOpacity: 0.18
    readonly property int durOrbitOrganic: 1400
    readonly property int durAura: 2200
    readonly property int durStaggerStep: 18
    readonly property int staggerMaxItems: 6
    readonly property real ceramicGrainOpacity: dark ? 0.022 : 0.018
    readonly property real frostedOpacity: dark ? 0.82 : 0.78
    readonly property url ceramicGrainDataUri: "data:image/png;base64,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"
    function staggerDelayMs(index) {
        if (!motionEnabled || index <= 0) return 0
        return Math.min(Number(index), staggerMaxItems - 1) * durStaggerStep
    }
    // CAPSULE-OPTICAL-01: concentric nested corner radius & Dynamic Island capsule optical compensation
    function concentricRadius(outerRadius, inset, minRadius) {
        var floor = (minRadius !== undefined && minRadius !== null) ? Number(minRadius) : 4
        return Math.max(floor, Math.round(Number(outerRadius) - Number(inset)))
    }
    function capsuleIconPadding(height, glyphSize) {
        var h = Math.max(16, Number(height || 32))
        var d = Number(glyphSize || 16)
        if (d < 12) return Math.max(8, Math.round(h * 0.34))
        return Math.max(6, Math.round((h - d) / 2))
    }
    function capsuleTextPadding(height) {
        var h = Math.max(16, Number(height || 32))
        return Math.max(10, Math.round(h * 0.44))
    }
    function capsuleOpticalShift(height, hasLeadingGlyph, hasTrailingGlyph) {
        if (hasLeadingGlyph === hasTrailingGlyph) return 0
        var shift = Math.max(1, Math.round(Math.max(16, Number(height || 32)) * 0.05))
        return hasLeadingGlyph ? -shift : shift
    }
    function capsuleWidth(height, contentWidth, hasLeadingGlyph, hasTrailingGlyph, leadingGlyphSize, trailingGlyphSize) {
        var h = Math.max(16, Number(height || 32))
        var leftPad = hasLeadingGlyph ? capsuleIconPadding(h, leadingGlyphSize || 16) : capsuleTextPadding(h)
        var rightPad = hasTrailingGlyph ? capsuleIconPadding(h, trailingGlyphSize || 16) : capsuleTextPadding(h)
        return Math.ceil(Number(contentWidth || 0) + leftPad + rightPad)
    }
}
