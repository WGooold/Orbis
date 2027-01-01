#if canImport(UIKit)
import AVFoundation
import os
import SwiftUI
import UIKit

private let stageSceneLogger = Logger(subsystem: "com.orbising.orbis.ios", category: "StageScene")

// MARK: - Shared Stage Core Tactile Porcelain & Frosted Jade Helpers (v1.5 / ADR-0125 / ADR-0139)

/// Single-material Mist Porcelain Light/Dark palette for Stage Core.
func stagePorcelainPalette(_ scheme: ColorScheme) -> OrbisPalette {
    OrbisPalette(scheme, appearance: .mist)
}

private struct StagePorcelainSurfaceShape<S: InsettableShape>: ViewModifier {
    let shape: S
    let palette: OrbisPalette
    let inset: Bool
    let intensity: CGFloat
    let fillColor: Color?

    func body(content: Content) -> some View {
        let fill = fillColor ?? palette.base
        let depth = max(0, min(1, intensity))
        let offset = 3.6 * depth
        let radius = 4.2 * depth

        content.background {
            if inset {
                shape
                    .fill(
                        fill
                            .shadow(.inner(color: palette.shadow.opacity(min(1, palette.shadeOpacity * depth)), radius: radius, x: offset, y: offset))
                            .shadow(.inner(color: palette.light.opacity(min(1, palette.highlightOpacity * depth)), radius: radius, x: -offset, y: -offset))
                    )
                    .overlay {
                        shape.strokeBorder(palette.outline.opacity(palette.dark ? 0.34 : 0.42), lineWidth: 0.6)
                    }
            } else if depth > 0.01 {
                shape
                    .fill(fill)
                    .overlay {
                        shape.strokeBorder(
                            LinearGradient(
                                stops: [
                                    .init(color: palette.light.opacity(VitalityGeometry.specularRimOpacity * palette.highlightOpacity * Double(depth)), location: 0.0),
                                    .init(color: palette.light.opacity(0.18 * palette.highlightOpacity * Double(depth)), location: 0.40),
                                    .init(color: .clear, location: 0.62),
                                    .init(color: palette.shadow.opacity(0.22 * palette.shadeOpacity * Double(depth)), location: 1.0),
                                ],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            ),
                            lineWidth: 0.85
                        )
                    }
                    .shadow(color: palette.shadow.opacity(min(1, palette.shadeOpacity * depth)), radius: radius, x: offset, y: offset)
                    .shadow(color: palette.light.opacity(min(1, palette.highlightOpacity * depth)), radius: radius, x: -offset, y: -offset)
            } else {
                shape
                    .fill(fill)
                    .overlay {
                        shape.strokeBorder(palette.outline.opacity(0.75), lineWidth: 0.8)
                    }
            }
        }
    }
}

private struct StageFrostedFloaterShape<S: InsettableShape>: ViewModifier {
    let shape: S
    let palette: OrbisPalette
    let shadowScale: CGFloat

    func body(content: Content) -> some View {
        let fillAlpha = palette.dark ? VitalityGeometry.frostedDarkOpacity : VitalityGeometry.frostedLightOpacity
        content.background {
            shape
                .fill(.ultraThinMaterial)
                .overlay { shape.fill(palette.top.opacity(fillAlpha)) }
                .overlay {
                    shape.strokeBorder(
                        LinearGradient(
                            stops: [
                                .init(color: palette.light.opacity(palette.dark ? 0.48 : 0.78), location: 0.0),
                                .init(color: palette.outline.opacity(0.42), location: 0.52),
                                .init(color: palette.shadow.opacity(palette.dark ? 0.32 : 0.20), location: 1.0),
                            ],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        ),
                        lineWidth: 0.9
                    )
                }
                .shadow(
                    color: palette.scrim.opacity((palette.dark ? 0.48 : 0.20) * Double(shadowScale)),
                    radius: 14 * shadowScale,
                    x: 0,
                    y: 6 * shadowScale
                )
        }
    }
}

struct StagePorcelainButtonStyle<S: InsettableShape>: ButtonStyle {
    @Environment(\.orbisReduceMotion) private var reduced
    @Environment(\.isEnabled) private var enabled
    let shape: S
    let palette: OrbisPalette
    var selected: Bool = false
    var intensity: CGFloat = 0.45
    var fillColor: Color? = nil

    func makeBody(configuration: Configuration) -> some View {
        let depressed = enabled && (selected || configuration.isPressed)
        configuration.label
            .scaleEffect(enabled && configuration.isPressed ? 0.94 : 1.0)
            .opacity(enabled && configuration.isPressed ? 0.84 : 1.0)
            .modifier(
                StagePorcelainSurfaceShape(
                    shape: shape,
                    palette: palette,
                    inset: depressed,
                    intensity: enabled ? intensity : 0,
                    fillColor: fillColor
                )
            )
            .contentShape(shape)
            .animation(
                reduced ? nil : (configuration.isPressed ? InteractionMotion.glyphPress : InteractionMotion.glyphRelease),
                value: configuration.isPressed
            )
            .animation(reduced ? nil : InteractionMotion.selection, value: selected)
    }
}

struct StageRecessedGrip: View {
    let palette: OrbisPalette
    var width: CGFloat = 36
    var height: CGFloat = 5
    var emphasized: Bool = false

    var body: some View {
        Capsule()
            .fill(
                (emphasized ? palette.accent.opacity(palette.dark ? 0.36 : 0.24) : palette.base)
                    .shadow(.inner(color: palette.shadow.opacity(palette.shadeOpacity), radius: 2.0, x: 1.2, y: 1.4))
                    .shadow(.inner(color: palette.light.opacity(palette.highlightOpacity), radius: 1.8, x: -1.2, y: -1.2))
            )
            .overlay(
                Capsule()
                    .strokeBorder(
                        emphasized ? palette.accent.opacity(0.55) : palette.outline.opacity(0.45),
                        lineWidth: 0.6
                    )
            )
            .frame(width: width, height: height)
    }
}

extension View {
    func stagePorcelainSurface<S: InsettableShape>(
        _ shape: S,
        palette: OrbisPalette,
        inset: Bool = false,
        intensity: CGFloat = 0.55,
        fillColor: Color? = nil
    ) -> some View {
        modifier(
            StagePorcelainSurfaceShape(
                shape: shape,
                palette: palette,
                inset: inset,
                intensity: intensity,
                fillColor: fillColor
            )
        )
    }

    func stageFrostedCapsule(palette: OrbisPalette, shadowScale: CGFloat = 0.85) -> some View {
        modifier(StageFrostedFloaterShape(shape: Capsule(), palette: palette, shadowScale: shadowScale))
    }

    func stageFrostedRounded(radius: CGFloat, palette: OrbisPalette, shadowScale: CGFloat = 0.85) -> some View {
        modifier(
            StageFrostedFloaterShape(
                shape: RoundedRectangle(cornerRadius: radius, style: .continuous),
                palette: palette,
                shadowScale: shadowScale
            )
        )
    }
}

/// Tactile Porcelain & Frosted Jade Stage Core workspace (ADR-0139 / ADR-0125 / Design System v1.5):
/// - Single-material Mist Porcelain Light/Dark bed, zero fake window chrome, zero explanatory copy.
/// - Portrait: porcelain-framed 1:1 canvas + Frosted Jade floating bar with 3-detent pull-up launcher.
/// - Landscape: full-bleed porcelain-framed canvas + compact Frosted Jade right vertical rail (hideable).
/// - Zero-reflow local keyboard avoidance: `viewportPoints` always reports full canvas without
///   subtracting soft keyboard height, while `imePanY` shifts the video & touch matrix locally.
struct StageWorkspaceView: View {
    @ObservedObject var store: OrbisStore
    @ObservedObject var desktop: RemoteDesktopController
    let isForegroundVisible: Bool
    let fileInputMenuItems: () -> [OrbisMenuItem]
    var supportsSharedWorkspace: Bool = false
    var sharedWorkspaceOpen: Bool = false
    var onOpenSharedWorkspace: (() -> Void)? = nil
    var onOpenBarcodeScanner: (() -> Void)? = nil
    var onOpenSignaturePad: (() -> Void)? = nil
    var onScanScreenQr: (() -> Void)? = nil
    let voiceActive: Bool
    let voiceLiveText: String
    let voiceHoldCancelArmed: Bool
    let voiceFinalizing: Bool
    let onVoicePressStart: (RemoteDesktopVoiceAnchor) -> Void
    let onVoicePressDrag: (CGFloat, CGFloat, RemoteDesktopVoiceAnchor) -> Void
    let onVoicePressRelease: (CGFloat, CGFloat, RemoteDesktopVoiceAnchor) -> Void
    let onVoicePressCancel: () -> Void
    var onVoiceToggleHandsFree: (() -> Void)? = nil
    let onSwitchToChat: () -> Void
    let onDisconnect: () -> Void

    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisReduceMotion) private var reduced
    @Environment(\.displayScale) private var displayScale
    @Environment(\.scenePhase) private var scenePhase
    @ObservedObject private var stageOverlay = StageOverlayPresentation.shared
    @State private var hostingSceneEpoch: Int = 0
    @State private var zoomScale: CGFloat = 1.0
    @State private var resetZoomToken: Int = 0
    @State private var toggleOverviewToken: Int = 0
    @State private var wideViewportIndicator: RemoteDesktopInputGeometry.StageWideViewportIndicator? = nil
    @State private var widePillVisible: Bool = false
    @State private var widePillHideTask: Task<Void, Never>? = nil
    @State private var launcherState: StageLauncherPresentation = .closed
    @State private var openFullLauncherInDockEdit = false
    @State private var dockCustomState: StageDockCustomState = StageDockCustomState()
    @State private var pullDragOffset: CGFloat = 0
    @State private var isPullingBottomBar = false
    @State private var activeSheetDragHeightPt: CGFloat? = nil
    @State private var dragDetentZone: StageLauncherPresentation = .closed
    private enum StageCustomInputPanel: String, Equatable {
        case pcKeyboard
        case shortcuts
    }

    @State private var keyboardFocused = false
    @State private var manualKeyboardOpen = false
    @State private var keyboardVisibleHeight: CGFloat = 0
    @State private var customInputPanel: StageCustomInputPanel? = nil
    @State private var lastManualInputPanel: StageCustomInputPanel? = nil
    @State private var stagePcSymbolLayer = false
    @State private var customDrawerHeightPt: CGFloat = 0
    @State private var composingPreview = ""
    @State private var landscapeRailHidden = false
    @State private var moreSheetOpen = false
    @State private var menuSheetOpen = false
    @State private var canvasViewportSize: CGSize = .zero
    @State private var canvasBottomChromeInset: CGFloat = 0
    @State private var mouseCapsuleOffset: CGSize = .zero
    @State private var mouseCapsuleDragBase: CGSize = .zero
    @State private var radialDwellTask: Task<Void, Never>? = nil
    @State private var radialDwellLatched = false
    @State private var radialDwellAnchorPt: CGPoint = .zero
    @State private var localActionToast: String? = nil
    @State private var localActionToastTask: Task<Void, Never>? = nil
    @State private var hostingWindowBox = StageHostingWindowWeakBox()
    @State private var systemVerticalBarEdge: StageRailHorizontalEdge? = nil
    @State private var tabletopDeckCollapsed = false
    @State private var manualHalfScreenDeck = false
    @State private var cDeckMode: StageCDeckMode = .keyboard
    @State private var pluginSplitConsoleCollapsed = false
    @State private var pluginMiniPodCollapsed = false
    @State private var pluginPodOffset: CGSize = .zero
    @State private var pluginPodDragBase: CGSize = .zero
    @State private var pluginSheetOpen = false
    @State private var lastAutoFocusedPluginId: String? = nil
    @State private var isLargeFormatContainer = false
    @State private var isSystemVerticalToolbarChrome = false
    @State private var canToggleHalfScreenDeckState = false
    @State private var containerHeightState: CGFloat = 669
    @State private var radialFanOpen = false
    @State private var radialAnchorPt: CGPoint = .zero
    @State private var radialEverEngaged = false
    @State private var radialRailEdge: StageRailHorizontalEdge = .trailing
    @State private var radialIsHorizontalRail = false
    @State private var radialHit = StageRadialFanHit(
        action: nil,
        inDeadZone: true,
        isOutside: false,
        distancePt: 0,
        angleDeg: 0
    )

    private var palette: OrbisPalette {
        stagePorcelainPalette(scheme)
    }

    private var isMacHost: Bool {
        (desktop.stateSnapshot?.platform ?? "darwin") == "darwin"
    }

    private var platform: String {
        desktop.stateSnapshot?.platform ?? "darwin"
    }

    private var hostIdentityKey: String {
        store.selectedHost?.hostId ?? "default"
    }

    private var keyboardActive: Bool {
        keyboardFocused || keyboardVisibleHeight > 1 || customInputPanel != nil
    }

    private var effectiveKeyboardBottomOverlap: CGFloat {
        guard let panel = customInputPanel else { return keyboardVisibleHeight }
        let compact = containerHeightState < 450
        let fallbackH: CGFloat = (panel == .shortcuts) ? (compact ? 148 : 178) : (compact ? 204 : 268)
        let customH: CGFloat = customDrawerHeightPt > 1 ? customDrawerHeightPt : fallbackH
        return max(keyboardVisibleHeight, customH)
    }

    private func closeAllStageInputPanels() {
        customInputPanel = nil
        customDrawerHeightPt = 0
        manualKeyboardOpen = false
        keyboardFocused = false
        composingPreview = ""
    }

    private func toggleManualStageKeyboard() {
        if keyboardActive {
            closeAllStageInputPanels()
        } else {
            manualKeyboardOpen = true
            if let preferred = lastManualInputPanel {
                customInputPanel = preferred
                keyboardFocused = false
            } else {
                customInputPanel = nil
                keyboardFocused = true
            }
        }
    }

    private func switchStageToCustomPanel(_ panel: StageCustomInputPanel) {
        lastManualInputPanel = panel
        manualKeyboardOpen = true
        customInputPanel = panel
        composingPreview = ""
        keyboardFocused = false
    }

    private func switchStageToSystemIme() {
        lastManualInputPanel = nil
        manualKeyboardOpen = true
        customInputPanel = nil
        customDrawerHeightPt = 0
        keyboardFocused = true
    }

    private var ownsActiveStageViewport: Bool {
        let _ = hostingSceneEpoch
        guard isForegroundVisible, scenePhase == .active else { return false }
        guard let window = hostingWindowBox.probeView?.window,
              let windowScene = window.windowScene else {
            return true
        }
        guard windowScene.activationState == .foregroundActive else { return false }
        if let activeId = stageOverlay.activeSceneId {
            return activeId == ObjectIdentifier(windowScene)
        }
        return true
    }

    private var activeImePanY: CGFloat {
        guard keyboardActive else { return 0 }
        let focusNormY = desktop.stageTextFocus.caretNormRect?.centerNormY ?? desktop.stageLastTapNormY
        let overlap = effectiveKeyboardBottomOverlap
        let effectiveKeyboardOverlap = max(0, overlap - canvasBottomChromeInset)
        guard effectiveKeyboardOverlap > 1 else { return 0 }
        let extraTopStripH: CGFloat = (customInputPanel == nil && keyboardVisibleHeight > 0) ? 44 : 0
        return computeStageImePanY(
            canvasHeight: canvasViewportSize.height,
            keyboardHeight: effectiveKeyboardOverlap,
            keyRowHeight: extraTopStripH,
            focusNormY: focusNormY,
            breathingMargin: 88.0
        )
    }

    private var activeToastMessage: String? {
        if let local = localActionToast, !local.isEmpty { return local }
        if let notice = desktop.stageNotice, !notice.isEmpty { return notice }
        if let clip = desktop.clipboardFeedback, !clip.isEmpty { return clip }
        if let err = desktop.statusError, !err.isEmpty { return err }
        return nil
    }

    private func showLocalStageToast(_ text: String) {
        localActionToastTask?.cancel()
        localActionToast = text
        localActionToastTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            localActionToast = nil
        }
    }

    private func scheduleRadialLatchDwell(for action: StageRadialFanAction?) {
        radialDwellTask?.cancel()
        radialDwellTask = nil
        radialDwellLatched = false
        guard let action, action.mouseSwitchButton != nil else { return }
        radialDwellTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(Int(stageRadialLatchDwellSec * 1000)))
            guard !Task.isCancelled, radialFanOpen, radialHit.action == action else { return }
            radialDwellLatched = true
            OrbisHaptics.commit()
        }
    }

    private func cancelRadialLatchDwell() {
        radialDwellTask?.cancel()
        radialDwellTask = nil
        radialDwellLatched = false
    }

    private func triggerRadialFanAction(_ action: StageRadialFanAction, latchByDwell: Bool = false) {
        guard desktop.controlEnabled else { return }
        let primaryMod = desktop.primaryShortcutModifier
        switch action {
        case .undo:
            OrbisHaptics.selectionChanged()
            desktop.sendKeyPress("z", explicitModifiers: [primaryMod])
            showLocalStageToast(L10n.tr("已发送撤销"))
        case .copySync:
            OrbisHaptics.selectionChanged()
            _ = desktop.copySelectionAndSyncClipboard()
        case .paste:
            OrbisHaptics.selectionChanged()
            desktop.sendKeyPress("v", explicitModifiers: [primaryMod])
            showLocalStageToast(L10n.tr("已发送粘贴"))
        case .pasteFromPhone:
            OrbisHaptics.commit()
            _ = desktop.writeHostClipboardFromSystemAndPaste()
        case .rightClick, .middleClick:
            let button: RemoteDesktopMouseButton = (action == .middleClick) ? .middle : .right
            if latchByDwell {
                OrbisHaptics.commit()
                desktop.openStageMouseCapsule(arming: button, latching: true)
                showLocalStageToast(L10n.tr(button == .middle ? "中键已锁定" : "右键已锁定"))
            } else if desktop.pointerMode == .trackpad {
                OrbisHaptics.selectionChanged()
                desktop.sendTrackpadClick(button: button.wireName)
                showLocalStageToast(L10n.tr(button == .middle ? "已发送中键" : "已发送右键"))
            } else {
                OrbisHaptics.selectionChanged()
                let wasLatched = desktop.mouseSwitchState.isLatched(button)
                let armed = desktop.armStageOneShotMouseButton(button)
                if wasLatched {
                    showLocalStageToast(L10n.tr("已解除鼠键锁定"))
                } else if armed != nil {
                    showLocalStageToast(L10n.tr(button == .middle ? "点画面任意处触发中键" : "点画面任意处触发右键"))
                }
            }
        }
    }

    var body: some View {
        let p = palette

        ZStack {
            p.base.ignoresSafeArea(.all)

            StageHostingWindowProbe(
                box: hostingWindowBox,
                onSceneStateChanged: {
                    hostingSceneEpoch &+= 1
                }
            )
                .frame(width: 0, height: 0)
                .allowsHitTesting(false)
                .accessibilityHidden(true)

            // Outer safe-area probe captures true system safeAreaInsets (including iOS 27.1 vertical bars)
            // while inner full-container GeometryReader operates in unified (0..W, 0..H) window coordinates
            // alongside `ReservedRegion` occlusion & fold division frames.
            GeometryReader { safeProbe in
                let rawSafeInsets = StageSafeEdgeInsets(
                    top: safeProbe.safeAreaInsets.top,
                    leading: safeProbe.safeAreaInsets.leading,
                    bottom: safeProbe.safeAreaInsets.bottom,
                    trailing: safeProbe.safeAreaInsets.trailing
                )

                GeometryReader { geo in
                    let reserved = stageQueryReservedRegionFrames(in: geo)
                    let layout = resolveStageAdaptiveLayout(
                        containerSize: geo.size,
                        safeInsets: rawSafeInsets,
                        occlusionFrames: reserved.occlusions,
                        divisionFrames: reserved.divisions,
                        systemVerticalBarEdge: systemVerticalBarEdge,
                        tabletopDeckCollapsed: tabletopDeckCollapsed,
                        manualHalfScreenDeck: manualHalfScreenDeck
                    )
                    let effSafe = layout.effectiveSafeInsets
                    let isRailChrome: Bool = {
                        if case .verticalRail = layout.chromeMode { return true }
                        return false
                    }()
                    let isSystemVerticalToolbar: Bool = {
                        if case .systemVerticalToolbar = layout.chromeMode { return true }
                        return false
                    }()
                    let activeRailEdge: StageRailHorizontalEdge = {
                        switch layout.chromeMode {
                        case .verticalRail(let edge), .systemVerticalToolbar(let edge):
                            return edge
                        default:
                            return .trailing
                        }
                    }()
                    let isTabletopMode = layout.chromeMode == .tabletopDeck
                    let hasHorizontalFold: Bool = {
                        if case .horizontal = layout.foldDivision { return true }
                        return false
                    }()
                    let bottomChromeInset: CGFloat = {
                        switch layout.chromeMode {
                        case .tabletopDeck:
                            if case .horizontal(let divRect) = layout.foldDivision {
                                return max(0, geo.size.height - divRect.minY)
                            }
                            let bottomPad = max(6, effSafe.bottom > 0 ? effSafe.bottom : 8)
                            let usableVert = max(260, geo.size.height - max(3, effSafe.top + 2) - bottomPad)
                            return bottomPad + computeStageFlatCDeckHeightPt(usableHeightPt: usableVert) + 8
                        case .bottomBar:
                            return effSafe.bottom + 54
                        case .verticalRail, .systemVerticalToolbar:
                            return layout.canvasBottomPadPt
                        }
                    }()
                    let bedCorner: CGFloat = (isRailChrome || isSystemVerticalToolbar || isTabletopMode) ? 10 : 12
                    let dockAppsCount = stageDockApps(from: desktop.stageLauncherApps, custom: dockCustomState).count
                    let hasLauncherWindows = !desktop.stageLauncherWindows.isEmpty
                    let showLauncherDock = dockAppsCount > 0 || !desktop.stageLauncherApps.isEmpty
                    let launcherPeekPt = computeStageLauncherPeekHeightPt(
                        hasWindows: hasLauncherWindows,
                        showDock: showLauncherDock,
                        isWideCard: layout.launcherWindowCardWidthPt >= 160,
                        bottomSafeInsetPt: effSafe.bottom
                    )
                    let launcherFullTargetPt = layout.launcherMaxFullHeightPt
                    let launcherPeekTargetPt = max(
                        min(200, launcherFullTargetPt),
                        min(launcherFullTargetPt * 0.68, launcherPeekPt)
                    )
                    let liveLauncherHeightPt: CGFloat = {
                        if isPullingBottomBar {
                            return clampStageSheetHeight(
                                unclampedHeightPt: max(0, -pullDragOffset),
                                fullPt: launcherFullTargetPt
                            )
                        }
                        if let draggingH = activeSheetDragHeightPt {
                            return draggingH
                        }
                        switch launcherState {
                        case .closed:
                            return 0
                        case .quickPeek:
                            return launcherPeekTargetPt
                        case .full:
                            return launcherFullTargetPt
                        }
                    }()
                    let livePeekFraction = launcherPeekTargetPt > 1
                        ? min(1, max(0, liveLauncherHeightPt / launcherPeekTargetPt))
                        : 0

                    let railWidthReserve: CGFloat = (!landscapeRailHidden && isRailChrome && !layout.railTuckedInSafeGutter)
                        ? (layout.railCompact ? 50 : 54)
                        : 0
                    let canvasLeadPad: CGFloat = {
                        if isRailChrome && activeRailEdge == .leading && (railWidthReserve > 0 || layout.railTuckedInSafeGutter) {
                            return max(6, effSafe.leading + 4) + railWidthReserve
                        }
                        return effSafe.leading > 0 ? effSafe.leading + 2 : 2
                    }()
                    let canvasTrailPad: CGFloat = {
                        if isRailChrome && activeRailEdge == .trailing && (railWidthReserve > 0 || layout.railTuckedInSafeGutter) {
                            return max(6, effSafe.trailing + 4) + railWidthReserve
                        }
                        return effSafe.trailing > 0 ? effSafe.trailing + 2 : 2
                    }()
                    let canvasTopPad = layout.canvasTopPadPt
                    let canvasBottomPad = layout.canvasBottomPadPt

                    ZStack {
                        p.base

                        StageDirectImeProxy(
                            isFocused: Binding(
                                get: { ownsActiveStageViewport && customInputPanel == nil && keyboardFocused && desktop.controlEnabled && launcherState == .closed },
                                set: { next in
                                    keyboardFocused = next
                                    if !next {
                                        if customInputPanel == nil {
                                            manualKeyboardOpen = false
                                        }
                                        composingPreview = ""
                                    }
                                }
                            ),
                            resetToken: desktop.stageTextResetToken,
                            isSecureTextTarget: desktop.stageTextFocus.secure,
                            shouldInterceptCommandModifiers: {
                                desktop.stickyModifiers.hasNonShiftArmed
                            },
                            shouldInterceptCommittedScalar: { scalar in
                                remoteDesktopShouldInterceptImeScalar(scalar, stickyModifiers: desktop.stickyModifiers)
                            },
                            onCommitDelta: { delta in
                                desktop.sendStageTextCommit(text: delta.text, backspacesBefore: delta.backspacesBefore)
                            },
                            onPressCommandChar: { ch in
                                desktop.sendKeyPress(ch)
                            },
                            onBackspace: {
                                desktop.sendKeyPress("Backspace")
                            },
                            onPressKey: { key in
                                desktop.sendKeyPress(key)
                            },
                            onComposingChanged: { preview in
                                composingPreview = preview
                            }
                        )
                        .frame(width: 1, height: 1)
                        .opacity(0.01)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)

                        if isTabletopMode {
                            let deckBottomPad = max(6, effSafe.bottom > 0 ? effSafe.bottom : 8)
                            let tabletopSplit: (topPaneHeight: CGFloat, seamHeight: CGFloat, physicalFold: Bool) = {
                                if case .horizontal(let divRect) = layout.foldDivision {
                                    return (
                                        max(120, divRect.minY - canvasTopPad - 3),
                                        max(8, divRect.height),
                                        true
                                    )
                                }
                                let usableVert = max(260, geo.size.height - canvasTopPad - deckBottomPad)
                                let seamH: CGFloat = 8
                                let deckH = computeStageFlatCDeckHeightPt(usableHeightPt: usableVert)
                                return (
                                    max(120, usableVert - deckH - seamH),
                                    seamH,
                                    false
                                )
                            }()
                            VStack(spacing: 0) {
                                stageFramedCanvasBed(
                                    p: p,
                                    bedCorner: bedCorner,
                                    forceShowCursor: true
                                )
                                .frame(maxWidth: .infinity)
                                .frame(height: tabletopSplit.topPaneHeight)
                                .padding(.top, canvasTopPad)
                                .padding(.leading, canvasLeadPad)
                                .padding(.trailing, canvasTrailPad)
                                .padding(.bottom, tabletopSplit.physicalFold ? 3 : 0)

                                if tabletopSplit.physicalFold {
                                    // Physical folding crease gutter (`ReservedRegion.division`) — zero UI crosses the bend
                                    Color.clear
                                        .frame(height: tabletopSplit.seamHeight)
                                        .accessibilityIdentifier("stage-fold-division-gutter")
                                } else {
                                    ZStack {
                                        Color.clear
                                        StageRecessedGrip(palette: p, width: 42, height: 3.5, emphasized: false)
                                    }
                                    .frame(height: tabletopSplit.seamHeight)
                                    .accessibilityIdentifier("stage-halfscreen-deck-seam")
                                }

                                StageTabletopControlDeckView(
                                    palette: p,
                                    desktop: desktop,
                                    platform: platform,
                                    isMacHost: isMacHost,
                                    cDeckMode: $cDeckMode,
                                    viewportSize: geo.size,
                                    canvasSize: canvasViewportSize,
                                    menuSheetOpen: menuSheetOpen,
                                    moreSheetOpen: moreSheetOpen,
                                    keyboardActive: keyboardActive,
                                    supportsSharedWorkspace: supportsSharedWorkspace && onOpenSharedWorkspace != nil,
                                    sharedWorkspaceOpen: sharedWorkspaceOpen,
                                    fileInputMenuItems: fileInputMenuItems,
                                    onOpenLauncher: {
                                        OrbisHaptics.selectionChanged()
                                        withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                                            launcherState = .quickPeek
                                        }
                                    },
                                    onOpenMenu: {
                                        OrbisHaptics.selectionChanged()
                                        closeAllStageInputPanels()
                                        activeSheetDragHeightPt = nil
                                        launcherState = .closed
                                        desktop.requestStageMenuList()
                                        menuSheetOpen = true
                                    },
                                    onToggleSystemIme: {
                                        OrbisHaptics.selectionChanged()
                                        withAnimation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90)) {
                                            if keyboardFocused || keyboardVisibleHeight > 1 {
                                                closeAllStageInputPanels()
                                            } else {
                                                customInputPanel = nil
                                                manualKeyboardOpen = true
                                                keyboardFocused = true
                                            }
                                        }
                                    },
                                    keyboardButton: {
                                        stageKeyboardRadialButton(
                                            p: p,
                                            size: 32,
                                            isLandscape: false,
                                            railEdge: .trailing,
                                            viewportSize: geo.size
                                        )
                                        .accessibilityIdentifier("stage-tabletop-keyboard")
                                    },
                                    voiceButton: {
                                        stageVoiceHoldButton(anchor: .bottomDock, size: 32)
                                            .accessibilityIdentifier("stage-tabletop-voice")
                                    },
                                    virtualMicButton: {
                                        if desktop.micEnabled {
                                            stageVirtualMicActiveButton(p: p, size: 32)
                                        }
                                    },
                                    onOpenSharedWorkspace: {
                                        closeAllStageInputPanels()
                                        moreSheetOpen = false
                                        menuSheetOpen = false
                                        onOpenSharedWorkspace?()
                                    },
                                    onExpandFullscreen: {
                                        OrbisHaptics.selectionChanged()
                                        withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                                            manualHalfScreenDeck = false
                                            if hasHorizontalFold {
                                                tabletopDeckCollapsed = true
                                            }
                                        }
                                    },
                                    onOpenMore: {
                                        OrbisHaptics.selectionChanged()
                                        closeAllStageInputPanels()
                                        activeSheetDragHeightPt = nil
                                        launcherState = .closed
                                        moreSheetOpen = true
                                    },
                                    onShowToast: { msg in
                                        showLocalStageToast(msg)
                                    }
                                )
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                                .padding(.leading, max(8, effSafe.leading + 6))
                                .padding(.trailing, max(8, effSafe.trailing + 6))
                                .padding(.bottom, deckBottomPad)
                            }
                        } else {
                            VStack(spacing: 0) {
                                stageFramedCanvasBed(
                                    p: p,
                                    bedCorner: bedCorner,
                                    forceShowCursor: desktop.mouseSwitchState.capsuleVisible
                                )
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                                .padding(.leading, canvasLeadPad)
                                .padding(.trailing, canvasTrailPad)
                                .padding(.top, canvasTopPad)
                                .padding(.bottom, canvasBottomPad)

                                if let pluginSurface = desktop.stagePluginSurface,
                                   layout.chromeMode == .bottomBar,
                                   !pluginSplitConsoleCollapsed,
                                   !keyboardActive,
                                   launcherState == .closed {
                                    let maxConsoleH = min(
                                        236,
                                        max(216, (geo.size.height - effSafe.top - effSafe.bottom) * 0.34)
                                    )
                                    StagePluginSplitConsolePanel(
                                        palette: p,
                                        desktop: desktop,
                                        surface: pluginSurface,
                                        maxHeight: maxConsoleH,
                                        onCollapse: {
                                            withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                                                pluginSplitConsoleCollapsed = true
                                            }
                                        }
                                    )
                                    .padding(.leading, layout.compactBottomBar ? max(8, effSafe.leading + 6) : max(12, effSafe.leading + 10))
                                    .padding(.trailing, layout.compactBottomBar ? max(8, effSafe.trailing + 6) : max(12, effSafe.trailing + 10))
                                    .padding(.top, 4)
                                    .padding(.bottom, 2)
                                    .transition(.move(edge: .bottom).combined(with: .opacity))
                                }

                                if layout.chromeMode == .bottomBar {
                                    let barFade = max(0, min(1, 1.0 - Double(livePeekFraction) * 1.45))
                                    let barLift = -min(18, liveLauncherHeightPt * 0.14)
                                    portraitBottomBar(
                                        p: p,
                                        viewportSize: geo.size,
                                        peekTargetPt: launcherPeekTargetPt,
                                        fullTargetPt: launcherFullTargetPt,
                                        compact: layout.compactBottomBar,
                                        maxBarWidthPt: layout.bottomBarMaxWidthPt,
                                        showPointerToggle: layout.showBottomBarPointerToggle,
                                        showHalfScreenToggle: layout.canToggleHalfScreenDeck,
                                        barFade: keyboardActive ? 0 : barFade,
                                        barLiftPt: barLift
                                    )
                                    .padding(.leading, layout.compactBottomBar ? max(8, effSafe.leading + 6) : max(12, effSafe.leading + 10))
                                    .padding(.trailing, layout.compactBottomBar ? max(8, effSafe.trailing + 6) : max(12, effSafe.trailing + 10))
                                    .padding(.top, 2)
                                    .padding(.bottom, max(4, effSafe.bottom > 0 ? effSafe.bottom - 4 : 6))
                                    .offset(y: keyboardActive ? 14 : 0)
                                    .scaleEffect(keyboardActive ? 0.96 : 1.0)
                                    .animation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90), value: keyboardActive)
                                    .allowsHitTesting(!keyboardActive && launcherState == .closed)
                                    .accessibilityHidden(keyboardActive || launcherState != .closed)
                                }
                            }
                        }

                        if isRailChrome && !keyboardActive && launcherState == .closed {
                            landscapeRightRailOverlay(
                                p: p,
                                railEdge: activeRailEdge,
                                compact: layout.railCompact,
                                tuckedInSafeGutter: layout.railTuckedInSafeGutter,
                                topInsetPt: layout.railTopInsetPt,
                                bottomInsetPt: layout.railBottomInsetPt,
                                maxRailHeightPt: layout.availableRailHeightPt,
                                safeInsets: effSafe,
                                viewportSize: geo.size,
                                showHalfScreenToggle: layout.canToggleHalfScreenDeck
                            )
                            .transition(
                                .move(edge: activeRailEdge == .leading ? .leading : .trailing)
                                    .combined(with: .opacity)
                            )
                        }

                        // 1-tap restore chip when user expanded fullscreen while iPhone Duo is still Partially Open
                        if hasHorizontalFold && tabletopDeckCollapsed && !keyboardActive && launcherState == .closed {
                            VStack {
                                HStack {
                                    Spacer()
                                    Button {
                                        OrbisHaptics.selectionChanged()
                                        withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                                            tabletopDeckCollapsed = false
                                        }
                                    } label: {
                                        HStack(spacing: 5) {
                                            Image(systemName: "laptopcomputer")
                                                .font(.system(size: 11.5, weight: .semibold))
                                                .foregroundStyle(p.accent)
                                            Text(L10n.tr("折痕操控台"))
                                                .font(.orbisCaption(.semibold))
                                                .foregroundStyle(p.text)
                                        }
                                        .padding(.horizontal, 11)
                                        .padding(.vertical, 6)
                                        .stageFrostedCapsule(palette: p, shadowScale: 0.6)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityIdentifier("stage-restore-tabletop-pill")
                                    .padding(.trailing, canvasTrailPad + 8)
                                    .padding(.top, canvasTopPad + 8)
                                }
                                Spacer()
                            }
                        }

                        let overlayCenterX = layout.primaryOverlayFrame.midX
                        let overlayShiftX = overlayCenterX - geo.size.width * 0.5

                        // Floating Mist Porcelain Stage Plugin Mini Pod (collapsed split console or landscape rail mode)
                        if let pluginSurface = desktop.stagePluginSurface,
                           launcherState == .closed,
                           !keyboardActive,
                           !isTabletopMode,
                           (pluginSplitConsoleCollapsed || layout.chromeMode != .bottomBar) {
                            let maxDx = max(24, layout.primaryOverlayFrame.width * 0.5 - 120)
                            let maxDy = max(24, layout.primaryOverlayFrame.height - canvasTopPad - 96)
                            let clampedDx = min(maxDx, max(-maxDx, pluginPodOffset.width))
                            let clampedDy = min(maxDy, max(-maxDy, pluginPodOffset.height))
                            VStack {
                                Spacer()
                                StagePluginMiniPod(
                                    palette: p,
                                    desktop: desktop,
                                    surface: pluginSurface,
                                    collapsed: $pluginMiniPodCollapsed,
                                    onExpandConsole: {
                                        withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                                            if layout.chromeMode == .bottomBar {
                                                pluginSplitConsoleCollapsed = false
                                            } else if layout.canToggleHalfScreenDeck {
                                                cDeckMode = .plugin
                                                tabletopDeckCollapsed = false
                                                manualHalfScreenDeck = true
                                            } else {
                                                pluginSheetOpen = true
                                            }
                                        }
                                    },
                                    onDragChanged: { translation in
                                        pluginPodOffset = CGSize(
                                            width: pluginPodDragBase.width + translation.width,
                                            height: pluginPodDragBase.height + translation.height
                                        )
                                    },
                                    onDragEnded: {
                                        pluginPodOffset = CGSize(width: clampedDx, height: clampedDy)
                                        pluginPodDragBase = pluginPodOffset
                                    }
                                )
                                .padding(.bottom, layout.chromeMode == .bottomBar ? (effSafe.bottom + 62) : max(14, effSafe.bottom + 10))
                                .offset(x: overlayShiftX + clampedDx, y: clampedDy)
                            }
                            .transition(.opacity.combined(with: .scale(scale: 0.94)))
                        }

                        // Draggable Tactile Porcelain Mouse Microswitch & Wheel Capsule (`[左键 | 中键↕ | 右键 | 滚轮 | ✕]`)
                        if desktop.mouseSwitchState.capsuleVisible, desktop.controlEnabled, launcherState == .closed {
                            let maxDx = max(24, layout.primaryOverlayFrame.width * 0.5 - 140)
                            let maxDy = max(24, layout.primaryOverlayFrame.height - canvasTopPad - 96)
                            let clampedDx = min(maxDx, max(-maxDx, mouseCapsuleOffset.width))
                            let clampedDy = min(maxDy, max(0, mouseCapsuleOffset.height))
                            VStack {
                                StageMouseMicroswitchCapsule(
                                    palette: p,
                                    desktop: desktop,
                                    isMacHost: isMacHost,
                                    onDragChanged: { translation in
                                        mouseCapsuleOffset = CGSize(
                                            width: mouseCapsuleDragBase.width + translation.width,
                                            height: mouseCapsuleDragBase.height + translation.height
                                        )
                                    },
                                    onDragEnded: {
                                        mouseCapsuleOffset = CGSize(width: clampedDx, height: clampedDy)
                                        mouseCapsuleDragBase = mouseCapsuleOffset
                                    },
                                    onShowToast: { msg in
                                        showLocalStageToast(msg)
                                    }
                                )
                                .padding(.top, canvasTopPad + 10)
                                .offset(x: overlayShiftX + clampedDx, y: clampedDy)
                                Spacer()
                            }
                            .accessibilityIdentifier("stage-armed-mouse-pill")
                        }

                        // Minimal center-screen live voice draft over Frosted Jade pill for Light & Dark legibility
                        if voiceActive {
                            let draftText: String = {
                                if voiceHoldCancelArmed { return L10n.tr("松手取消") }
                                if !voiceLiveText.isEmpty { return voiceLiveText }
                                if voiceFinalizing { return L10n.tr("正在整理语音") }
                                return L10n.tr("正在聆听…")
                            }()
                            Text(draftText)
                                .font(.system(size: 16, weight: .medium))
                                .foregroundStyle(voiceHoldCancelArmed ? p.error : p.text)
                                .multilineTextAlignment(.center)
                                .lineLimit(6)
                                .padding(.horizontal, 18)
                                .padding(.vertical, 12)
                                .stageFrostedRounded(radius: 18, palette: p, shadowScale: 0.75)
                                .padding(.horizontal, 28)
                                .frame(
                                    width: layout.primaryOverlayFrame.width,
                                    height: layout.primaryOverlayFrame.height,
                                    alignment: .center
                                )
                                .position(
                                    x: layout.primaryOverlayFrame.midX,
                                    y: layout.primaryOverlayFrame.midY
                                )
                                .allowsHitTesting(false)
                                .accessibilityIdentifier("stage-voice-draft")
                        }

                        if let toast = activeToastMessage ?? (desktop.fileInputBusy ? (L10n.tr("正在输入 {0}…", desktop.fileInputLabel ?? L10n.tr("文件")) + " (\(min(100, max(0, Int(((desktop.fileInputProgress ?? 0) * 100.0).rounded()))))%)") : nil), launcherState == .closed {
                            let toastBottom: CGFloat = {
                                if keyboardActive {
                                    return customInputPanel != nil
                                        ? (effectiveKeyboardBottomOverlap + 12)
                                        : (keyboardVisibleHeight + 56)
                                }
                                if isTabletopMode {
                                    return max(18, geo.size.height - layout.primaryOverlayFrame.maxY + 14)
                                }
                                if isRailChrome || isSystemVerticalToolbar { return max(18, effSafe.bottom + 12) }
                                return effSafe.bottom + 78
                            }()
                            VStack {
                                Spacer()
                                Text(toast)
                                    .font(.orbisLabel(.medium))
                                    .foregroundStyle(p.text)
                                    .lineLimit(2)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 9)
                                    .stageFrostedCapsule(palette: p, shadowScale: 0.65)
                                    .offset(x: overlayShiftX)
                                    .padding(.bottom, toastBottom)
                                    .animation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90), value: keyboardActive)
                            }
                            .allowsHitTesting(false)
                            .transition(.opacity.combined(with: .move(edge: .bottom)))
                        }

                        if radialFanOpen && desktop.controlEnabled {
                            let clampedCenter = clampStageRadialFanCenter(
                                anchor: radialAnchorPt,
                                viewportSize: geo.size,
                                isLandscape: radialIsHorizontalRail,
                                railEdge: radialRailEdge
                            )
                            StageKeyboardRadialFanOverlay(
                                palette: p,
                                center: clampedCenter,
                                viewportSize: geo.size,
                                hit: radialHit,
                                everEngaged: radialEverEngaged,
                                dwellLatched: radialDwellLatched,
                                isLandscape: radialIsHorizontalRail,
                                railEdge: radialRailEdge,
                                isMacHost: isMacHost
                            )
                            .allowsHitTesting(false)
                            .accessibilityIdentifier("stage-keyboard-radial-fan")
                        }

                        // Single-surface 3-detent Stage Launcher (closed <-> quickPeek <-> full)
                        if launcherState != .closed || isPullingBottomBar || activeSheetDragHeightPt != nil || liveLauncherHeightPt > 1 {
                            StageInteractiveLauncherSheetView(
                                desktop: desktop,
                                presentation: launcherState,
                                liveHeightPt: liveLauncherHeightPt,
                                peekTargetPt: launcherPeekTargetPt,
                                fullTargetPt: launcherFullTargetPt,
                                isDraggingExternal: isPullingBottomBar,
                                externalDetentZone: dragDetentZone,
                                keyboardBottomInset: keyboardVisibleHeight,
                                dockCustomState: dockCustomState,
                                initialEditingDock: openFullLauncherInDockEdit,
                                cardMaxWidthPt: layout.launcherCardMaxWidthPt,
                                horizontalAlignment: layout.launcherHorizontalAlignment,
                                horizontalMarginPt: layout.launcherHorizontalMarginPt,
                                gridColumnCount: layout.launcherGridColumns,
                                windowCardWidthPt: layout.launcherWindowCardWidthPt,
                                windowPreviewHeightPt: layout.launcherWindowPreviewHeightPt,
                                bottomSafeInsetPt: effSafe.bottom,
                                onSheetDragChanged: { translationY, origin in
                                    let originHeight: CGFloat = origin == .full ? launcherFullTargetPt : launcherPeekTargetPt
                                    let nextH = clampStageSheetHeight(
                                        unclampedHeightPt: originHeight - translationY,
                                        fullPt: launcherFullTargetPt
                                    )
                                    activeSheetDragHeightPt = nextH
                                    let nextZone = resolveStageLauncherDetent(
                                        heightPt: nextH,
                                        velocityUpPtPerSec: 0,
                                        peekPt: launcherPeekTargetPt,
                                        fullPt: launcherFullTargetPt,
                                        origin: origin,
                                        stepFlingVelocityPtPerSec: 340,
                                        fastFlingVelocityPtPerSec: 1350,
                                        minFlingPullPt: 18
                                    )
                                    if nextZone != dragDetentZone {
                                        dragDetentZone = nextZone
                                        if nextZone == .full {
                                            OrbisHaptics.commit()
                                        } else {
                                            OrbisHaptics.selectionChanged()
                                        }
                                    }
                                },
                                onSheetDragEnded: { translationY, velocityUpPtPerSec, origin in
                                    let originHeight: CGFloat = origin == .full ? launcherFullTargetPt : launcherPeekTargetPt
                                    let currentH = activeSheetDragHeightPt ?? clampStageSheetHeight(
                                        unclampedHeightPt: originHeight - translationY,
                                        fullPt: launcherFullTargetPt
                                    )
                                    let target = resolveStageLauncherDetent(
                                        heightPt: currentH,
                                        velocityUpPtPerSec: velocityUpPtPerSec,
                                        peekPt: launcherPeekTargetPt,
                                        fullPt: launcherFullTargetPt,
                                        origin: origin,
                                        stepFlingVelocityPtPerSec: 340,
                                        fastFlingVelocityPtPerSec: 1350,
                                        minFlingPullPt: 18
                                    )
                                    let destH: CGFloat = {
                                        switch target {
                                        case .closed: return 0
                                        case .quickPeek: return launcherPeekTargetPt
                                        case .full: return launcherFullTargetPt
                                        }
                                    }()
                                    let distance = max(1, abs(destH - currentH))
                                    let initialSpringVel = min(6.0, max(-6.0, (velocityUpPtPerSec / distance) * (destH >= currentH ? 1 : -1)))
                                    if target != .full {
                                        openFullLauncherInDockEdit = false
                                    }
                                    withAnimation(
                                        reduced
                                            ? nil
                                            : .interpolatingSpring(
                                                mass: 1.0,
                                                stiffness: target == .closed ? 360 : 300,
                                                damping: target == .closed ? 36 : 31,
                                                initialVelocity: initialSpringVel
                                            )
                                    ) {
                                        activeSheetDragHeightPt = nil
                                        dragDetentZone = target
                                        launcherState = target
                                    }
                                },
                                onPresentationChange: { next in
                                    if next != .full {
                                        openFullLauncherInDockEdit = false
                                    }
                                    withAnimation(
                                        reduced
                                            ? nil
                                            : .spring(
                                                response: next == .closed ? 0.28 : 0.32,
                                                dampingFraction: next == .closed ? 0.92 : 0.88
                                            )
                                    ) {
                                        activeSheetDragHeightPt = nil
                                        dragDetentZone = next
                                        launcherState = next
                                    }
                                },
                                onSelectWindow: { win in
                                    OrbisHaptics.selectionChanged()
                                    openFullLauncherInDockEdit = false
                                    withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.92)) {
                                        activeSheetDragHeightPt = nil
                                        launcherState = .closed
                                    }
                                    desktop.focusStageWindow(win)
                                },
                                onSnapSecondaryWindow: { win in
                                    OrbisHaptics.commit()
                                    openFullLauncherInDockEdit = false
                                    withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.92)) {
                                        activeSheetDragHeightPt = nil
                                        launcherState = .closed
                                    }
                                    _ = desktop.snapSecondaryStageWindow(win)
                                },
                                onCloseWindow: { win in
                                    OrbisHaptics.selectionChanged()
                                    desktop.closeStageWindow(win)
                                },
                                onQuitApp: { winId, pid, bundleId, appId, appName in
                                    OrbisHaptics.commit()
                                    _ = desktop.quitStageApp(
                                        windowId: winId,
                                        pid: pid,
                                        bundleId: bundleId,
                                        appId: appId,
                                        appName: appName
                                    )
                                },
                                onNewWindow: { group in
                                    OrbisHaptics.selectionChanged()
                                    openFullLauncherInDockEdit = false
                                    withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.92)) {
                                        activeSheetDragHeightPt = nil
                                        launcherState = .closed
                                    }
                                    desktop.openNewStageWindow(
                                        bundleId: group.bundleId,
                                        appId: group.appId ?? group.bundleId,
                                        appName: group.appName,
                                        pid: group.pid > 0 ? group.pid : nil
                                    )
                                },
                                onSelectApp: { app in
                                    OrbisHaptics.selectionChanged()
                                    openFullLauncherInDockEdit = false
                                    withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.92)) {
                                        activeSheetDragHeightPt = nil
                                        launcherState = .closed
                                    }
                                    desktop.openStageApp(app)
                                },
                                onToggleDockApp: { app in
                                    let result = StageDockStore.toggle(app: app, hostId: hostIdentityKey)
                                    dockCustomState = result.state
                                },
                                onResetDock: {
                                    dockCustomState = StageDockStore.reset(hostId: hostIdentityKey)
                                }
                            )
                            .allowsHitTesting(!isPullingBottomBar)
                            .zIndex(10)
                        }
                    }
                    .coordinateSpace(name: stageWorkspaceCoordSpaceName)
                    .onAppear {
                        canvasBottomChromeInset = bottomChromeInset
                        isLargeFormatContainer = layout.isLargeFormat
                        isSystemVerticalToolbarChrome = isSystemVerticalToolbar
                        canToggleHalfScreenDeckState = layout.canToggleHalfScreenDeck
                        containerHeightState = geo.size.height
                    }
                    .onChange(of: geo.size.height) { _, next in
                        containerHeightState = next
                    }
                    .onChange(of: bottomChromeInset) { _, next in
                        canvasBottomChromeInset = next
                    }
                    .onChange(of: layout.isLargeFormat) { _, next in
                        isLargeFormatContainer = next
                    }
                    .onChange(of: isSystemVerticalToolbar) { _, next in
                        isSystemVerticalToolbarChrome = next
                    }
                    .onChange(of: layout.canToggleHalfScreenDeck) { _, next in
                        canToggleHalfScreenDeckState = next
                        if !next && manualHalfScreenDeck {
                            manualHalfScreenDeck = false
                        }
                    }
                    .onChange(of: layout.foldDivision) { _, nextDiv in
                        if case .horizontal = nextDiv {
                            // Keep user's explicit expand state while remaining in horizontal clamshell
                        } else if tabletopDeckCollapsed {
                            tabletopDeckCollapsed = false
                        }
                    }
                    .onChange(of: desktop.controlEnabled) { _, enabled in
                        if !enabled {
                            closeAllStageInputPanels()
                            cancelRadialLatchDwell()
                            radialFanOpen = false
                            radialEverEngaged = false
                        }
                    }
                    .onChange(of: isForegroundVisible) { _, visible in
                        if !visible {
                            desktop.releaseAllMouseButtons(sendWireEvents: true)
                            cancelRadialLatchDwell()
                            radialFanOpen = false
                            radialEverEngaged = false
                        }
                    }
                }
                .ignoresSafeArea(.container, edges: .all)
                .ignoresSafeArea(.keyboard, edges: .bottom)
            }
            .ignoresSafeArea(.keyboard, edges: .bottom)

            // Floating porcelain keyboard bar (System IME mode) or full Tactile Porcelain PC Keyboard / Core Shortcuts drawer
            // OUTSIDE `.ignoresSafeArea(.keyboard)` so System IME mode rides flush above iOS soft keyboard.
            if keyboardActive && desktop.controlEnabled && launcherState == .closed {
                VStack(spacing: 0) {
                    Spacer(minLength: 0)
                    if customInputPanel == nil && !composingPreview.isEmpty {
                        HStack {
                            Text(composingPreview)
                                .font(.orbisLabel(.semibold))
                                .foregroundStyle(p.accent)
                                .lineLimit(1)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 5)
                                .stageFrostedCapsule(palette: p, shadowScale: 0.5)
                            Spacer()
                        }
                        .padding(.horizontal, 10)
                        .padding(.bottom, 6)
                        .transition(.opacity.combined(with: .scale(scale: 0.94, anchor: .bottomLeading)))
                    }
                    if let activeCustomPanel = customInputPanel {
                        stageCleanPcInputDrawer(p: p, activePanel: activeCustomPanel)
                    } else {
                        stageModifierKeyBar(p: p)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .animation(reduced ? nil : .easeOut(duration: 0.16), value: composingPreview.isEmpty)
                .transition(.move(edge: .bottom).combined(with: .opacity))
                .zIndex(8)
            }
        }
        .animation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90), value: keyboardActive)
        .animation(reduced ? nil : .spring(response: 0.24, dampingFraction: 0.92), value: customInputPanel)
        .environment(\.orbisAppearance, OrbisAppearance.mist.rawValue)
        .statusBarHidden(false)
        .sheet(isPresented: $moreSheetOpen) {
            StageMoreSheet(
                desktop: desktop,
                supportsSharedWorkspace: supportsSharedWorkspace,
                onOpenSharedWorkspace: onOpenSharedWorkspace.map { openWs in
                    {
                        moreSheetOpen = false
                        closeAllStageInputPanels()
                        openWs()
                    }
                },
                onOpenBarcodeScanner: onOpenBarcodeScanner.map { fn in
                    {
                        moreSheetOpen = false
                        closeAllStageInputPanels()
                        fn()
                    }
                },
                onOpenSignaturePad: onOpenSignaturePad.map { fn in
                    {
                        moreSheetOpen = false
                        closeAllStageInputPanels()
                        fn()
                    }
                },
                onScanScreenQr: onScanScreenQr.map { fn in
                    {
                        moreSheetOpen = false
                        closeAllStageInputPanels()
                        fn()
                    }
                },
                onSwitchToChat: {
                    moreSheetOpen = false
                    closeAllStageInputPanels()
                    onSwitchToChat()
                },
                onDismiss: { moreSheetOpen = false },
                onDisconnect: {
                    moreSheetOpen = false
                    onDisconnect()
                }
            )
            .presentationDetents([.fraction(isLargeFormatContainer ? 0.84 : 0.78), .large])
            .presentationDragIndicator(.hidden)
            .presentationCornerRadius(OrbisRadius.sheet)
            .presentationBackground(p.base)
            .modifier(StageAdaptiveFormSheetModifier(isLargeFormat: isLargeFormatContainer))
        }
        .sheet(isPresented: $menuSheetOpen) {
            StageAppMenuSheet(
                desktop: desktop,
                onOpenPluginConsole: desktop.stagePluginSurface != nil ? {
                    menuSheetOpen = false
                    withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                        if canToggleHalfScreenDeckState {
                            cDeckMode = .plugin
                            tabletopDeckCollapsed = false
                            manualHalfScreenDeck = true
                        } else if containerHeightState >= 520 {
                            pluginSplitConsoleCollapsed = false
                        } else {
                            pluginSheetOpen = true
                        }
                    }
                } : nil,
                onDismiss: { menuSheetOpen = false }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
            .presentationBackground(p.base)
            .modifier(StageAdaptiveFormSheetModifier(isLargeFormat: isLargeFormatContainer))
        }
        .sheet(isPresented: $pluginSheetOpen) {
            if let pluginSurface = desktop.stagePluginSurface {
                VStack(spacing: 0) {
                    StagePluginSplitConsolePanel(
                        palette: p,
                        desktop: desktop,
                        surface: pluginSurface,
                        maxHeight: .infinity,
                        onCollapse: { pluginSheetOpen = false }
                    )
                }
                .padding(12)
                .background(p.base.ignoresSafeArea())
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.hidden)
                .presentationBackground(p.base)
                .modifier(StageAdaptiveFormSheetModifier(isLargeFormat: isLargeFormatContainer))
            }
        }
        .onChange(of: desktop.stagePluginSurface?.pluginId) { _, nextPluginId in
            withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                if let nextPluginId {
                    if nextPluginId != lastAutoFocusedPluginId {
                        lastAutoFocusedPluginId = nextPluginId
                        pluginSplitConsoleCollapsed = false
                        pluginMiniPodCollapsed = false
                        cDeckMode = .plugin
                    }
                } else {
                    lastAutoFocusedPluginId = nil
                    pluginSheetOpen = false
                    if cDeckMode == .plugin {
                        cDeckMode = .keyboard
                    }
                }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { note in
            updateKeyboardHeight(from: note, hiding: false)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { note in
            updateKeyboardHeight(from: note, hiding: true)
        }
        .onChange(of: isForegroundVisible) { _, visible in
            if !visible {
                closeAllStageInputPanels()
                keyboardVisibleHeight = 0
                moreSheetOpen = false
                menuSheetOpen = false
                onVoicePressCancel()
            }
        }
        .onChange(of: ownsActiveStageViewport) { _, active in
            if active && canvasViewportSize.width >= 80 && canvasViewportSize.height >= 80 {
                syncViewportSize(canvasViewportSize)
            } else if !active {
                closeAllStageInputPanels()
                keyboardVisibleHeight = 0
                moreSheetOpen = false
                menuSheetOpen = false
            }
        }
        .onChange(of: stageOverlay.activeSceneId) { _, _ in
            if ownsActiveStageViewport && canvasViewportSize.width >= 80 && canvasViewportSize.height >= 80 {
                syncViewportSize(canvasViewportSize)
            }
        }
        .onChange(of: displayScale) { _, _ in
            if ownsActiveStageViewport && canvasViewportSize.width >= 80 && canvasViewportSize.height >= 80 {
                syncViewportSize(canvasViewportSize)
            }
        }
        .onChange(of: desktop.stageTapFocusSettlement) { _, settlement in
            guard let settlement,
                  ownsActiveStageViewport,
                  desktop.controlEnabled,
                  launcherState == .closed,
                  !moreSheetOpen,
                  !menuSheetOpen else {
                return
            }
            let action = resolveStageTapKeyboardAction(
                tapTriggered: true,
                focused: settlement.focused,
                tapHitEditable: settlement.tapHitEditable,
                manualKeyboardOpen: manualKeyboardOpen
            )
            switch action {
            case .openAuto:
                if wideViewportIndicator?.isOverview == true {
                    toggleOverviewToken += 1
                }
                if customInputPanel == nil {
                    if !keyboardActive {
                        manualKeyboardOpen = false
                    }
                    if !keyboardFocused {
                        withAnimation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90)) {
                            keyboardFocused = true
                        }
                    }
                }
            case .dismissAuto:
                if keyboardActive {
                    withAnimation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90)) {
                        closeAllStageInputPanels()
                    }
                }
            case .none:
                break
            }
        }
        .onAppear {
            dockCustomState = StageDockStore.load(hostId: hostIdentityKey)
            desktop.setStageLauncherOpen(launcherState != .closed || isPullingBottomBar)
        }
        .onDisappear {
            desktop.releaseAllMouseButtons(sendWireEvents: true)
            desktop.setStageLauncherOpen(false)
        }
        .onChange(of: hostIdentityKey) { _, nextHostId in
            dockCustomState = StageDockStore.load(hostId: nextHostId)
        }
        .onChange(of: desktop.stageState?.activeWindowId) { prevId, nextId in
            if prevId != nil, prevId != nextId, keyboardActive, !manualKeyboardOpen {
                withAnimation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90)) {
                    closeAllStageInputPanels()
                }
            }
        }
        .onChange(of: launcherState) { _, next in
            let open = next != .closed || isPullingBottomBar
            desktop.setStageLauncherOpen(open)
            if next != .closed {
                closeAllStageInputPanels()
                desktop.requestStageLauncherList(includeThumbnails: true)
            } else {
                openFullLauncherInDockEdit = false
            }
        }
        .onChange(of: isPullingBottomBar) { _, pulling in
            desktop.setStageLauncherOpen(launcherState != .closed || pulling)
        }
        .onChange(of: desktop.stageRequestedLauncherOpenToken) { _, _ in
            guard isForegroundVisible else { return }
            withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                launcherState = .full
            }
        }
        .modifier(
            StageFoldableEnvironmentAdapter(
                systemVerticalBarEdge: $systemVerticalBarEdge,
                duoToolbar: StageDuoSystemToolbarContext(
                    isActive: isSystemVerticalToolbarChrome && !keyboardActive && launcherState == .closed,
                    controlEnabled: desktop.controlEnabled,
                    canToggleHalfScreenDeck: canToggleHalfScreenDeckState,
                    compactVerticalSpan: containerHeightState < 540,
                    hasSplitWindow: desktop.hasStageSecondaryWindow,
                    keyboardActive: keyboardActive,
                    menuSheetOpen: menuSheetOpen,
                    moreSheetOpen: moreSheetOpen,
                    voiceActive: voiceActive,
                    micEnabled: desktop.micEnabled,
                    pointerMode: desktop.pointerMode,
                    supportsSharedWorkspace: supportsSharedWorkspace && onOpenSharedWorkspace != nil,
                    sharedWorkspaceOpen: sharedWorkspaceOpen,
                    fileInputBusy: desktop.fileInputBusy,
                    appId: desktop.currentStageAppId,
                    bundleId: desktop.currentStageBundleId,
                    appName: desktop.currentStageAppName,
                    iconPngBase64: desktop.stageSwitchingTarget?.iconPngBase64 ?? desktop.activeStageWindow?.iconPngBase64,
                    fileInputMenuItems: fileInputMenuItems,
                    onOpenLauncher: {
                        OrbisHaptics.selectionChanged()
                        withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                            launcherState = canToggleHalfScreenDeckState ? .full : .quickPeek
                        }
                    },
                    onExitSplit: {
                        OrbisHaptics.commit()
                        _ = desktop.unsnapSecondaryStageWindow()
                    },
                    onEnableHalfScreenDeck: {
                        OrbisHaptics.selectionChanged()
                        closeAllStageInputPanels()
                        withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                            tabletopDeckCollapsed = false
                            manualHalfScreenDeck = true
                        }
                    },
                    onToggleKeyboard: {
                        OrbisHaptics.selectionChanged()
                        withAnimation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90)) {
                            toggleManualStageKeyboard()
                        }
                    },
                    onQuickRadialAction: { action in
                        triggerRadialFanAction(action)
                    },
                    onOpenMenu: {
                        OrbisHaptics.selectionChanged()
                        closeAllStageInputPanels()
                        activeSheetDragHeightPt = nil
                        launcherState = .closed
                        desktop.requestStageMenuList()
                        menuSheetOpen = true
                    },
                    onOpenSharedWorkspace: {
                        closeAllStageInputPanels()
                        moreSheetOpen = false
                        menuSheetOpen = false
                        onOpenSharedWorkspace?()
                    },
                    onToggleVoice: {
                        if let toggleVoice = onVoiceToggleHandsFree {
                            toggleVoice()
                        } else if voiceActive {
                            onVoicePressRelease(0, 0, .rightEdge)
                        } else {
                            onVoicePressStart(.rightEdge)
                        }
                    },
                    onToggleVirtualMic: {
                        OrbisHaptics.selectionChanged()
                        desktop.toggleVirtualMic()
                    },
                    onTogglePointerMode: {
                        OrbisHaptics.selectionChanged()
                        desktop.setPointerMode(desktop.pointerMode == .direct ? .trackpad : .direct)
                    },
                    onOpenMore: {
                        OrbisHaptics.selectionChanged()
                        closeAllStageInputPanels()
                        activeSheetDragHeightPt = nil
                        launcherState = .closed
                        moreSheetOpen = true
                    }
                ),
                onReturnedToPartiallyOpen: {
                    tabletopDeckCollapsed = false
                }
            )
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("stage-workspace-view")
    }

    @ViewBuilder
    private func stageFramedCanvasBed(
        p: OrbisPalette,
        bedCorner: CGFloat,
        forceShowCursor: Bool
    ) -> some View {
        let bedShape = RoundedRectangle(cornerRadius: bedCorner, style: .continuous)
        ZStack {
            RemoteDesktopCanvasRepresentable(
                desktop: desktop,
                isMacHost: isMacHost,
                wheelModeLocked: desktop.mouseSwitchState.wheelLocked,
                zoomScale: $zoomScale,
                resetZoomToken: resetZoomToken,
                toggleOverviewToken: toggleOverviewToken,
                imePanY: activeImePanY,
                isStageMode: true,
                forceShowCursor: forceShowCursor,
                onStageDirectTapNormY: { normY in
                    desktop.recordStageTapNormY(normY)
                },
                onWideViewportChanged: { indicator in
                    wideViewportIndicator = indicator
                    widePillHideTask?.cancel()
                    if indicator != nil {
                        withAnimation(.easeOut(duration: 0.14)) {
                            widePillVisible = true
                        }
                        widePillHideTask = Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(1200))
                            guard !Task.isCancelled else { return }
                            withAnimation(.easeOut(duration: 0.22)) {
                                widePillVisible = false
                            }
                        }
                    } else {
                        widePillVisible = false
                    }
                }
            )

            if let wide = wideViewportIndicator,
               widePillVisible,
               composingPreview.isEmpty,
               desktop.stageSwitchingTarget == nil,
               !desktop.stageLayoutSettling,
               desktop.hasReceivedFrame,
               desktop.stageState?.mode == .stage {
                VStack {
                    Button {
                        toggleOverviewToken += 1
                    } label: {
                        HStack(spacing: 6) {
                            let trackW: CGFloat = 28.0
                            let spanFrac = min(1.0, max(0.16, wide.endFraction - wide.startFraction))
                            let thumbOffset = min(trackW * (1.0 - spanFrac), max(0.0, trackW * wide.startFraction))
                            let thumbW = min(trackW, max(4.5, trackW * spanFrac))
                            ZStack(alignment: .leading) {
                                Capsule()
                                    .fill(Color.white.opacity(0.24))
                                    .frame(width: trackW, height: 4)
                                Capsule()
                                    .fill(Color.white.opacity(0.94))
                                    .frame(width: thumbW, height: 4)
                                    .offset(x: thumbOffset)
                            }
                            Text(wide.isOverview ? "1:1" : L10n.tr("整窗"))
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(Color.white)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(Color.black.opacity(0.58), in: Capsule())
                        .overlay(
                            Capsule()
                                .strokeBorder(Color.white.opacity(0.16), lineWidth: 0.75)
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("remote-desktop-wide-overview-pill")
                    .padding(.top, 6)
                    Spacer()
                }
            }

            if desktop.stageSwitchingTarget != nil
                || desktop.stageLayoutSettling
                || !desktop.hasReceivedFrame
                || desktop.stageState?.mode != .stage {
                stageCurtainOverlay(p: p)
            }

            if !desktop.controlEnabled {
                VStack {
                    HStack {
                        Text(L10n.tr("仅查看"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(p.secondary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .stageFrostedCapsule(palette: p, shadowScale: 0.45)
                        Spacer()
                    }
                    .padding(.horizontal, 12)
                    .padding(.top, 10)
                    Spacer()
                }
                .allowsHitTesting(false)
            }
        }
        .clipShape(bedShape)
        .overlay {
            ZStack {
                bedShape.strokeBorder(p.base, lineWidth: 1.0)
                RoundedRectangle(cornerRadius: max(0, bedCorner - 1.0), style: .continuous)
                    .inset(by: 1.0)
                    .strokeBorder(
                        p.outline.opacity(p.dark ? 0.58 : 0.78),
                        lineWidth: 0.75
                    )
            }
            .allowsHitTesting(false)
        }
        .onGeometryChange(for: CGSize.self) { proxy in
            proxy.size
        } action: { nextSize in
            syncViewportSize(nextSize)
        }
    }

    // MARK: - Portrait Bottom Floating Frosted Jade Bar

    private func portraitBottomBar(
        p: OrbisPalette,
        viewportSize: CGSize,
        peekTargetPt: CGFloat,
        fullTargetPt: CGFloat,
        compact: Bool = false,
        maxBarWidthPt: CGFloat? = nil,
        showPointerToggle: Bool = false,
        showHalfScreenToggle: Bool = false,
        barFade: Double = 1.0,
        barLiftPt: CGFloat = 0
    ) -> some View {
        let hasSplit = desktop.hasStageSecondaryWindow
        let discSize: CGFloat = (hasSplit || compact) ? 33 : 36
        let itemSpacing: CGFloat = (hasSplit || compact) ? 5 : 7

        return VStack(spacing: 0) {
            ZStack(alignment: .bottom) {
                Color.clear
                StageRecessedGrip(
                    palette: p,
                    width: isPullingBottomBar ? 46 : 36,
                    height: 4.0,
                    emphasized: isPullingBottomBar && dragDetentZone == .full
                )
                .padding(.bottom, 2)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 10)
            .contentShape(Rectangle())
            .onTapGesture {
                OrbisHaptics.selectionChanged()
                withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.86)) {
                    launcherState = .quickPeek
                }
            }

            HStack(spacing: itemSpacing) {
                Button {
                    OrbisHaptics.selectionChanged()
                    withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                        launcherState = .quickPeek
                    }
                } label: {
                    HStack(spacing: 7) {
                        StageAppIconBadge(
                            appId: desktop.currentStageAppId,
                            bundleId: desktop.currentStageBundleId,
                            appName: desktop.currentStageAppName,
                            iconPngBase64: desktop.currentStageIconPngBase64,
                            size: 22,
                            cornerRadius: 6
                        )
                        Text(desktop.currentStageDisplayTitle)
                            .font(.orbisLabel(.semibold))
                            .foregroundStyle(p.text)
                            .lineLimit(1)
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.up")
                            .font(.system(size: 10.5, weight: .bold))
                            .foregroundStyle(p.secondary)
                    }
                    // CAPSULE-OPTICAL-01: concentric icon-side padding (9pt), wider text/chevron side (12pt)
                    .padding(.leading, compact ? 8 : 9)
                    .padding(.trailing, compact ? 9 : 12)
                    .frame(height: compact ? 38 : 40)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonStyle(StagePorcelainButtonStyle(shape: Capsule(), palette: p, selected: false, intensity: 0.4))
                .accessibilityLabel(L10n.tr("应用与窗口"))
                .accessibilityIdentifier("stage-app-pill")

                if hasSplit {
                    stageCircleBarButton(
                        p: p,
                        symbol: "rectangle.compress.vertical",
                        label: L10n.tr("退出分屏"),
                        size: discSize,
                        active: true,
                        disabled: !desktop.controlEnabled
                    ) {
                        OrbisHaptics.commit()
                        _ = desktop.unsnapSecondaryStageWindow()
                    }
                }

                stageCircleBarButton(
                    p: p,
                    symbol: "menubar.rectangle",
                    label: L10n.tr("应用菜单"),
                    size: discSize,
                    active: menuSheetOpen,
                    disabled: !desktop.controlEnabled
                ) {
                    OrbisHaptics.selectionChanged()
                    closeAllStageInputPanels()
                    activeSheetDragHeightPt = nil
                    launcherState = .closed
                    desktop.requestStageMenuList()
                    menuSheetOpen = true
                }

                stageKeyboardRadialButton(
                    p: p,
                    size: discSize,
                    isLandscape: false,
                    viewportSize: viewportSize
                )
                .accessibilityIdentifier("stage-bottom-keyboard")

                if showHalfScreenToggle {
                    stageCircleBarButton(
                        p: p,
                        symbol: "laptopcomputer",
                        label: L10n.tr("半屏键盘"),
                        size: discSize,
                        active: manualHalfScreenDeck
                    ) {
                        OrbisHaptics.selectionChanged()
                        closeAllStageInputPanels()
                        withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                            tabletopDeckCollapsed = false
                            manualHalfScreenDeck = true
                        }
                    }
                    .accessibilityIdentifier("stage-bottom-halfscreen-deck")
                }

                if desktop.controlEnabled || (supportsSharedWorkspace && onOpenSharedWorkspace != nil) {
                    StageWorkspaceMenuDiscButton(
                        palette: p,
                        size: discSize,
                        controlEnabled: desktop.controlEnabled,
                        fileInputBusy: desktop.fileInputBusy,
                        supportsSharedWorkspace: supportsSharedWorkspace && onOpenSharedWorkspace != nil,
                        sharedWorkspaceOpen: sharedWorkspaceOpen,
                        items: fileInputMenuItems,
                        onOpenSharedWorkspace: {
                            closeAllStageInputPanels()
                            moreSheetOpen = false
                            menuSheetOpen = false
                            onOpenSharedWorkspace?()
                        }
                    )
                    .accessibilityIdentifier("stage-bottom-file-input")
                }

                stageVoiceHoldButton(anchor: .bottomDock, size: discSize)
                    .accessibilityIdentifier("stage-bottom-voice")

                if desktop.micEnabled {
                    stageVirtualMicActiveButton(p: p, size: discSize)
                        .accessibilityIdentifier("stage-bottom-virtual-mic")
                }

                if showPointerToggle && desktop.controlEnabled {
                    stageCircleBarButton(
                        p: p,
                        symbol: desktop.pointerMode == .direct ? "hand.tap" : "rectangle.and.hand.point.up.left",
                        label: desktop.pointerMode == .direct ? L10n.tr("直点触控") : L10n.tr("玻璃触控板"),
                        size: discSize,
                        active: desktop.pointerMode == .trackpad,
                        onLongPress: {
                            desktop.toggleStageMouseCapsule()
                        }
                    ) {
                        OrbisHaptics.selectionChanged()
                        desktop.setPointerMode(desktop.pointerMode == .direct ? .trackpad : .direct)
                    }
                    .accessibilityIdentifier("stage-bottom-pointer-mode")
                }

                stageCircleBarButton(
                    p: p,
                    symbol: "ellipsis",
                    label: L10n.tr("更多操作"),
                    size: discSize,
                    active: moreSheetOpen
                ) {
                    OrbisHaptics.selectionChanged()
                    closeAllStageInputPanels()
                    activeSheetDragHeightPt = nil
                    launcherState = .closed
                    moreSheetOpen = true
                }
            }
            .padding(.horizontal, compact ? 6 : 8)
            .padding(.vertical, compact ? 5 : 6)
            .stageFrostedCapsule(palette: p, shadowScale: 0.9)
        }
        .frame(maxWidth: maxBarWidthPt ?? .infinity)
        .frame(maxWidth: .infinity, alignment: .center)
        .opacity(barFade)
        .offset(y: barLiftPt)
        .gesture(
            DragGesture(minimumDistance: 4, coordinateSpace: .global)
                .onChanged { value in
                    let up = max(0, -value.translation.height)
                    if !isPullingBottomBar && up > 2 {
                        isPullingBottomBar = true
                        dragDetentZone = .closed
                        closeAllStageInputPanels()
                    }
                    guard isPullingBottomBar else { return }
                    pullDragOffset = min(0, value.translation.height)
                    let clampedH = clampStageSheetHeight(unclampedHeightPt: up, fullPt: fullTargetPt)
                    let nextZone = resolveStageLauncherDetent(
                        heightPt: clampedH,
                        velocityUpPtPerSec: 0,
                        peekPt: peekTargetPt,
                        fullPt: fullTargetPt,
                        origin: .closed,
                        stepFlingVelocityPtPerSec: 340,
                        fastFlingVelocityPtPerSec: 1350,
                        minFlingPullPt: 18
                    )
                    if nextZone != dragDetentZone {
                        dragDetentZone = nextZone
                        if nextZone == .full {
                            OrbisHaptics.commit()
                        } else {
                            OrbisHaptics.selectionChanged()
                        }
                    }
                }
                .onEnded { value in
                    guard isPullingBottomBar else {
                        pullDragOffset = 0
                        return
                    }
                    let up = max(0, -value.translation.height)
                    let clampedH = clampStageSheetHeight(unclampedHeightPt: up, fullPt: fullTargetPt)
                    let velocityUp = -value.velocity.height
                    let destination = resolveStageLauncherDetent(
                        heightPt: clampedH,
                        velocityUpPtPerSec: velocityUp,
                        peekPt: peekTargetPt,
                        fullPt: fullTargetPt,
                        origin: .closed,
                        stepFlingVelocityPtPerSec: 340,
                        fastFlingVelocityPtPerSec: 1350,
                        minFlingPullPt: 18
                    )
                    let destH: CGFloat = {
                        switch destination {
                        case .closed: return 0
                        case .quickPeek: return peekTargetPt
                        case .full: return fullTargetPt
                        }
                    }()
                    let distance = max(1, abs(destH - clampedH))
                    let initialSpringVel = min(6.0, max(-6.0, (velocityUp / distance) * (destH >= clampedH ? 1 : -1)))
                    withAnimation(
                        reduced
                            ? nil
                            : .interpolatingSpring(
                                mass: 1.0,
                                stiffness: destination == .closed ? 360 : 300,
                                damping: destination == .closed ? 36 : 31,
                                initialVelocity: initialSpringVel
                            )
                    ) {
                        isPullingBottomBar = false
                        pullDragOffset = 0
                        dragDetentZone = destination
                        launcherState = destination
                    }
                }
        )
    }

    private func stageCircleBarButton(
        p: OrbisPalette,
        symbol: String,
        label: String,
        size: CGFloat = 36,
        active: Bool,
        tint: Color? = nil,
        disabled: Bool = false,
        onLongPress: (() -> Void)? = nil,
        action: @escaping () -> Void
    ) -> some View {
        StagePorcelainCircleActionButton(
            palette: p,
            symbol: symbol,
            fontSize: 14.5,
            label: label,
            size: size,
            active: active,
            tint: tint,
            disabled: disabled,
            hapticOnTap: false,
            onLongPress: onLongPress,
            action: action
        )
    }

    private func stageVoiceHoldButton(anchor: RemoteDesktopVoiceAnchor, size: CGFloat) -> some View {
        StageVoiceHoldGestureView(
            active: voiceActive,
            disabled: !desktop.controlEnabled,
            size: size,
            onPressStart: { onVoicePressStart(anchor) },
            onPressDrag: { dx, dy in onVoicePressDrag(dx, dy, anchor) },
            onPressRelease: { dx, dy in onVoicePressRelease(dx, dy, anchor) },
            onPressCancel: onVoicePressCancel
        )
    }

    private func stageVirtualMicActiveButton(p: OrbisPalette, size: CGFloat) -> some View {
        let levelGlow = min(0.65, max(0.22, 0.22 + desktop.micLevel * 0.36))
        return Button {
            OrbisHaptics.selectionChanged()
            desktop.toggleVirtualMic()
        } label: {
            Image(systemName: "headphones")
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(p.success)
                .frame(width: size, height: size)
                .overlay(
                    Circle()
                        .strokeBorder(p.success.opacity(levelGlow), lineWidth: 1.4)
                )
        }
        .buttonStyle(StagePorcelainButtonStyle(shape: Circle(), palette: p, selected: true, intensity: 0.45))
        .accessibilityLabel(L10n.tr("关闭电脑麦克风"))
        .accessibilityAddTraits(.isSelected)
    }

    private func stageKeyboardRadialButton(
        p: OrbisPalette,
        size: CGFloat,
        isLandscape: Bool,
        railEdge: StageRailHorizontalEdge = .trailing,
        viewportSize: CGSize
    ) -> some View {
        StageKeyboardRadialGestureView(
            active: !isLandscape && keyboardActive,
            disabled: !desktop.controlEnabled,
            size: size,
            onShortTap: {
                OrbisHaptics.selectionChanged()
                withAnimation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90)) {
                    toggleManualStageKeyboard()
                }
            },
            onFanOpen: { center, fingerPt in
                radialAnchorPt = center
                radialIsHorizontalRail = isLandscape
                radialRailEdge = railEdge
                let initialHit = resolveStageRadialFanTouchHit(
                    anchor: center,
                    fingerPoint: fingerPt,
                    viewportSize: viewportSize,
                    isLandscape: isLandscape,
                    railEdge: railEdge
                )
                radialEverEngaged = initialHit.action != nil || !initialHit.inDeadZone
                radialHit = initialHit
                radialFanOpen = true
                radialDwellAnchorPt = fingerPt
                scheduleRadialLatchDwell(for: initialHit.action)
                if initialHit.action == .pasteFromPhone {
                    OrbisHaptics.commit()
                } else {
                    OrbisHaptics.selectionChanged()
                }
            },
            onFanDrag: { fingerPt in
                let nextHit = resolveStageRadialFanTouchHit(
                    anchor: radialAnchorPt,
                    fingerPoint: fingerPt,
                    viewportSize: viewportSize,
                    isLandscape: radialIsHorizontalRail,
                    railEdge: radialRailEdge
                )
                if nextHit.action != nil || !nextHit.inDeadZone {
                    radialEverEngaged = true
                }
                if nextHit.action != radialHit.action {
                    radialDwellAnchorPt = fingerPt
                    scheduleRadialLatchDwell(for: nextHit.action)
                    if nextHit.action == .pasteFromPhone {
                        OrbisHaptics.commit()
                    } else {
                        OrbisHaptics.selectionChanged()
                    }
                } else if !radialDwellLatched,
                          nextHit.action?.mouseSwitchButton != nil,
                          hypot(fingerPt.x - radialDwellAnchorPt.x, fingerPt.y - radialDwellAnchorPt.y) >= stageRadialLatchStillSlopPt {
                    radialDwellAnchorPt = fingerPt
                    scheduleRadialLatchDwell(for: nextHit.action)
                }
                radialHit = nextHit
            },
            onFanRelease: { fingerPt in
                let finalHit = resolveStageRadialFanTouchHit(
                    anchor: radialAnchorPt,
                    fingerPoint: fingerPt,
                    viewportSize: viewportSize,
                    isLandscape: radialIsHorizontalRail,
                    railEdge: radialRailEdge
                )
                let latched = radialDwellLatched && (finalHit.action == radialHit.action)
                cancelRadialLatchDwell()
                radialFanOpen = false
                radialEverEngaged = false
                if let action = finalHit.action {
                    triggerRadialFanAction(action, latchByDwell: latched)
                }
            },
            onFanCancel: {
                cancelRadialLatchDwell()
                radialFanOpen = false
                radialEverEngaged = false
            }
        )
    }

    // MARK: - Landscape Compact Vertical Frosted Jade Rail (Overflow-Safe & Occlusion-Clear)

    private func landscapeRightRailOverlay(
        p: OrbisPalette,
        railEdge: StageRailHorizontalEdge,
        compact: Bool,
        tuckedInSafeGutter: Bool = false,
        topInsetPt: CGFloat = 6,
        bottomInsetPt: CGFloat = 6,
        maxRailHeightPt: CGFloat,
        safeInsets: StageSafeEdgeInsets,
        viewportSize: CGSize,
        showHalfScreenToggle: Bool = false
    ) -> some View {
        let btnSize: CGFloat = compact ? 30 : 34
        let spacing: CGFloat = compact ? 4 : 6
        let railOuterWidth: CGFloat = btnSize + (compact ? 10 : 12)
        let activeGutterWidth: CGFloat = railEdge == .leading ? safeInsets.leading : safeInsets.trailing
        let edgePad: CGFloat = {
            if tuckedInSafeGutter && activeGutterWidth >= railOuterWidth {
                return max(4, (activeGutterWidth - railOuterWidth) * 0.5)
            }
            return railEdge == .leading
                ? max(6, safeInsets.leading + 4)
                : max(6, safeInsets.trailing + 4)
        }()

        @ViewBuilder
        var railButtonsStack: some View {
            VStack(spacing: spacing) {
                railButton(p: p, symbol: "square.grid.2x2", label: L10n.tr("应用与窗口"), size: btnSize) {
                    withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                        launcherState = .full
                    }
                }
                if showHalfScreenToggle {
                    railButton(
                        p: p,
                        symbol: "laptopcomputer",
                        label: L10n.tr("半屏键盘"),
                        size: btnSize,
                        active: manualHalfScreenDeck
                    ) {
                        closeAllStageInputPanels()
                        withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                            tabletopDeckCollapsed = false
                            manualHalfScreenDeck = true
                        }
                    }
                    .accessibilityIdentifier("stage-rail-halfscreen-deck")
                }
                railButton(
                    p: p,
                    symbol: "menubar.rectangle",
                    label: L10n.tr("应用菜单"),
                    size: btnSize,
                    active: menuSheetOpen,
                    disabled: !desktop.controlEnabled
                ) {
                    closeAllStageInputPanels()
                    activeSheetDragHeightPt = nil
                    launcherState = .closed
                    desktop.requestStageMenuList()
                    menuSheetOpen = true
                }
                stageKeyboardRadialButton(
                    p: p,
                    size: btnSize,
                    isLandscape: true,
                    railEdge: railEdge,
                    viewportSize: viewportSize
                )
                .accessibilityIdentifier("stage-rail-keyboard")
                if desktop.controlEnabled || (supportsSharedWorkspace && onOpenSharedWorkspace != nil) {
                    StageWorkspaceMenuDiscButton(
                        palette: p,
                        size: btnSize,
                        controlEnabled: desktop.controlEnabled,
                        fileInputBusy: desktop.fileInputBusy,
                        supportsSharedWorkspace: supportsSharedWorkspace && onOpenSharedWorkspace != nil,
                        sharedWorkspaceOpen: sharedWorkspaceOpen,
                        items: fileInputMenuItems,
                        onOpenSharedWorkspace: {
                            closeAllStageInputPanels()
                            moreSheetOpen = false
                            menuSheetOpen = false
                            onOpenSharedWorkspace?()
                        }
                    )
                    .accessibilityIdentifier("stage-rail-file-input")
                }
                stageVoiceHoldButton(anchor: .rightEdge, size: btnSize)
                    .accessibilityIdentifier("stage-rail-voice")
                if desktop.micEnabled {
                    stageVirtualMicActiveButton(p: p, size: btnSize)
                        .accessibilityIdentifier("stage-rail-virtual-mic")
                }
                railButton(
                    p: p,
                    symbol: desktop.pointerMode == .direct ? "hand.tap" : "rectangle.and.hand.point.up.left",
                    label: desktop.pointerMode == .direct ? L10n.tr("直点触控") : L10n.tr("玻璃触控板"),
                    size: btnSize,
                    active: desktop.pointerMode == .trackpad,
                    onLongPress: {
                        desktop.toggleStageMouseCapsule()
                    }
                ) {
                    desktop.setPointerMode(desktop.pointerMode == .direct ? .trackpad : .direct)
                }
                railButton(p: p, symbol: "doc.on.doc", label: L10n.tr("复制"), size: btnSize, disabled: !desktop.controlEnabled) {
                    _ = desktop.copySelectionAndSyncClipboard()
                }
                railButton(p: p, symbol: "doc.on.clipboard", label: L10n.tr("粘贴"), size: btnSize, disabled: !desktop.controlEnabled) {
                    _ = desktop.writeHostClipboardFromSystemAndPaste()
                }
                railButton(
                    p: p,
                    symbol: railEdge == .leading ? "chevron.left.to.line" : "chevron.right.to.line",
                    label: L10n.tr("收起工具栏"),
                    size: btnSize
                ) {
                    withAnimation(reduced ? nil : .easeOut(duration: 0.2)) {
                        landscapeRailHidden = true
                    }
                }
                railButton(p: p, symbol: "ellipsis", label: L10n.tr("更多操作"), size: btnSize, active: moreSheetOpen) {
                    closeAllStageInputPanels()
                    activeSheetDragHeightPt = nil
                    launcherState = .closed
                    moreSheetOpen = true
                }
            }
        }

        return HStack {
            if railEdge == .trailing {
                Spacer()
            }
            if landscapeRailHidden {
                Button {
                    OrbisHaptics.selectionChanged()
                    withAnimation(reduced ? nil : .easeOut(duration: 0.2)) {
                        landscapeRailHidden = false
                    }
                } label: {
                    Image(systemName: railEdge == .leading ? "chevron.right" : "chevron.left")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(p.secondary)
                        .frame(width: 24, height: 54)
                        .stageFrostedCapsule(palette: p, shadowScale: 0.65)
                }
                .buttonStyle(.plain)
                .padding(railEdge == .leading ? .leading : .trailing, max(4, edgePad - 2))
                .accessibilityLabel(L10n.tr("显示工具栏"))
            } else {
                ViewThatFits(in: .vertical) {
                    railButtonsStack
                        .padding(.vertical, compact ? 6 : 8)
                        .padding(.horizontal, compact ? 5 : 6)
                    ScrollView(.vertical, showsIndicators: false) {
                        railButtonsStack
                            .padding(.vertical, 6)
                            .padding(.horizontal, 5)
                    }
                    .frame(maxHeight: maxRailHeightPt)
                }
                .stageFrostedCapsule(palette: p, shadowScale: 0.85)
                .padding(railEdge == .leading ? .leading : .trailing, edgePad)
                .padding(.top, topInsetPt)
                .padding(.bottom, bottomInsetPt)
            }
            if railEdge == .leading {
                Spacer()
            }
        }
    }

    private func railButton(
        p: OrbisPalette,
        symbol: String,
        label: String,
        size: CGFloat = 34,
        active: Bool = false,
        disabled: Bool = false,
        onLongPress: (() -> Void)? = nil,
        action: @escaping () -> Void
    ) -> some View {
        StagePorcelainCircleActionButton(
            palette: p,
            symbol: symbol,
            fontSize: size <= 30 ? 12.5 : 13.5,
            label: label,
            size: size,
            active: active,
            tint: nil,
            disabled: disabled,
            hapticOnTap: true,
            onLongPress: onLongPress,
            action: action
        )
    }

    // MARK: - Single-Row Porcelain Keycap Bar & Clean PC Keyboard / Core Shortcuts Drawer

    private func stageHeaderIconCap(
        p: OrbisPalette,
        symbol: String,
        active: Bool = false,
        accessibility: String,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        return Button {
            OrbisHaptics.selectionChanged()
            action()
        } label: {
            Image(systemName: symbol)
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(active ? p.accent : p.secondary)
                .frame(width: 36, height: 31)
                .background {
                    if active {
                        Color.clear.stagePorcelainSurface(shape, palette: p, inset: true, intensity: 0.45)
                    } else {
                        shape
                            .fill(p.lift)
                            .overlay(shape.strokeBorder(p.outline.opacity(0.58), lineWidth: 0.65))
                    }
                }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibility)
        .accessibilityAddTraits(active ? [.isButton, .isSelected] : .isButton)
        .accessibilityIdentifier(identifier)
    }

    private func stageModifierKeyBar(p: OrbisPalette) -> some View {
        HStack(spacing: 6) {
            stageHeaderIconCap(
                p: p,
                symbol: "command.square",
                accessibility: L10n.tr("电脑键盘"),
                identifier: "stage-keyboard-switch-pc"
            ) {
                withAnimation(reduced ? nil : .spring(response: 0.24, dampingFraction: 0.92)) {
                    switchStageToCustomPanel(.pcKeyboard)
                }
            }
            .padding(.leading, 8)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    stageModifierCap(p: p, .ctrl)
                    stageModifierCap(p: p, .alt)
                    stageModifierCap(p: p, .meta)
                    stageModifierCap(p: p, .shift)
                    stageKeycap(p: p, title: "Esc", accessibility: "Escape") {
                        desktop.sendKeyPress("Escape")
                    }
                    stageKeycap(p: p, title: "Tab", accessibility: "Tab") {
                        desktop.sendKeyPress("Tab")
                    }
                    stageKeycap(p: p, title: "Del", accessibility: L10n.tr("向前删除"), repeatable: true) {
                        desktop.sendKeyPress("Delete")
                    }
                    stageArrowIconCap(p: p, symbol: "arrow.left", accessibility: L10n.tr("左方向键")) {
                        desktop.sendKeyPress("ArrowLeft")
                    }
                    stageArrowIconCap(p: p, symbol: "arrow.down", accessibility: L10n.tr("下方向键")) {
                        desktop.sendKeyPress("ArrowDown")
                    }
                    stageArrowIconCap(p: p, symbol: "arrow.up", accessibility: L10n.tr("上方向键")) {
                        desktop.sendKeyPress("ArrowUp")
                    }
                    stageArrowIconCap(p: p, symbol: "arrow.right", accessibility: L10n.tr("右方向键")) {
                        desktop.sendKeyPress("ArrowRight")
                    }
                }
                .padding(.horizontal, 2)
                .padding(.vertical, 5)
            }

            stageHeaderIconCap(
                p: p,
                symbol: "keyboard.chevron.compact.down",
                accessibility: L10n.tr("收起键盘"),
                identifier: "stage-keyboard-dismiss"
            ) {
                withAnimation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90)) {
                    closeAllStageInputPanels()
                }
            }
            .padding(.trailing, 8)
        }
        .frame(height: 44)
        .background(p.base)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(p.outline)
                .frame(height: 0.65)
        }
    }

    private func stageCleanPcInputDrawer(p: OrbisPalette, activePanel: StageCustomInputPanel) -> some View {
        let isMac = platform == "darwin"
        let compact = containerHeightState < 450
        let shortcutsActive = activePanel == .shortcuts

        return VStack(spacing: compact ? 4 : 6) {
            HStack(spacing: 6) {
                stageHeaderIconCap(
                    p: p,
                    symbol: "globe",
                    accessibility: L10n.tr("手机输入法"),
                    identifier: "stage-keyboard-switch-ime"
                ) {
                    withAnimation(reduced ? nil : .spring(response: 0.24, dampingFraction: 0.92)) {
                        switchStageToSystemIme()
                    }
                }

                stageHeaderIconCap(
                    p: p,
                    symbol: "command",
                    active: shortcutsActive,
                    accessibility: L10n.tr("组合键"),
                    identifier: "stage-keyboard-switch-shortcuts"
                ) {
                    withAnimation(reduced ? nil : .spring(response: 0.24, dampingFraction: 0.92)) {
                        switchStageToCustomPanel(shortcutsActive ? .pcKeyboard : .shortcuts)
                    }
                }

                if activePanel == .pcKeyboard {
                    OrbisPcFunctionStripScrollView(
                        isMacHost: isMac,
                        compact: compact,
                        darkGlass: false,
                        palette: p,
                        darkHud: p,
                        idPrefix: "stage-pckey",
                        onPressKey: { wireKey in
                            desktop.sendKeyPress(wireKey)
                        }
                    )
                } else {
                    Spacer(minLength: 0)
                }

                stageHeaderIconCap(
                    p: p,
                    symbol: "keyboard.chevron.compact.down",
                    accessibility: L10n.tr("收起键盘"),
                    identifier: "stage-keyboard-dismiss"
                ) {
                    withAnimation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90)) {
                        closeAllStageInputPanels()
                    }
                }
            }
            .frame(height: compact ? 34 : 38)

            if activePanel == .pcKeyboard {
                OrbisCleanPcKeyboardGridView(
                    isMacHost: isMac,
                    stickyModifiers: desktop.stickyModifiers,
                    symbolLayerActive: $stagePcSymbolLayer,
                    compact: compact,
                    darkGlass: false,
                    palette: p,
                    darkHud: p,
                    idPrefix: "stage-pckey",
                    onPressKey: { wireKey in
                        desktop.sendKeyPress(wireKey)
                    },
                    onToggleModifier: { mod in
                        desktop.toggleModifier(mod)
                    },
                    onToggleLockModifier: { mod in
                        desktop.toggleLockModifier(mod)
                    }
                )
            } else {
                OrbisCoreShortcutsGridView(
                    isMacHost: isMac,
                    compact: compact,
                    darkGlass: false,
                    palette: p,
                    darkHud: p,
                    idPrefix: "stage-shortcut",
                    onTrigger: { item in
                        desktop.sendShortcut(item)
                    }
                )
                .padding(.vertical, compact ? 4 : 8)
            }
        }
        .padding(.horizontal, 8)
        .padding(.top, 5)
        .padding(.bottom, compact ? 4 : 8)
        .frame(maxWidth: 720)
        .frame(maxWidth: .infinity)
        .background(p.base.ignoresSafeArea(.container, edges: [.horizontal, .bottom]))
        .overlay(alignment: .top) {
            Rectangle()
                .fill(p.outline)
                .frame(height: 0.65)
                .ignoresSafeArea(.container, edges: .horizontal)
        }
        .background {
            GeometryReader { drawerGeo in
                Color.clear
                    .onAppear {
                        customDrawerHeightPt = drawerGeo.size.height
                    }
                    .onChange(of: drawerGeo.size.height) { _, nextH in
                        if abs(customDrawerHeightPt - nextH) > 0.5 {
                            customDrawerHeightPt = nextH
                        }
                    }
                    .onDisappear {
                        if customInputPanel == nil {
                            customDrawerHeightPt = 0
                        }
                    }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("stage-pc-input-drawer")
    }

    private func stageKeycap(
        p: OrbisPalette,
        title: String,
        accessibility: String,
        repeatable: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        RemoteDesktopPcKeyCapView(
            primaryLabel: title,
            role: .peripheral,
            icon: nil,
            active: false,
            locked: false,
            repeatable: repeatable,
            compact: false,
            darkGlass: false,
            palette: p,
            darkHud: p,
            accessibilityLabel: accessibility,
            identifier: "stage-imekey-\(title.lowercased())",
            onPress: action,
            onLongPress: nil
        )
        .frame(minWidth: 38, minHeight: 31, maxHeight: 31)
    }

    private func stageArrowIconCap(
        p: OrbisPalette,
        symbol: String,
        accessibility: String,
        action: @escaping () -> Void
    ) -> some View {
        let icon: RemoteDesktopPcKeyIcon = {
            switch symbol {
            case "arrow.left": return .arrowLeft
            case "arrow.down": return .arrowDown
            case "arrow.up": return .arrowUp
            default: return .arrowRight
            }
        }()
        return RemoteDesktopPcKeyCapView(
            primaryLabel: "",
            role: .peripheral,
            icon: icon,
            active: false,
            locked: false,
            repeatable: true,
            compact: false,
            darkGlass: false,
            palette: p,
            darkHud: p,
            accessibilityLabel: accessibility,
            identifier: "stage-imearrow-\(symbol)",
            onPress: action,
            onLongPress: nil
        )
        .frame(width: 33, height: 31)
    }

    private func stageModifierCap(p: OrbisPalette, _ modifier: RemoteDesktopModifier) -> some View {
        let armed = desktop.stickyModifiers.isArmed(modifier)
        let locked = desktop.stickyModifiers.isLocked(modifier)
        let label = modifier.keycapLabel(platform: platform)
        return RemoteDesktopPcKeyCapView(
            primaryLabel: label,
            role: .peripheral,
            icon: nil,
            active: armed,
            locked: locked,
            repeatable: false,
            compact: false,
            darkGlass: false,
            palette: p,
            darkHud: p,
            accessibilityLabel: label,
            identifier: "stage-imemod-\(modifier.rawValue)",
            onPress: {
                OrbisHaptics.selectionChanged()
                desktop.toggleModifier(modifier)
            },
            onLongPress: {
                OrbisHaptics.commit()
                desktop.toggleLockModifier(modifier)
            }
        )
        .frame(minWidth: 40, minHeight: 31, maxHeight: 31)
    }

    // MARK: - Opaque Porcelain Curtain Overlays (Zero Unresized Frame Leak)

    private func stageCurtainOverlay(p: OrbisPalette) -> some View {
        ZStack {
            p.base
            if let target = desktop.stageSwitchingTarget, desktop.stageSwitchingOverlayVisible {
                VStack(spacing: 16) {
                    StageAppIconBadge(
                        appId: target.appId,
                        bundleId: target.bundleId,
                        appName: target.appName,
                        iconPngBase64: target.iconPngBase64,
                        size: 72,
                        cornerRadius: 18
                    )
                    .padding(10)
                    .stagePorcelainSurface(
                        RoundedRectangle(cornerRadius: 26, style: .continuous),
                        palette: p,
                        inset: false,
                        intensity: 0.65
                    )

                    HStack(spacing: 8) {
                        OrbisStatusDot(tone: p.accent, working: true)
                        Text(target.appName.isEmpty ? L10n.tr("正在切换…") : L10n.tr("正在打开 {0}…", target.appName))
                            .font(.orbisBody(.medium))
                            .foregroundStyle(p.secondary)
                            .lineLimit(1)
                    }
                }
                .padding(24)
            } else if !desktop.hasReceivedFrame {
                VStack(spacing: 14) {
                    if desktop.isStarting {
                        OrbisStatusDot(tone: p.accent, working: true)
                    } else if desktop.activeSessionId == nil {
                        Button {
                            OrbisHaptics.selectionChanged()
                            _ = desktop.startSession()
                        } label: {
                            Text(L10n.tr("重新连接"))
                                .font(.orbisBody(.semibold))
                                .foregroundStyle(p.accent)
                                .padding(.horizontal, 22)
                                .frame(minHeight: 44)
                        }
                        .buttonStyle(StagePorcelainButtonStyle(shape: Capsule(), palette: p, selected: false, intensity: 0.6))
                    }
                }
            }
        }
        .transition(.asymmetric(insertion: .identity, removal: .opacity))
    }

    // MARK: - Viewport & Keyboard Sync

    private func syncViewportSize(_ size: CGSize) {
        guard size.width >= 80, size.height >= 80 else { return }
        if abs(canvasViewportSize.width - size.width) > 0.5 || abs(canvasViewportSize.height - size.height) > 0.5 {
            canvasViewportSize = size
        }
        let ws = hostingWindowBox.probeView?.window?.windowScene
        let screenSize = ws?.screen.bounds.size ?? .zero
        let actState = ws?.activationState.rawValue ?? -1
        let owns = ownsActiveStageViewport
        stageSceneLogger.debug(
            "syncViewport canvas=\(Int(size.width), privacy: .public)x\(Int(size.height), privacy: .public) screen=\(Int(screenSize.width), privacy: .public)x\(Int(screenSize.height), privacy: .public) vBar=\(String(describing: systemVerticalBarEdge), privacy: .public) act=\(actState, privacy: .public) owns=\(owns, privacy: .public)"
        )
        guard owns else { return }
        let rawScale = Double(ws?.screen.scale ?? displayScale)
        let clampedScale = min(4.0, max(1.0, rawScale.isFinite ? rawScale : 2.0))
        desktop.updateStageViewport(
            width: Double(size.width),
            height: Double(size.height),
            scale: clampedScale
        )
    }

    private func updateKeyboardHeight(from note: Notification, hiding: Bool) {
        if hiding {
            let hadVisibleSoftwareKeyboard = keyboardVisibleHeight > 1
            composingPreview = ""
            withAnimation(reduced ? nil : .easeOut(duration: 0.2)) {
                keyboardVisibleHeight = 0
                if hadVisibleSoftwareKeyboard && keyboardFocused {
                    keyboardFocused = false
                }
            }
            return
        }
        guard let endFrame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else {
            return
        }
        let overlap: CGFloat
        if let probeView = hostingWindowBox.probeView,
           let window = probeView.window {
            let kbInWindow = window.convert(endFrame, from: window.screen.coordinateSpace)
            overlap = max(0, window.bounds.maxY - kbInWindow.minY)
        } else {
            let windowScene = UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .first(where: { $0.activationState == .foregroundActive })
                ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
            let screenHeight = windowScene?.screen.bounds.height ?? UIScreen.main.bounds.height
            overlap = max(0, screenHeight - endFrame.minY)
        }
        withAnimation(reduced ? nil : .easeOut(duration: 0.22)) {
            keyboardVisibleHeight = overlap
        }
    }
}

// MARK: - Unified Stage Bar File & Workspace Disc Button

private struct StageWorkspaceMenuDiscButton: View {
    @EnvironmentObject private var overlay: OrbisOverlay
    @State private var anchor = OrbisAnchor()
    @State private var longPressedInTouch = false

    let palette: OrbisPalette
    let size: CGFloat
    let controlEnabled: Bool
    let fileInputBusy: Bool
    let supportsSharedWorkspace: Bool
    let sharedWorkspaceOpen: Bool
    let items: () -> [OrbisMenuItem]
    let onOpenSharedWorkspace: () -> Void

    private var isDisabled: Bool {
        !supportsSharedWorkspace && (!controlEnabled || fileInputBusy)
    }

    private var symbolName: String {
        if sharedWorkspaceOpen { return "folder.fill" }
        if supportsSharedWorkspace { return "folder" }
        return "paperclip"
    }

    private var labelText: String {
        supportsSharedWorkspace ? L10n.tr("文件与工作区") : L10n.tr("输入图片或文件")
    }

    var body: some View {
        Button {
            if longPressedInTouch {
                longPressedInTouch = false
                return
            }
            if !controlEnabled && supportsSharedWorkspace {
                OrbisHaptics.selectionChanged()
                onOpenSharedWorkspace()
            } else {
                overlay.showMenu(items(), from: anchor.frame)
            }
        } label: {
            Image(systemName: symbolName)
                .font(.system(size: size >= 36 ? 14.5 : 14.0, weight: .semibold))
                .foregroundStyle(isDisabled ? palette.faint : (sharedWorkspaceOpen ? palette.accent : palette.secondary))
                .frame(width: size, height: size)
        }
        .buttonStyle(
            StagePorcelainButtonStyle(
                shape: Circle(),
                palette: palette,
                selected: sharedWorkspaceOpen,
                intensity: isDisabled ? 0 : 0.4
            )
        )
        .orbisAnchor(anchor)
        .disabled(isDisabled)
        .simultaneousGesture(
            LongPressGesture(minimumDuration: 0.32)
                .onEnded { _ in
                    guard supportsSharedWorkspace, !isDisabled else { return }
                    longPressedInTouch = true
                    OrbisHaptics.commit()
                    onOpenSharedWorkspace()
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(220))
                        longPressedInTouch = false
                    }
                }
        )
        .accessibilityLabel(labelText)
        .accessibilityAddTraits(sharedWorkspaceOpen ? .isSelected : [])
    }
}

// MARK: - VITALITY-02 Sliding-Recess Porcelain Segmented Control

struct StageSlidingSegmentedOption<ID: Hashable>: Identifiable {
    let id: ID
    let title: String
}

struct StageSlidingSegmentedControl<ID: Hashable>: View {
    @Environment(\.orbisReduceMotion) private var reduced
    let palette: OrbisPalette
    let options: [StageSlidingSegmentedOption<ID>]
    let selection: ID
    var trackCorner: CGFloat = 14
    var slotCorner: CGFloat = 10.5
    var minHeight: CGFloat = 36
    var trackPadding: CGFloat = 3.5
    let onSelect: (ID) -> Void

    @Namespace private var recessNamespace

    var body: some View {
        let trackShape = RoundedRectangle(cornerRadius: trackCorner, style: .continuous)
        let slotShape = RoundedRectangle(cornerRadius: slotCorner, style: .continuous)

        HStack(spacing: 4) {
            ForEach(options) { option in
                let isSelected = option.id == selection
                Button {
                    guard !isSelected else { return }
                    OrbisHaptics.selectionChanged()
                    withAnimation(reduced ? nil : InteractionMotion.glyphRelease) {
                        onSelect(option.id)
                    }
                } label: {
                    Text(option.title)
                        .font(.orbisLabel(isSelected ? .semibold : .medium))
                        .foregroundStyle(isSelected ? palette.accent : palette.secondary)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, minHeight: minHeight)
                        .background {
                            if isSelected {
                                slotShape
                                    .fill(
                                        palette.base
                                            .shadow(.inner(color: palette.shadow.opacity(palette.shadeOpacity * 0.72), radius: 2.5, x: 2.0, y: 2.0))
                                            .shadow(.inner(color: palette.light.opacity(palette.highlightOpacity * 0.72), radius: 2.5, x: -2.0, y: -2.0))
                                    )
                                    .matchedGeometryEffect(id: "stage-sliding-recess", in: recessNamespace)
                            }
                        }
                        .contentShape(slotShape)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }
        }
        .padding(trackPadding)
        .stagePorcelainSurface(trackShape, palette: palette, inset: false, intensity: 0.42)
    }
}

// MARK: - Sculpted Porcelain Control Center Stage More Sheet (ADR-0139 §6 / ADR-0125 / ADR-0109)

private struct StageMoreSheet: View {
    @ObservedObject var desktop: RemoteDesktopController
    var supportsSharedWorkspace: Bool = false
    var onOpenSharedWorkspace: (() -> Void)? = nil
    var onOpenBarcodeScanner: (() -> Void)? = nil
    var onOpenSignaturePad: (() -> Void)? = nil
    var onScanScreenQr: (() -> Void)? = nil
    let onSwitchToChat: () -> Void
    let onDismiss: () -> Void
    let onDisconnect: () -> Void

    @Environment(\.colorScheme) private var scheme

    private var canQuitActiveStageApp: Bool {
        guard desktop.isStageModeActive,
              let activeStage = desktop.stageState,
              (activeStage.activePid != nil || activeStage.activeBundleId != nil || activeStage.activeWindowId != nil) else {
            return false
        }
        return !isStageProtectedShellApp(
            bundleId: activeStage.activeBundleId,
            appId: nil,
            appName: activeStage.activeAppName
        )
    }

    var body: some View {
        let p = stagePorcelainPalette(scheme)
        let cardShape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        let cardRimGradient = LinearGradient(
            stops: [
                .init(color: p.light.opacity(p.dark ? 0.28 : 0.70), location: 0.0),
                .init(color: p.outline.opacity(p.dark ? 0.44 : 0.56), location: 1.0),
            ],
            startPoint: .top,
            endPoint: .bottom
        )
        let focusTitle = desktop.isStageModeActive ? desktop.currentStageDisplayTitle : L10n.tr("桌面模式")
        let focusStatusLabel: String = {
            if !desktop.controlEnabled { return L10n.tr("仅查看") }
            if desktop.isStageModeActive && desktop.hasStageSecondaryWindow { return L10n.tr("双窗分屏") }
            return desktop.isStageModeActive ? L10n.tr("原生模式") : L10n.tr("桌面模式")
        }()
        let focusDotColor: Color = {
            if !desktop.controlEnabled { return p.secondary }
            if desktop.isStageModeActive && desktop.hasStageSecondaryWindow { return p.success }
            return p.accent
        }()
        let hasSplit = desktop.hasStageSecondaryWindow
        let hasQuit = canQuitActiveStageApp

        VStack(spacing: 0) {
            ZStack {
                Color.clear
                StageRecessedGrip(palette: p, width: 38, height: 4)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 26)
            .contentShape(Rectangle())

            ScrollView {
                VStack(alignment: .leading, spacing: 9) {
                    // 1. Open Architectural Header (Directly on Porcelain Base — No Outer Box)
                    HStack(spacing: 10) {
                        if desktop.isStageModeActive {
                            StageAppIconBadge(
                                appId: desktop.currentStageAppId,
                                bundleId: desktop.currentStageBundleId,
                                appName: desktop.currentStageAppName,
                                iconPngBase64: desktop.currentStageIconPngBase64,
                                size: 36,
                                cornerRadius: 10
                            )
                        } else {
                            Image(systemName: "desktopcomputer")
                                .font(.system(size: 17, weight: .semibold))
                                .foregroundStyle(p.accent)
                                .frame(width: 36, height: 36)
                                .background(p.lift, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .strokeBorder(cardRimGradient, lineWidth: 0.7)
                                )
                        }

                        VStack(alignment: .leading, spacing: 1.5) {
                            Text(focusTitle)
                                .font(.orbisBody(.semibold))
                                .foregroundStyle(p.text)
                                .lineLimit(1)
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(focusDotColor)
                                    .frame(width: 5.5, height: 5.5)
                                Text(focusStatusLabel)
                                    .font(.orbisCaption(.medium))
                                    .foregroundStyle(p.secondary)
                                    .lineLimit(1)
                            }
                        }

                        Spacer(minLength: 4)

                        Button {
                            OrbisHaptics.selectionChanged()
                            onSwitchToChat()
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "bubble.left")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(p.accent)
                                Text(L10n.tr("切到对话"))
                                    .font(.orbisLabel(.semibold))
                                    .foregroundStyle(p.text)
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            .padding(.horizontal, 12)
                            .frame(minHeight: 32)
                            .background(p.lift, in: Capsule())
                            .overlay(Capsule().strokeBorder(cardRimGradient, lineWidth: 0.7))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("stage-more-chat")
                    }
                    .orbisMicroStagger(index: 0)

                    // 2. Hero Display Mode Switcher (Authoritative Sliding Recess Directly on Porcelain)
                    StageSlidingSegmentedControl(
                        palette: p,
                        options: [
                            StageSlidingSegmentedOption(id: true, title: L10n.tr("原生模式")),
                            StageSlidingSegmentedOption(id: false, title: L10n.tr("桌面模式")),
                        ],
                        selection: desktop.isStageModeActive,
                        trackCorner: 14,
                        slotCorner: 11,
                        minHeight: 35
                    ) { isStage in
                        desktop.setStageMode(isStage ? .stage : .desktop)
                        onDismiss()
                    }
                    .orbisMicroStagger(index: 1)

                    // 3. Hardware Control 2x2 Grid (Sound | Privacy, Mic | Camera + Live Flip Strip)
                    VStack(spacing: 8) {
                        if desktop.supportsDesktopStage {
                            HStack(spacing: 9) {
                                hardwareTile(
                                    p: p,
                                    rim: cardRimGradient,
                                    symbol: desktop.audioEnabled ? "speaker.wave.2" : "speaker.slash",
                                    title: L10n.tr("电脑声音"),
                                    statusText: desktop.audioEnabled ? L10n.tr("开") : L10n.tr("静音"),
                                    isOn: Binding(
                                        get: { desktop.audioEnabled },
                                        set: { desktop.setAudioEnabled($0) }
                                    ),
                                    activeTint: p.accent,
                                    accessibilityLabel: L10n.tr("电脑声音")
                                )

                                hardwareTile(
                                    p: p,
                                    rim: cardRimGradient,
                                    symbol: "eye.slash",
                                    title: L10n.tr("隐私黑屏"),
                                    statusText: desktop.stagePrivacyCover ? L10n.tr("开") : L10n.tr("关"),
                                    isOn: Binding(
                                        get: { desktop.stagePrivacyCover },
                                        set: { desktop.setStagePrivacyCover($0) }
                                    ),
                                    activeTint: p.accent,
                                    accessibilityLabel: L10n.tr("物理屏隐私黑屏")
                                )
                                .accessibilityElement(children: .contain)
                                .accessibilityIdentifier("stage-privacy-cover-toggle")
                            }
                        } else {
                            wideToggleTile(
                                p: p,
                                rim: cardRimGradient,
                                symbol: desktop.audioEnabled ? "speaker.wave.2" : "speaker.slash",
                                title: L10n.tr("电脑声音"),
                                subtitle: desktop.audioEnabled ? L10n.tr("开") : L10n.tr("静音"),
                                isOn: Binding(
                                    get: { desktop.audioEnabled },
                                    set: { desktop.setAudioEnabled($0) }
                                ),
                                activeTint: p.accent
                            )
                        }

                        if desktop.controlEnabled || desktop.micEnabled || desktop.cameraEnabled {
                            let micSupported = desktop.stateSnapshot?.micSupported != false
                            let micStatus: String = {
                                if !micSupported { return L10n.tr("待检测") }
                                return desktop.micEnabled ? L10n.tr("收音中") : L10n.tr("关")
                            }()
                            let camSupported = desktop.stateSnapshot?.cameraSupported != false
                            let camStatus: String = {
                                if !camSupported { return L10n.tr("待检测") }
                                if desktop.cameraEnabled {
                                    return desktop.cameraFacing == .back ? L10n.tr("后置") : L10n.tr("前置")
                                }
                                return L10n.tr("关")
                            }()
                            HStack(spacing: 9) {
                                hardwareTile(
                                    p: p,
                                    rim: cardRimGradient,
                                    symbol: desktop.micEnabled ? "mic.fill" : "mic",
                                    title: L10n.tr("手机麦克风"),
                                    statusText: micStatus,
                                    isOn: Binding(
                                        get: { desktop.micEnabled },
                                        set: { desktop.setMicEnabled($0) }
                                    ),
                                    activeTint: p.success,
                                    accessibilityLabel: L10n.tr("手机麦克风")
                                )
                                .accessibilityElement(children: .contain)
                                .accessibilityIdentifier("stage-virtual-mic-toggle")

                                hardwareTile(
                                    p: p,
                                    rim: cardRimGradient,
                                    symbol: desktop.cameraEnabled ? "video.fill" : "video",
                                    title: L10n.tr("手机摄像头"),
                                    statusText: camStatus,
                                    isOn: Binding(
                                        get: { desktop.cameraEnabled },
                                        set: { desktop.setCameraEnabled($0) }
                                    ),
                                    activeTint: p.success,
                                    accessibilityLabel: L10n.tr("手机摄像头")
                                )
                                .accessibilityElement(children: .contain)
                                .accessibilityIdentifier("stage-virtual-camera-toggle")
                            }

                            if desktop.cameraEnabled {
                                let facingText = desktop.cameraFacing == .back
                                    ? L10n.tr("正在传输后置画面")
                                    : L10n.tr("正在传输前置画面")
                                let devSuffix = desktop.cameraDeviceName.map { " · \($0)" } ?? ""
                                HStack(spacing: 8) {
                                    Circle()
                                        .fill(p.success)
                                        .frame(width: 7, height: 7)
                                    Text(facingText + devSuffix)
                                        .font(.orbisCaption(.medium))
                                        .foregroundStyle(p.text)
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    Button {
                                        OrbisHaptics.selectionChanged()
                                        desktop.switchCameraFacing()
                                    } label: {
                                        HStack(spacing: 4) {
                                            Image(systemName: "arrow.triangle.2.circlepath.camera")
                                                .font(.system(size: 11.5, weight: .semibold))
                                            Text(L10n.tr("切换镜头"))
                                                .font(.orbisCaption(.semibold))
                                        }
                                        .foregroundStyle(p.accent)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(p.base, in: Capsule())
                                        .overlay(Capsule().strokeBorder(p.outline.opacity(0.55), lineWidth: 0.6))
                                    }
                                    .buttonStyle(.plain)
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .background(p.lift, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                                        .strokeBorder(cardRimGradient, lineWidth: 0.7)
                                )
                            }
                        }
                    }
                    .orbisMicroStagger(index: 2)

                    // 4. Precision Inline Controls Card (Label Left, Compact Sliding Pill Right)
                    VStack(spacing: 0) {
                        HStack(spacing: 8) {
                            Text(L10n.tr("触控方式"))
                                .font(.orbisBody(.medium))
                                .foregroundStyle(p.text)
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                            Spacer(minLength: 6)
                            StageSlidingSegmentedControl(
                                palette: p,
                                options: [
                                    StageSlidingSegmentedOption(id: RemoteDesktopPointerMode.direct, title: L10n.tr("直点")),
                                    StageSlidingSegmentedOption(id: RemoteDesktopPointerMode.trackpad, title: L10n.tr("触控板")),
                                ],
                                selection: desktop.pointerMode,
                                trackCorner: 11,
                                slotCorner: 8,
                                minHeight: 29
                            ) { nextMode in
                                desktop.setPointerMode(nextMode)
                            }
                            .frame(width: 170)
                        }
                        .padding(.leading, 14)
                        .padding(.trailing, 9)
                        .padding(.vertical, 7)

                        Rectangle()
                            .fill(p.outline.opacity(0.55))
                            .frame(height: 0.55)
                            .padding(.horizontal, 14)

                        HStack(spacing: 8) {
                            Text(L10n.tr("画质"))
                                .font(.orbisBody(.medium))
                                .foregroundStyle(p.text)
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                            Spacer(minLength: 6)
                            StageSlidingSegmentedControl(
                                palette: p,
                                options: RemoteDesktopQualityPreset.allCases.map {
                                    StageSlidingSegmentedOption(id: $0, title: $0.localizedTitle)
                                },
                                selection: desktop.quality,
                                trackCorner: 11,
                                slotCorner: 8,
                                minHeight: 29
                            ) { preset in
                                desktop.setQuality(preset)
                            }
                            .frame(width: 170)
                        }
                        .padding(.leading, 14)
                        .padding(.trailing, 9)
                        .padding(.vertical, 7)
                    }
                    .background(p.lift, in: cardShape)
                    .overlay(cardShape.strokeBorder(cardRimGradient, lineWidth: 0.7))
                    .orbisMicroStagger(index: 3)

                    // 5. Unified Porcelain Tools Card (Workspace + Split Clipboard Actions)
                    VStack(spacing: 0) {
                        if supportsSharedWorkspace, let openWs = onOpenSharedWorkspace {
                            let docName = desktop.isStageModeActive
                                ? stageActiveDocumentDisplayName(desktop.currentStageDocumentPath)
                                : nil
                            Button {
                                OrbisHaptics.selectionChanged()
                                openWs()
                            } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: "folder")
                                        .font(.system(size: 14, weight: .semibold))
                                        .foregroundStyle(p.accent)
                                    Text(L10n.tr("电脑工作区"))
                                        .font(.orbisBody(.medium))
                                        .foregroundStyle(p.text)
                                        .lineLimit(1)
                                        .fixedSize(horizontal: true, vertical: false)
                                    Spacer(minLength: 4)
                                    if let docName, !docName.isEmpty {
                                        Text(docName)
                                            .font(.orbisCaption(.medium))
                                            .foregroundStyle(p.accent)
                                            .lineLimit(1)
                                            .frame(maxWidth: 124)
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 2.5)
                                            .background(p.base, in: Capsule())
                                            .overlay(Capsule().strokeBorder(p.outline.opacity(0.55), lineWidth: 0.6))
                                    }
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 12, weight: .semibold))
                                        .foregroundStyle(p.secondary)
                                }
                                .padding(.horizontal, 14)
                                .padding(.vertical, 8)
                                .frame(maxWidth: .infinity, minHeight: 42)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("stage-more-workspace")

                            Rectangle()
                                .fill(p.outline.opacity(0.55))
                                .frame(height: 0.55)
                                .padding(.horizontal, 14)
                        }

                        if let onScanScreenQr {
                            Button {
                                OrbisHaptics.selectionChanged()
                                onScanScreenQr()
                            } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: "qrcode")
                                        .font(.system(size: 14, weight: .semibold))
                                        .foregroundStyle(p.accent)
                                        .frame(width: 22)
                                    Text(L10n.tr("识别屏幕码"))
                                        .font(.orbisLabel(.medium))
                                        .foregroundStyle(p.text)
                                    Spacer(minLength: 8)
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 12, weight: .semibold))
                                        .foregroundStyle(p.faint)
                                }
                                .padding(.horizontal, 14)
                                .frame(minHeight: 42)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("stage-more-screen-qr")

                            Rectangle()
                                .fill(p.outline.opacity(0.55))
                                .frame(height: 0.55)
                                .padding(.horizontal, 14)
                        }

                        if onOpenBarcodeScanner != nil || onOpenSignaturePad != nil {
                            HStack(spacing: 0) {
                                if let onOpenBarcodeScanner {
                                    Button {
                                        OrbisHaptics.selectionChanged()
                                        onOpenBarcodeScanner()
                                    } label: {
                                        HStack(spacing: 6) {
                                            Image(systemName: "qrcode.viewfinder")
                                                .font(.system(size: 14, weight: .semibold))
                                                .foregroundStyle(desktop.controlEnabled ? p.accent : p.faint)
                                            Text(L10n.tr("扫码输入"))
                                                .font(.orbisLabel(.medium))
                                                .foregroundStyle(desktop.controlEnabled ? p.text : p.faint)
                                                .lineLimit(1)
                                        }
                                        .frame(maxWidth: .infinity, minHeight: 42)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(!desktop.controlEnabled)
                                }

                                if onOpenBarcodeScanner != nil && onOpenSignaturePad != nil {
                                    Rectangle()
                                        .fill(p.outline.opacity(0.55))
                                        .frame(width: 0.55, height: 22)
                                }

                                if let onOpenSignaturePad {
                                    Button {
                                        OrbisHaptics.selectionChanged()
                                        onOpenSignaturePad()
                                    } label: {
                                        HStack(spacing: 6) {
                                            Image(systemName: "signature")
                                                .font(.system(size: 14, weight: .semibold))
                                                .foregroundStyle(desktop.controlEnabled ? p.accent : p.faint)
                                            Text(L10n.tr("手写签名"))
                                                .font(.orbisLabel(.medium))
                                                .foregroundStyle(desktop.controlEnabled ? p.text : p.faint)
                                                .lineLimit(1)
                                        }
                                        .frame(maxWidth: .infinity, minHeight: 42)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(!desktop.controlEnabled)
                                }
                            }

                            Rectangle()
                                .fill(p.outline.opacity(0.55))
                                .frame(height: 0.55)
                                .padding(.horizontal, 14)
                        }

                        Button {
                            OrbisHaptics.selectionChanged()
                            desktop.setClipboardSyncEnabled(!desktop.clipboardSyncEnabled)
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "doc.on.clipboard")
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(desktop.clipboardSyncEnabled ? p.accent : p.secondary)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(L10n.tr("同步电脑剪贴板"))
                                        .font(.orbisLabel(.medium))
                                        .foregroundStyle(p.text)
                                        .lineLimit(1)
                                    Text(desktop.clipboardSyncEnabled ? L10n.tr("电脑复制后自动同步到手机") : L10n.tr("已关闭"))
                                        .font(.orbisCaption(.regular))
                                        .foregroundStyle(p.secondary)
                                        .lineLimit(1)
                                }
                                Spacer(minLength: 8)
                                Text(desktop.clipboardSyncEnabled ? L10n.tr("开") : L10n.tr("关"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(desktop.clipboardSyncEnabled ? p.accent : p.secondary)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 3)
                                    .background(
                                        desktop.clipboardSyncEnabled ? p.accent.opacity(0.14) : p.base,
                                        in: Capsule()
                                    )
                            }
                            .padding(.horizontal, 14)
                            .frame(maxWidth: .infinity, minHeight: 46)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    .background(p.lift, in: cardShape)
                    .overlay(cardShape.strokeBorder(cardRimGradient, lineWidth: 0.7))
                    .orbisMicroStagger(index: 4)

                    // 6. Contextual Window & Session Exit Footer (Zero Duplicate Red Power Bars)
                    VStack(spacing: 8) {
                        let disconnectShape = RoundedRectangle(cornerRadius: 14, style: .continuous)
                        let disconnectFill = p.error.opacity(p.dark ? 0.14 : 0.055)
                        let disconnectStroke = p.error.opacity(p.dark ? 0.34 : 0.24)

                        if hasSplit {
                            HStack(spacing: 9) {
                                actionPillButton(
                                    p: p,
                                    rim: cardRimGradient,
                                    symbol: "rectangle.compress.vertical",
                                    title: L10n.tr("退出分屏"),
                                    iconTint: p.accent,
                                    textTint: p.text,
                                    disabled: !desktop.controlEnabled
                                ) {
                                    _ = desktop.unsnapSecondaryStageWindow()
                                    onDismiss()
                                }
                                .accessibilityIdentifier("stage-more-unsnap")

                                if hasQuit, let activeStage = desktop.stageState {
                                    actionPillButton(
                                        p: p,
                                        rim: cardRimGradient,
                                        symbol: "xmark",
                                        title: L10n.tr("结束应用"),
                                        iconTint: p.secondary,
                                        textTint: p.text,
                                        disabled: !desktop.controlEnabled
                                    ) {
                                        _ = desktop.quitStageApp(
                                            windowId: activeStage.activeWindowId,
                                            pid: activeStage.activePid,
                                            bundleId: activeStage.activeBundleId,
                                            appId: activeStage.activeBundleId,
                                            appName: activeStage.activeAppName
                                        )
                                        onDismiss()
                                    }
                                    .accessibilityLabel(L10n.tr("结束当前应用与后台"))
                                    .accessibilityIdentifier("stage-more-quit-app")
                                }
                            }

                            Button {
                                OrbisHaptics.commit()
                                onDisconnect()
                            } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: "power")
                                        .font(.system(size: 13.5, weight: .semibold))
                                    Text(L10n.tr("关闭会话"))
                                        .font(.orbisLabel(.semibold))
                                }
                                .foregroundStyle(p.error)
                                .frame(maxWidth: .infinity, minHeight: 40)
                                .background(p.lift, in: disconnectShape)
                                .background(disconnectFill, in: disconnectShape)
                                .overlay(disconnectShape.strokeBorder(disconnectStroke, lineWidth: 0.75))
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("stage-disconnect")
                        } else if hasQuit, let activeStage = desktop.stageState {
                            HStack(spacing: 9) {
                                actionPillButton(
                                    p: p,
                                    rim: cardRimGradient,
                                    symbol: "xmark",
                                    title: L10n.tr("结束应用"),
                                    iconTint: p.secondary,
                                    textTint: p.text,
                                    disabled: !desktop.controlEnabled
                                ) {
                                    _ = desktop.quitStageApp(
                                        windowId: activeStage.activeWindowId,
                                        pid: activeStage.activePid,
                                        bundleId: activeStage.activeBundleId,
                                        appId: activeStage.activeBundleId,
                                        appName: activeStage.activeAppName
                                    )
                                    onDismiss()
                                }
                                .accessibilityLabel(L10n.tr("结束当前应用与后台"))
                                .accessibilityIdentifier("stage-more-quit-app")

                                Button {
                                    OrbisHaptics.commit()
                                    onDisconnect()
                                } label: {
                                    HStack(spacing: 5) {
                                        Image(systemName: "power")
                                            .font(.system(size: 13, weight: .semibold))
                                        Text(L10n.tr("关闭会话"))
                                            .font(.orbisLabel(.semibold))
                                            .lineLimit(1)
                                    }
                                    .foregroundStyle(p.error)
                                    .padding(.horizontal, 10)
                                    .frame(maxWidth: .infinity, minHeight: 40)
                                    .background(p.lift, in: disconnectShape)
                                    .background(disconnectFill, in: disconnectShape)
                                    .overlay(disconnectShape.strokeBorder(disconnectStroke, lineWidth: 0.75))
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("stage-disconnect")
                            }
                        } else {
                            Button {
                                OrbisHaptics.commit()
                                onDisconnect()
                            } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: "power")
                                        .font(.system(size: 13.5, weight: .semibold))
                                    Text(L10n.tr("关闭会话"))
                                        .font(.orbisLabel(.semibold))
                                }
                                .foregroundStyle(p.error)
                                .frame(maxWidth: .infinity, minHeight: 40)
                                .background(p.lift, in: disconnectShape)
                                .background(disconnectFill, in: disconnectShape)
                                .overlay(disconnectShape.strokeBorder(disconnectStroke, lineWidth: 0.75))
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("stage-disconnect")
                        }
                    }
                    .orbisMicroStagger(index: 5)
                }
                .padding(.horizontal, 18)
                .padding(.top, 0)
                .padding(.bottom, 16)
                .frame(maxWidth: 560)
                .frame(maxWidth: .infinity, alignment: .center)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(p.base.ignoresSafeArea())
        .environment(\.orbisAppearance, OrbisAppearance.mist.rawValue)
    }

    @ViewBuilder
    private func hardwareTile(
        p: OrbisPalette,
        rim: LinearGradient,
        symbol: String,
        title: String,
        statusText: String,
        isOn: Binding<Bool>,
        activeTint: Color,
        accessibilityLabel: String
    ) -> some View {
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        let checked = isOn.wrappedValue
        let badgeBg = checked ? activeTint.opacity(p.dark ? 0.20 : 0.11) : p.base

        VStack(alignment: .leading, spacing: 8) {
            HStack {
                ZStack {
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(badgeBg)
                        .frame(width: 30, height: 30)
                    Image(systemName: symbol)
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(checked ? activeTint : p.secondary)
                }
                Spacer(minLength: 6)
                Toggle("", isOn: isOn)
                    .toggleStyle(NeuCompactToggleStyle(label: accessibilityLabel))
            }
            HStack(spacing: 6) {
                Text(title)
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(p.text)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(statusText)
                    .font(.orbisCaption(.medium))
                    .foregroundStyle(checked ? activeTint : p.secondary)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(p.lift, in: shape)
        .background(checked ? activeTint.opacity(p.dark ? 0.12 : 0.048) : Color.clear, in: shape)
        .overlay {
            if checked {
                shape.strokeBorder(activeTint.opacity(p.dark ? 0.34 : 0.20), lineWidth: 0.75)
            } else {
                shape.strokeBorder(rim, lineWidth: 0.7)
            }
        }
        .contentShape(shape)
        .onTapGesture {
            OrbisHaptics.selectionChanged()
            isOn.wrappedValue.toggle()
        }
    }

    @ViewBuilder
    private func wideToggleTile(
        p: OrbisPalette,
        rim: LinearGradient,
        symbol: String,
        title: String,
        subtitle: String?,
        isOn: Binding<Bool>,
        activeTint: Color
    ) -> some View {
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        let checked = isOn.wrappedValue
        let badgeBg = checked ? activeTint.opacity(p.dark ? 0.20 : 0.11) : p.base

        HStack(spacing: 11) {
            ZStack {
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(badgeBg)
                    .frame(width: 32, height: 32)
                Image(systemName: symbol)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(checked ? activeTint : p.secondary)
            }
            VStack(alignment: .leading, spacing: 1.5) {
                Text(title)
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(p.text)
                    .lineLimit(1)
                if let subtitle, !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.orbisCaption())
                        .foregroundStyle(checked ? activeTint : p.secondary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            Toggle("", isOn: isOn)
                .toggleStyle(NeuCompactToggleStyle(label: title))
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(p.lift, in: shape)
        .background(checked ? activeTint.opacity(p.dark ? 0.12 : 0.048) : Color.clear, in: shape)
        .overlay {
            if checked {
                shape.strokeBorder(activeTint.opacity(p.dark ? 0.34 : 0.20), lineWidth: 0.75)
            } else {
                shape.strokeBorder(rim, lineWidth: 0.7)
            }
        }
        .contentShape(shape)
        .onTapGesture {
            OrbisHaptics.selectionChanged()
            isOn.wrappedValue.toggle()
        }
    }

    private func actionPillButton(
        p: OrbisPalette,
        rim: LinearGradient,
        symbol: String,
        title: String,
        iconTint: Color,
        textTint: Color,
        disabled: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return Button {
            OrbisHaptics.selectionChanged()
            action()
        } label: {
            HStack(spacing: 5) {
                Image(systemName: symbol)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(disabled ? p.faint : iconTint)
                Text(title)
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(disabled ? p.faint : textTint)
                    .lineLimit(1)
            }
            .padding(.horizontal, 10)
            .frame(maxWidth: .infinity, minHeight: 40)
            .background(p.lift, in: shape)
            .overlay(shape.strokeBorder(rim, lineWidth: 0.7))
        }
        .buttonStyle(.plain)
        .disabled(disabled)
    }
}

// MARK: - Wireless Barcode & QR Scanner Sheet ("扫码输入")

struct PhoneBarcodeScannerSheet: View {
    let onTypeToCursor: (String) -> Void
    let onCopyToComputerClipboard: (String) -> Void
    let onDismiss: () -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var torchEnabled = false
    @State private var autoType = true
    @State private var lastScanned: String? = nil
    @State private var lastSentAt: TimeInterval = 0

    var body: some View {
        let p = stagePorcelainPalette(scheme)
        NavigationStack {
            VStack(spacing: 12) {
                ZStack {
                    PhoneBarcodeCameraView(
                        torchEnabled: torchEnabled,
                        onBarcode: { value in
                            let now = Date().timeIntervalSinceReferenceDate
                            if value == lastScanned && (now - lastSentAt) < 1.8 {
                                return
                            }
                            lastScanned = value
                            OrbisHaptics.selectionChanged()
                            if autoType {
                                lastSentAt = now
                                onTypeToCursor(value)
                            }
                        }
                    )
                    .aspectRatio(1.35, contentMode: .fit)
                    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))

                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(Color.white.opacity(0.82), lineWidth: 2)
                        .frame(width: 210, height: 128)
                }

                HStack(spacing: 10) {
                    Button {
                        OrbisHaptics.selectionChanged()
                        torchEnabled.toggle()
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: torchEnabled ? "flashlight.on.fill" : "flashlight.off.fill")
                                .font(.system(size: 13, weight: .semibold))
                            Text(torchEnabled ? L10n.tr("手电筒已开") : L10n.tr("手电筒"))
                                .font(.orbisLabel(.medium))
                        }
                        .foregroundStyle(torchEnabled ? p.accent : p.text)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(p.lift, in: Capsule())
                        .overlay(Capsule().strokeBorder(p.outline.opacity(0.55), lineWidth: 0.7))
                    }
                    .buttonStyle(.plain)

                    Spacer()

                    Toggle(isOn: $autoType) {
                        Text(L10n.tr("扫到直接输入"))
                            .font(.orbisLabel(.medium))
                            .foregroundStyle(p.text)
                    }
                    .labelsHidden()
                    Text(L10n.tr("扫到直接输入"))
                        .font(.orbisLabel(.medium))
                        .foregroundStyle(p.text)
                }

                if let scanned = lastScanned, !scanned.isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(scanned)
                            .font(.orbisBody(.medium))
                            .foregroundStyle(p.text)
                            .lineLimit(3)
                            .textSelection(.enabled)
                        HStack(spacing: 10) {
                            Button {
                                OrbisHaptics.selectionChanged()
                                lastSentAt = Date().timeIntervalSinceReferenceDate
                                onTypeToCursor(scanned)
                            } label: {
                                Label(L10n.tr("输入到光标"), systemImage: "keyboard")
                                    .font(.orbisLabel(.semibold))
                                    .foregroundStyle(p.accent)
                                    .frame(maxWidth: .infinity, minHeight: 38)
                                    .background(p.base, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .strokeBorder(p.outline.opacity(0.55), lineWidth: 0.7)
                                    )
                            }
                            .buttonStyle(.plain)

                            Button {
                                OrbisHaptics.selectionChanged()
                                onCopyToComputerClipboard(scanned)
                            } label: {
                                Label(L10n.tr("写电脑剪贴板"), systemImage: "doc.on.clipboard")
                                    .font(.orbisLabel(.semibold))
                                    .foregroundStyle(p.text)
                                    .frame(maxWidth: .infinity, minHeight: 38)
                                    .background(p.base, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .strokeBorder(p.outline.opacity(0.55), lineWidth: 0.7)
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(12)
                    .background(p.lift, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .strokeBorder(p.outline.opacity(0.55), lineWidth: 0.7)
                    )
                } else {
                    Text(L10n.tr("对准二维码或条形码，识别后可直接输入到电脑光标处"))
                        .font(.orbisCaption(.regular))
                        .foregroundStyle(p.secondary)
                        .multilineTextAlignment(.center)
                }

                Spacer(minLength: 0)
            }
            .padding(16)
            .background(p.base.ignoresSafeArea())
            .navigationTitle(L10n.tr("扫码输入"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.tr("完成")) { onDismiss() }
                }
            }
        }
    }
}

private struct PhoneBarcodeCameraView: UIViewRepresentable {
    let torchEnabled: Bool
    let onBarcode: (String) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onBarcode: onBarcode)
    }

    func makeUIView(context: Context) -> PreviewContainerView {
        let view = PreviewContainerView()
        context.coordinator.start(in: view)
        return view
    }

    func updateUIView(_ uiView: PreviewContainerView, context: Context) {
        context.coordinator.onBarcode = onBarcode
        context.coordinator.setTorch(torchEnabled)
    }

    static func dismantleUIView(_ uiView: PreviewContainerView, coordinator: Coordinator) {
        coordinator.stop()
    }

    final class PreviewContainerView: UIView {
        var previewLayer: AVCaptureVideoPreviewLayer? {
            didSet {
                oldValue?.removeFromSuperlayer()
                if let layer = previewLayer {
                    layer.frame = bounds
                    self.layer.addSublayer(layer)
                }
            }
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            previewLayer?.frame = bounds
        }
    }

    final class Coordinator: NSObject, AVCaptureMetadataOutputObjectsDelegate {
        var onBarcode: (String) -> Void
        private let queue = DispatchQueue(label: "com.orbis.barcode-scanner")
        private var session: AVCaptureSession?
        private var device: AVCaptureDevice?

        init(onBarcode: @escaping (String) -> Void) {
            self.onBarcode = onBarcode
        }

        func start(in view: PreviewContainerView) {
            let cap = AVCaptureSession()
            let preview = AVCaptureVideoPreviewLayer(session: cap)
            preview.videoGravity = .resizeAspectFill
            view.previewLayer = preview
            session = cap

            queue.async { [weak self] in
                guard let self else { return }
                cap.beginConfiguration()
                guard let cam = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back)
                    ?? AVCaptureDevice.default(for: .video),
                      let input = try? AVCaptureDeviceInput(device: cam),
                      cap.canAddInput(input) else {
                    cap.commitConfiguration()
                    return
                }
                self.device = cam
                cap.addInput(input)
                let output = AVCaptureMetadataOutput()
                if cap.canAddOutput(output) {
                    cap.addOutput(output)
                    output.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
                    let desired: [AVMetadataObject.ObjectType] = [
                        .qr, .ean13, .ean8, .code128, .code39, .code93, .upce, .pdf417, .dataMatrix, .aztec, .itf14,
                    ]
                    output.metadataObjectTypes = desired.filter { output.availableMetadataObjectTypes.contains($0) }
                }
                cap.commitConfiguration()
                cap.startRunning()
            }
        }

        func setTorch(_ enabled: Bool) {
            queue.async { [weak self] in
                guard let dev = self?.device, dev.hasTorch else { return }
                do {
                    try dev.lockForConfiguration()
                    dev.torchMode = enabled ? .on : .off
                    dev.unlockForConfiguration()
                } catch {}
            }
        }

        func stop() {
            setTorch(false)
            let cap = session
            session = nil
            queue.async {
                cap?.stopRunning()
            }
        }

        func metadataOutput(
            _ output: AVCaptureMetadataOutput,
            didOutput metadataObjects: [AVMetadataObject],
            from connection: AVCaptureConnection
        ) {
            for obj in metadataObjects {
                if let readable = obj as? AVMetadataMachineReadableCodeObject,
                   let value = readable.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !value.isEmpty {
                    onBarcode(value)
                    break
                }
            }
        }
    }
}

// MARK: - Handwriting Signature Pad Sheet ("手写签名" -> Transparent PNG)

private struct PhoneSignatureStroke {
    let color: UIColor
    let lineWidth: CGFloat
    var points: [CGPoint]
}

struct PhoneSignaturePadSheet: View {
    let onSendSignaturePng: (Data) -> Void
    let onDismiss: () -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var strokes: [PhoneSignatureStroke] = []
    @State private var activePoints: [CGPoint] = []
    @State private var selectedInkIndex = 0
    @State private var canvasSize: CGSize = .zero

    private let inkColors: [UIColor] = [
        UIColor(red: 0.06, green: 0.09, blue: 0.16, alpha: 1.0),
        UIColor(red: 0.11, green: 0.31, blue: 0.85, alpha: 1.0),
        UIColor(red: 0.86, green: 0.15, blue: 0.15, alpha: 1.0),
    ]

    var body: some View {
        let p = stagePorcelainPalette(scheme)
        NavigationStack {
            VStack(spacing: 14) {
                GeometryReader { geo in
                    ZStack {
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .fill(Color.white)
                            .overlay(
                                RoundedRectangle(cornerRadius: 16, style: .continuous)
                                    .strokeBorder(p.outline.opacity(0.6), lineWidth: 1)
                            )

                        if strokes.isEmpty && activePoints.isEmpty {
                            Text(L10n.tr("在此手写签名，发送后自动转为透明背景 PNG 粘贴到电脑"))
                                .font(.orbisCaption(.regular))
                                .foregroundStyle(Color.gray.opacity(0.7))
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 24)
                        }

                        Canvas { ctx, _ in
                            for stroke in strokes {
                                drawSignatureStroke(ctx: &ctx, points: stroke.points, color: Color(uiColor: stroke.color), width: stroke.lineWidth)
                            }
                            if !activePoints.isEmpty {
                                drawSignatureStroke(
                                    ctx: &ctx,
                                    points: activePoints,
                                    color: Color(uiColor: inkColors[selectedInkIndex]),
                                    width: 3.4
                                )
                            }
                        }
                        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .gesture(
                            DragGesture(minimumDistance: 0)
                                .onChanged { value in
                                    let pt = CGPoint(
                                        x: max(0, min(geo.size.width, value.location.x)),
                                        y: max(0, min(geo.size.height, value.location.y))
                                    )
                                    activePoints.append(pt)
                                }
                                .onEnded { _ in
                                    if !activePoints.isEmpty {
                                        strokes.append(PhoneSignatureStroke(
                                            color: inkColors[selectedInkIndex],
                                            lineWidth: 3.4,
                                            points: activePoints
                                        ))
                                        activePoints = []
                                    }
                                }
                        )
                    }
                    .onAppear { canvasSize = geo.size }
                    .onChange(of: geo.size) { _, next in canvasSize = next }
                }
                .frame(height: 230)

                HStack(spacing: 12) {
                    HStack(spacing: 10) {
                        ForEach(Array(inkColors.enumerated()), id: \.offset) { idx, uiColor in
                            Button {
                                OrbisHaptics.selectionChanged()
                                selectedInkIndex = idx
                            } label: {
                                Circle()
                                    .fill(Color(uiColor: uiColor))
                                    .frame(width: 24, height: 24)
                                    .overlay(
                                        Circle()
                                            .strokeBorder(selectedInkIndex == idx ? p.accent : Color.clear, lineWidth: 2.5)
                                            .padding(-3)
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    Spacer()

                    Button {
                        if !strokes.isEmpty {
                            OrbisHaptics.selectionChanged()
                            strokes.removeLast()
                        }
                    } label: {
                        Label(L10n.tr("撤销"), systemImage: "arrow.uturn.backward")
                            .font(.orbisLabel(.medium))
                            .foregroundStyle(strokes.isEmpty ? p.faint : p.text)
                    }
                    .buttonStyle(.plain)
                    .disabled(strokes.isEmpty)

                    Button {
                        if !strokes.isEmpty {
                            OrbisHaptics.selectionChanged()
                            strokes.removeAll()
                        }
                    } label: {
                        Label(L10n.tr("清空"), systemImage: "trash")
                            .font(.orbisLabel(.medium))
                            .foregroundStyle(strokes.isEmpty ? p.faint : p.error)
                    }
                    .buttonStyle(.plain)
                    .disabled(strokes.isEmpty)
                }

                Button {
                    guard let pngData = renderTransparentSignaturePng(strokes: strokes, canvasSize: canvasSize) else {
                        return
                    }
                    OrbisHaptics.commit()
                    onSendSignaturePng(pngData)
                    onDismiss()
                } label: {
                    Label(L10n.tr("发送并粘贴到电脑"), systemImage: "checkmark.circle.fill")
                        .font(.orbisBody(.semibold))
                        .foregroundStyle(strokes.isEmpty ? p.faint : p.accent)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .background(p.lift, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .strokeBorder(p.outline.opacity(0.6), lineWidth: 0.8)
                        )
                }
                .buttonStyle(.plain)
                .disabled(strokes.isEmpty)

                Spacer(minLength: 0)
            }
            .padding(16)
            .background(p.base.ignoresSafeArea())
            .navigationTitle(L10n.tr("手写签名"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.tr("关闭")) { onDismiss() }
                }
            }
        }
    }

    private func drawSignatureStroke(ctx: inout GraphicsContext, points: [CGPoint], color: Color, width: CGFloat) {
        guard let first = points.first else { return }
        if points.count == 1 {
            let dot = CGRect(x: first.x - width * 0.5, y: first.y - width * 0.5, width: width, height: width)
            ctx.fill(Path(ellipseIn: dot), with: .color(color))
            return
        }
        var path = Path()
        path.move(to: first)
        for i in 1..<points.count {
            let prev = points[i - 1]
            let cur = points[i]
            let mid = CGPoint(x: (prev.x + cur.x) * 0.5, y: (prev.y + cur.y) * 0.5)
            path.addQuadCurve(to: mid, control: prev)
        }
        if let last = points.last {
            path.addLine(to: last)
        }
        ctx.stroke(path, with: .color(color), style: StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round))
    }

    private func renderTransparentSignaturePng(strokes: [PhoneSignatureStroke], canvasSize: CGSize) -> Data? {
        guard !strokes.isEmpty, canvasSize.width > 1, canvasSize.height > 1 else { return nil }
        var minX = CGFloat.greatestFiniteMagnitude
        var minY = CGFloat.greatestFiniteMagnitude
        var maxX = CGFloat.leastNormalMagnitude
        var maxY = CGFloat.leastNormalMagnitude
        for s in strokes {
            for pt in s.points {
                minX = min(minX, pt.x)
                minY = min(minY, pt.y)
                maxX = max(maxX, pt.x)
                maxY = max(maxY, pt.y)
            }
        }
        guard minX <= maxX, minY <= maxY else { return nil }
        let pad: CGFloat = 18
        let cropX = max(0, minX - pad)
        let cropY = max(0, minY - pad)
        let cropW = min(canvasSize.width - cropX, (maxX - minX) + pad * 2)
        let cropH = min(canvasSize.height - cropY, (maxY - minY) + pad * 2)
        guard cropW >= 8, cropH >= 8 else { return nil }

        let format = UIGraphicsImageRendererFormat()
        format.opaque = false
        format.scale = 2.0
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: cropW, height: cropH), format: format)
        let image = renderer.image { ctx in
            let cg = ctx.cgContext
            cg.translateBy(x: -cropX, y: -cropY)
            cg.setLineCap(.round)
            cg.setLineJoin(.round)
            for s in strokes {
                guard let first = s.points.first else { continue }
                cg.setStrokeColor(s.color.cgColor)
                cg.setFillColor(s.color.cgColor)
                cg.setLineWidth(s.lineWidth)
                if s.points.count == 1 {
                    cg.fillEllipse(in: CGRect(x: first.x - s.lineWidth * 0.5, y: first.y - s.lineWidth * 0.5, width: s.lineWidth, height: s.lineWidth))
                } else {
                    let bezier = UIBezierPath()
                    bezier.move(to: first)
                    for i in 1..<s.points.count {
                        let prev = s.points[i - 1]
                        let cur = s.points[i]
                        bezier.addQuadCurve(to: CGPoint(x: (prev.x + cur.x) * 0.5, y: (prev.y + cur.y) * 0.5), controlPoint: prev)
                    }
                    if let last = s.points.last {
                        bezier.addLine(to: last)
                    }
                    bezier.lineWidth = s.lineWidth
                    bezier.lineCapStyle = .round
                    bezier.lineJoinStyle = .round
                    s.color.setStroke()
                    bezier.stroke()
                }
            }
        }
        return image.pngData()
    }
}

// MARK: - Porcelain Native macOS/Windows App Menu Sheet (ADR-0139 AXMenuBar / UIA)

private struct StageAppMenuSheet: View {
    @ObservedObject var desktop: RemoteDesktopController
    var onOpenPluginConsole: (() -> Void)? = nil
    let onDismiss: () -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var searchQuery: String = ""
    @State private var selectedRootPath: [Int]? = nil
    @State private var drillPathStack: [(title: String, path: [Int])] = []
    @FocusState private var searchFocused: Bool

    private var activeParentPath: [Int]? {
        if let deepest = drillPathStack.last {
            return deepest.path
        }
        return selectedRootPath ?? desktop.stageMenuTopItems.first?.menuPath
    }

    private var displayedItems: [StageMenuItem] {
        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            return desktop.stageMenuSearchItems
        }
        guard let path = activeParentPath else { return [] }
        let key = path.map(String.init).joined(separator: ".")
        return desktop.stageMenuChildrenByPathKey[key] ?? []
    }

    private var groupedMenuSections: [[StageMenuItem]] {
        var sections: [[StageMenuItem]] = []
        var current: [StageMenuItem] = []
        for item in displayedItems {
            if item.isSeparator {
                if !current.isEmpty {
                    sections.append(current)
                    current = []
                }
            } else {
                current.append(item)
            }
        }
        if !current.isEmpty {
            sections.append(current)
        }
        return sections
    }

    var body: some View {
        let p = stagePorcelainPalette(scheme)
        let searchShape = RoundedRectangle(cornerRadius: 14, style: .continuous)

        VStack(alignment: .leading, spacing: 12) {
            // Header: App icon + App name + surface-lift badge (no dot separator per Orbis copy rule)
            HStack(spacing: 10) {
                StageAppIconBadge(
                    appId: desktop.currentStageAppId,
                    bundleId: desktop.currentStageBundleId,
                    appName: desktop.currentStageAppName,
                    iconPngBase64: desktop.currentStageIconPngBase64,
                    size: 26,
                    cornerRadius: 7
                )
                Text(desktop.currentStageAppName)
                    .font(.orbisBody(.semibold))
                    .foregroundStyle(p.text)
                    .lineLimit(1)
                Text(L10n.tr("应用菜单"))
                    .font(.orbisCaption(.medium))
                    .foregroundStyle(p.secondary)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 3.5)
                    .background(p.lift, in: Capsule())
                    .overlay(Capsule().strokeBorder(p.outline.opacity(0.45), lineWidth: 0.6))
                Spacer()
                if desktop.stageMenuLoading {
                    OrbisStatusDot(tone: p.accent, working: true)
                }
            }

            if let pluginSurface = desktop.stagePluginSurface, let onOpenPluginConsole {
                Button {
                    OrbisHaptics.selectionChanged()
                    onOpenPluginConsole()
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: pluginSurface.icon ?? "cube.transparent")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(p.accent)
                        Text(pluginSurface.displayTitle)
                            .font(.orbisLabel(.semibold))
                            .foregroundStyle(p.text)
                            .lineLimit(1)
                        Spacer(minLength: 6)
                        Text(L10n.tr("展开控制台"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(p.accent)
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11, weight: .bold))
                            .foregroundStyle(p.accent)
                    }
                    .padding(.horizontal, 13)
                    .frame(height: 38)
                }
                .buttonStyle(
                    StagePorcelainButtonStyle(
                        shape: RoundedRectangle(cornerRadius: 13, style: .continuous),
                        palette: p,
                        selected: false,
                        intensity: 0.48
                    )
                )
                .accessibilityIdentifier("stage-menu-open-plugin-console")
            }

            // Recessed porcelain search well
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(p.secondary)
                TextField(
                    "",
                    text: $searchQuery,
                    prompt: Text(L10n.tr("搜索菜单命令")).foregroundStyle(p.secondary.opacity(0.78))
                )
                .font(.orbisBody())
                .foregroundStyle(p.text)
                .tint(p.accent)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .focused($searchFocused)
                .accessibilityIdentifier("stage-menu-search")
                if !searchQuery.isEmpty {
                    Button {
                        searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 15))
                            .foregroundStyle(p.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .frame(height: 42)
            .stagePorcelainSurface(searchShape, palette: p, inset: true, intensity: 0.6)
            .overlay {
                if searchFocused {
                    searchShape.stroke(p.accent.opacity(0.32), lineWidth: 1.2)
                }
            }
            .onChange(of: searchQuery) { _, next in
                let trimmed = next.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    _ = desktop.requestStageMenuList(query: trimmed)
                }
            }

            // Top-level menu bar tabs (hidden during search)
            if searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                if !desktop.stageMenuTopItems.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(desktop.stageMenuTopItems) { root in
                                let isSelected = (selectedRootPath ?? desktop.stageMenuTopItems.first?.menuPath) == root.menuPath
                                Button {
                                    OrbisHaptics.selectionChanged()
                                    selectedRootPath = root.menuPath
                                    drillPathStack.removeAll()
                                    if desktop.stageMenuChildrenByPathKey[root.pathKey] == nil {
                                        _ = desktop.requestStageMenuList(parentPath: root.menuPath)
                                    }
                                } label: {
                                    Text(root.title)
                                        .font(.orbisLabel(isSelected ? .semibold : .medium))
                                        .foregroundStyle(isSelected ? p.accent : p.text)
                                        .padding(.horizontal, 13)
                                        .frame(height: 34)
                                }
                                .buttonStyle(
                                    StagePorcelainButtonStyle(
                                        shape: Capsule(),
                                        palette: p,
                                        selected: isSelected,
                                        intensity: 0.42
                                    )
                                )
                            }
                        }
                        .padding(.vertical, 4)
                        .padding(.horizontal, 2)
                    }
                }

                // Breadcrumb back pill when drilled into a nested submenu
                if !drillPathStack.isEmpty {
                    HStack(spacing: 6) {
                        Button {
                            OrbisHaptics.selectionChanged()
                            _ = drillPathStack.popLast()
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "chevron.left")
                                    .font(.system(size: 11.5, weight: .bold))
                                Text(drillPathStack.last?.title ?? "")
                                    .font(.orbisCaption(.semibold))
                            }
                            .foregroundStyle(p.accent)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                        }
                        .buttonStyle(StagePorcelainButtonStyle(shape: Capsule(), palette: p, selected: false, intensity: 0.4))
                        Spacer()
                    }
                }
            }

            // Grouped porcelain menu cards
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    let sections = groupedMenuSections
                    if sections.isEmpty && !desktop.stageMenuLoading {
                        Text(
                            searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                ? L10n.tr("当前应用暂无可用菜单")
                                : L10n.tr("未找到匹配的菜单项")
                        )
                        .font(.orbisLabel())
                        .foregroundStyle(p.secondary)
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 32)
                    } else {
                        ForEach(Array(sections.enumerated()), id: \.offset) { _, section in
                            let groupShape = RoundedRectangle(cornerRadius: 16, style: .continuous)
                            VStack(spacing: 0) {
                                ForEach(Array(section.enumerated()), id: \.element.id) { idx, item in
                                    menuRow(item, p: p)
                                    if idx < section.count - 1 {
                                        Rectangle()
                                            .fill(p.outline.opacity(0.6))
                                            .frame(height: 0.6)
                                            .padding(.leading, 36)
                                            .padding(.trailing, 12)
                                    }
                                }
                            }
                            .background(p.lift, in: groupShape)
                            .overlay(groupShape.strokeBorder(p.outline.opacity(0.45), lineWidth: 0.6))
                        }
                    }
                }
                .padding(.bottom, 12)
            }
        }
        .padding(18)
        .frame(maxWidth: 560)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(p.base.ignoresSafeArea())
        .environment(\.orbisAppearance, OrbisAppearance.mist.rawValue)
        .onAppear {
            if desktop.stageMenuTopItems.isEmpty {
                _ = desktop.requestStageMenuList()
            } else if let first = desktop.stageMenuTopItems.first {
                selectedRootPath = first.menuPath
                if desktop.stageMenuChildrenByPathKey[first.pathKey] == nil {
                    _ = desktop.requestStageMenuList(parentPath: first.menuPath)
                }
            }
        }
        .onChange(of: desktop.stageMenuTopItems) { _, tops in
            if selectedRootPath == nil, let first = tops.first {
                selectedRootPath = first.menuPath
            }
        }
    }

    private func menuRow(_ item: StageMenuItem, p: OrbisPalette) -> some View {
        Button {
            guard item.enabled else { return }
            OrbisHaptics.selectionChanged()
            if item.hasSubmenu {
                drillPathStack.append((title: item.title, path: item.menuPath))
                if desktop.stageMenuChildrenByPathKey[item.pathKey] == nil {
                    _ = desktop.requestStageMenuList(parentPath: item.menuPath)
                }
            } else {
                _ = desktop.invokeStageMenuItem(item)
                onDismiss()
            }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "checkmark")
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(p.accent)
                    .opacity(item.checked ? 1 : 0)
                    .frame(width: 14)

                VStack(alignment: .leading, spacing: 2) {
                    Text(item.title)
                        .font(.orbisBody(.medium))
                        .foregroundStyle(item.enabled ? p.text : p.faint)
                        .lineLimit(1)
                    if let crumb = item.breadcrumb, !crumb.isEmpty,
                       !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text(crumb)
                            .font(.orbisCaption())
                            .foregroundStyle(p.secondary)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 8)

                if item.hasSubmenu {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(item.enabled ? p.secondary : p.faint)
                } else if let shortcut = item.shortcut, !shortcut.isEmpty {
                    Text(shortcut)
                        .font(.orbisCaption(.medium, mono: true))
                        .foregroundStyle(item.enabled ? p.secondary : p.faint)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 11)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!item.enabled)
    }
}

private struct StageVoiceHoldGestureView: View {
    @Environment(\.colorScheme) private var scheme
    let active: Bool
    let disabled: Bool
    let size: CGFloat
    let onPressStart: () -> Void
    let onPressDrag: (CGFloat, CGFloat) -> Void
    let onPressRelease: (CGFloat, CGFloat) -> Void
    let onPressCancel: () -> Void

    @State private var isPressing = false

    var body: some View {
        let p = stagePorcelainPalette(scheme)
        let engaged = !disabled && (active || isPressing)

        Image(systemName: engaged ? "mic.fill" : "mic")
            .font(.system(size: 14.5, weight: .semibold))
            .foregroundStyle(disabled ? p.faint : (engaged ? p.error : p.secondary))
            .frame(width: size, height: size)
            .stagePorcelainSurface(Circle(), palette: p, inset: engaged, intensity: disabled ? 0 : 0.42)
            .scaleEffect(engaged ? 0.94 : 1.0)
            .contentShape(Circle())
            .highPriorityGesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        guard !disabled else { return }
                        if !isPressing {
                            isPressing = true
                            onPressStart()
                        } else {
                            onPressDrag(value.translation.width, value.translation.height)
                        }
                    }
                    .onEnded { value in
                        guard isPressing else { return }
                        isPressing = false
                        onPressRelease(value.translation.width, value.translation.height)
                    }
            )
            .onDisappear {
                if isPressing {
                    isPressing = false
                    onPressCancel()
                }
            }
            .accessibilityLabel(L10n.tr("按住语音输入"))
    }
}

private let stageWorkspaceCoordSpaceName = "stageWorkspaceCoordSpace"

private struct StageKeyboardRadialGestureView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisReduceMotion) private var reduced
    let active: Bool
    let disabled: Bool
    let size: CGFloat
    let onShortTap: () -> Void
    let onFanOpen: (CGPoint, CGPoint) -> Void
    let onFanDrag: (CGPoint) -> Void
    let onFanRelease: (CGPoint) -> Void
    let onFanCancel: () -> Void

    @GestureState private var gestureLive = false
    @State private var isPressing = false
    @State private var fanOpened = false
    @State private var pressStartTime: TimeInterval = 0
    @State private var anchorCenter: CGPoint = .zero
    @State private var lastFingerPt: CGPoint = .zero
    @State private var holdOpenTask: Task<Void, Never>?

    var body: some View {
        let p = stagePorcelainPalette(scheme)
        let engaged = !disabled && (active || isPressing)

        // Outer unscaled container owns GeometryReader + workspace-coordinate DragGesture
        // so press scale (0.94) never distorts anchorCenter or touch hit-testing.
        ZStack {
            Image(systemName: "keyboard")
                .font(.system(size: size >= 36 ? 14.5 : 14, weight: .semibold))
                .foregroundStyle(disabled ? p.faint : (engaged ? p.accent : p.secondary))
                .frame(width: size, height: size)
                .stagePorcelainSurface(
                    Circle(),
                    palette: p,
                    inset: engaged,
                    intensity: disabled ? 0 : 0.42
                )
                .scaleEffect(isPressing && !disabled && !reduced ? 0.94 : 1.0)
                .animation(
                    reduced ? nil : (isPressing ? InteractionMotion.glyphPress : InteractionMotion.glyphRelease),
                    value: isPressing
                )
        }
        .frame(width: size, height: size)
        .background(
            GeometryReader { btnGeo in
                let frame = btnGeo.frame(in: .named(stageWorkspaceCoordSpaceName))
                let mid = CGPoint(x: frame.midX, y: frame.midY)
                Color.clear
                    .onAppear { anchorCenter = mid }
                    .onChange(of: mid) { _, next in anchorCenter = next }
            }
        )
        .contentShape(Circle())
        .highPriorityGesture(
            DragGesture(
                minimumDistance: 0,
                coordinateSpace: .named(stageWorkspaceCoordSpaceName)
            )
            .updating($gestureLive) { _, state, _ in
                state = true
            }
            .onChanged { value in
                guard !disabled else { return }
                let fingerPt = value.location
                lastFingerPt = fingerPt
                let dx = value.translation.width
                let dy = value.translation.height
                if !isPressing {
                    isPressing = true
                    fanOpened = false
                    pressStartTime = ProcessInfo.processInfo.systemUptime
                    let capturedAnchor = anchorCenter
                    holdOpenTask?.cancel()
                    holdOpenTask = Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(165))
                        guard !Task.isCancelled, isPressing, !fanOpened else { return }
                        fanOpened = true
                        onFanOpen(capturedAnchor, lastFingerPt)
                    }
                } else {
                    let dist = hypot(dx, dy)
                    if !fanOpened && dist >= 12 {
                        holdOpenTask?.cancel()
                        holdOpenTask = nil
                        fanOpened = true
                        onFanOpen(anchorCenter, fingerPt)
                    } else if fanOpened {
                        onFanDrag(fingerPt)
                    }
                }
            }
            .onEnded { value in
                holdOpenTask?.cancel()
                holdOpenTask = nil
                guard isPressing else { return }
                let wasOpen = fanOpened
                let elapsed = ProcessInfo.processInfo.systemUptime - pressStartTime
                isPressing = false
                fanOpened = false
                if wasOpen {
                    onFanRelease(value.location)
                } else if elapsed < 0.30 {
                    onShortTap()
                }
            }
        )
        .onChange(of: gestureLive) { _, live in
            if !live && isPressing {
                holdOpenTask?.cancel()
                holdOpenTask = nil
                let wasOpen = fanOpened
                isPressing = false
                fanOpened = false
                if wasOpen {
                    onFanCancel()
                }
            }
        }
        .onDisappear {
            holdOpenTask?.cancel()
            holdOpenTask = nil
            if isPressing {
                let wasOpen = fanOpened
                isPressing = false
                fanOpened = false
                if wasOpen {
                    onFanCancel()
                }
            }
        }
        .accessibilityLabel(L10n.tr("键盘"))
    }
}

private func stageRadialActionSymbol(_ action: StageRadialFanAction) -> String {
    switch action {
    case .undo: return "arrow.uturn.backward"
    case .copySync: return "doc.on.doc"
    case .paste: return "doc.on.clipboard"
    case .pasteFromPhone: return "arrow.up.doc.on.clipboard"
    case .rightClick: return "computermouse"
    case .middleClick: return "circle.grid.cross"
    }
}

private func stageRadialActionTitle(_ action: StageRadialFanAction) -> String {
    switch action {
    case .undo: return L10n.tr("撤销")
    case .copySync: return L10n.tr("复制")
    case .paste: return L10n.tr("粘贴")
    case .pasteFromPhone: return L10n.tr("手机粘入")
    case .rightClick: return L10n.tr("右键")
    case .middleClick: return L10n.tr("中键")
    }
}

private func stageRadialActionBadge(
    _ action: StageRadialFanAction,
    isMacHost: Bool
) -> String? {
    let mod = isMacHost ? "⌘" : "⌃"
    switch action {
    case .undo: return "\(mod)Z"
    case .copySync: return "\(mod)C"
    case .paste: return "\(mod)V"
    case .pasteFromPhone: return "\(mod)V"
    case .rightClick: return nil
    case .middleClick: return nil
    }
}

private func buildStageRoundedAnnularSectorPath(
    center: CGPoint,
    innerRadius: CGFloat,
    outerRadius: CGFloat,
    startDeg: CGFloat,
    sweepDeg: CGFloat,
    cornerRadius: CGFloat
) -> Path {
    let rIn = max(1, innerRadius)
    let rOut = max(rIn + 2, outerRadius)
    let sw = max(2, sweepDeg)
    let s0 = Double(startDeg)
    let s1 = Double(startDeg + sw)
    let swRad = Double(sw) * Double.pi / 180.0
    let maxCorner = max(0, min(Double(rOut - rIn) * 0.28, Double(rIn) * swRad * 0.28))
    let rc = min(Double(max(0, cornerRadius)), maxCorner)
    if rc < 0.8 {
        var path = Path()
        path.addArc(
            center: center,
            radius: rOut,
            startAngle: .degrees(s0),
            endAngle: .degrees(s1),
            clockwise: false
        )
        path.addArc(
            center: center,
            radius: rIn,
            startAngle: .degrees(s1),
            endAngle: .degrees(s0),
            clockwise: true
        )
        path.closeSubpath()
        return path
    }

    let dOutRad = asin(min(0.95, max(-0.95, rc / (Double(rOut) - rc))))
    let dInRad = asin(min(0.95, max(-0.95, rc / (Double(rIn) + rc))))
    let dOutDeg = dOutRad * 180.0 / Double.pi
    let dInDeg = dInRad * 180.0 / Double.pi
    let rcCG = CGFloat(rc)

    func arcCenter(_ radius: CGFloat, _ deg: Double) -> CGPoint {
        let rad = deg * Double.pi / 180.0
        return CGPoint(
            x: center.x + CGFloat(cos(rad)) * radius,
            y: center.y + CGFloat(sin(rad)) * radius
        )
    }

    var path = Path()
    path.addArc(
        center: arcCenter(rOut - rcCG, s0 + dOutDeg),
        radius: rcCG,
        startAngle: .degrees(s0 - 90.0),
        endAngle: .degrees(s0 + dOutDeg),
        clockwise: false
    )
    path.addArc(
        center: center,
        radius: rOut,
        startAngle: .degrees(s0 + dOutDeg),
        endAngle: .degrees(s1 - dOutDeg),
        clockwise: false
    )
    path.addArc(
        center: arcCenter(rOut - rcCG, s1 - dOutDeg),
        radius: rcCG,
        startAngle: .degrees(s1 - dOutDeg),
        endAngle: .degrees(s1 + 90.0),
        clockwise: false
    )
    path.addArc(
        center: arcCenter(rIn + rcCG, s1 - dInDeg),
        radius: rcCG,
        startAngle: .degrees(s1 + 90.0),
        endAngle: .degrees(s1 - dInDeg + 180.0),
        clockwise: false
    )
    path.addArc(
        center: center,
        radius: rIn,
        startAngle: .degrees(s1 - dInDeg),
        endAngle: .degrees(s0 + dInDeg),
        clockwise: true
    )
    path.addArc(
        center: arcCenter(rIn + rcCG, s0 + dInDeg),
        radius: rcCG,
        startAngle: .degrees(s0 + dInDeg + 180.0),
        endAngle: .degrees(s0 + 270.0),
        clockwise: false
    )
    path.closeSubpath()
    return path
}

private struct StageRoundedAnnularWedgeShape: Shape {
    let center: CGPoint
    let innerRadius: CGFloat
    let outerRadius: CGFloat
    let startDeg: CGFloat
    let sweepDeg: CGFloat
    var gapDeg: CGFloat = 3.2
    var cornerRadius: CGFloat = 7.5

    func path(in _: CGRect) -> Path {
        buildStageRoundedAnnularSectorPath(
            center: center,
            innerRadius: innerRadius,
            outerRadius: outerRadius,
            startDeg: startDeg + gapDeg * 0.5,
            sweepDeg: max(2, sweepDeg - gapDeg),
            cornerRadius: cornerRadius
        )
    }
}

private struct StageRadialDialChassisShape: Shape {
    let center: CGPoint
    let isLandscape: Bool
    var railEdge: StageRailHorizontalEdge = .trailing

    func path(in _: CGRect) -> Path {
        let hubR: CGFloat = 35
        let hubRect = CGRect(
            x: center.x - hubR,
            y: center.y - hubR,
            width: hubR * 2,
            height: hubR * 2
        )
        let hubCG = CGPath(ellipseIn: hubRect, transform: nil)
        let fanStart: CGFloat = {
            if !isLandscape { return -170 }
            return railEdge == .leading ? -80 : 100
        }()
        let crownStart: CGFloat = {
            if !isLandscape { return -129 }
            return railEdge == .leading ? -39 : 141
        }()
        let fanBed = buildStageRoundedAnnularSectorPath(
            center: center,
            innerRadius: 24,
            outerRadius: stageRadialInnerMaxPt + 7,
            startDeg: fanStart,
            sweepDeg: 160,
            cornerRadius: 14
        ).cgPath
        let crownBed = buildStageRoundedAnnularSectorPath(
            center: center,
            innerRadius: stageRadialInnerMaxPt - 8,
            outerRadius: stageRadialOuterMaxPt + 7,
            startDeg: crownStart,
            sweepDeg: 78,
            cornerRadius: 14
        ).cgPath
        let unioned = hubCG.union(fanBed).union(crownBed)
        return Path(unioned)
    }
}

private struct StageKeyboardRadialFanOverlay: View {
    @Environment(\.orbisReduceMotion) private var reduced
    let palette: OrbisPalette
    let center: CGPoint
    let viewportSize: CGSize
    let hit: StageRadialFanHit
    let everEngaged: Bool
    var dwellLatched: Bool = false
    let isLandscape: Bool
    var railEdge: StageRailHorizontalEdge = .trailing
    let isMacHost: Bool

    @State private var bloomed = false

    @ViewBuilder
    private func porcelainSectorKeycapView(
        shape: StageRoundedAnnularWedgeShape,
        selected: Bool
    ) -> some View {
        let raisedDepth: CGFloat = 0.52
        let pressedDepth: CGFloat = 0.56
        let raisedOffset = 3.6 * raisedDepth
        let raisedRadius = 4.0 * raisedDepth
        let pressedOffset = 3.6 * pressedDepth
        let pressedRadius = 4.2 * pressedDepth

        if selected {
            // ADR-0125 Tactile Porcelain Pressed state: real dual inner recess shadows on palette.base,
            // ZERO colored blue fill and ZERO neon accent border ("一块底板与「彩色只上墨」").
            shape
                .fill(
                    palette.base
                        .shadow(.inner(
                            color: palette.shadow.opacity(min(1, palette.shadeOpacity * Double(pressedDepth))),
                            radius: pressedRadius,
                            x: pressedOffset,
                            y: pressedOffset
                        ))
                        .shadow(.inner(
                            color: palette.light.opacity(min(1, palette.highlightOpacity * Double(pressedDepth))),
                            radius: pressedRadius,
                            x: -pressedOffset,
                            y: -pressedOffset
                        ))
                )
                .overlay {
                    shape.stroke(
                        palette.outline.opacity(palette.dark ? 0.36 : 0.46),
                        lineWidth: 0.65
                    )
                }
        } else {
            // ADR-0125 Tactile Porcelain Raised state: dual outer light/dark shadows + 135° glaze rim.
            shape
                .fill(palette.base)
                .overlay {
                    shape.stroke(
                        LinearGradient(
                            stops: [
                                .init(
                                    color: palette.light.opacity(
                                        VitalityGeometry.specularRimOpacity
                                            * palette.highlightOpacity
                                            * Double(raisedDepth)
                                    ),
                                    location: 0.0
                                ),
                                .init(
                                    color: palette.light.opacity(
                                        0.18 * palette.highlightOpacity * Double(raisedDepth)
                                    ),
                                    location: 0.42
                                ),
                                .init(color: .clear, location: 0.64),
                                .init(
                                    color: palette.shadow.opacity(
                                        0.22 * palette.shadeOpacity * Double(raisedDepth)
                                    ),
                                    location: 1.0
                                ),
                            ],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        ),
                        lineWidth: 0.85
                    )
                }
                .shadow(
                    color: palette.shadow.opacity(min(1, palette.shadeOpacity * Double(raisedDepth))),
                    radius: raisedRadius,
                    x: raisedOffset,
                    y: raisedOffset
                )
                .shadow(
                    color: palette.light.opacity(min(1, palette.highlightOpacity * Double(raisedDepth))),
                    radius: raisedRadius,
                    x: -raisedOffset,
                    y: -raisedOffset
                )
        }
    }

    var body: some View {
        let innerSectors = stageRadialInnerSectors(isLandscape: isLandscape, railEdge: railEdge)
        let outerSector = stageRadialOuterPasteSector(isLandscape: isLandscape, railEdge: railEdge)
        let frostAlpha = palette.dark
            ? VitalityGeometry.frostedDarkOpacity
            : VitalityGeometry.frostedLightOpacity
        let outerSelected = hit.action == .pasteFromPhone
        let chassisShape = StageRadialDialChassisShape(center: center, isLandscape: isLandscape, railEdge: railEdge)
        let chassisRim = LinearGradient(
            stops: [
                .init(color: palette.light.opacity(palette.dark ? 0.48 : 0.78), location: 0.0),
                .init(color: palette.outline.opacity(0.42), location: 0.52),
                .init(color: palette.shadow.opacity(palette.dark ? 0.32 : 0.20), location: 1.0),
            ],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
        )
        let anchorUnit = UnitPoint(
            x: viewportSize.width > 1 ? min(1, max(0, center.x / viewportSize.width)) : 0.5,
            y: viewportSize.height > 1 ? min(1, max(0, center.y / viewportSize.height)) : 0.85
        )

        ZStack(alignment: .topLeading) {
            palette.scrim.opacity(palette.dark ? 0.30 : 0.13)
                .ignoresSafeArea()

            ZStack(alignment: .topLeading) {
                // 1. Unified Frosted Jade Dial Housing (VITALITY-05)
                chassisShape
                    .fill(.ultraThinMaterial)
                    .overlay { chassisShape.fill(palette.top.opacity(frostAlpha)) }
                    .overlay { chassisShape.stroke(chassisRim, lineWidth: 0.95) }
                    .shadow(
                        color: palette.scrim.opacity(palette.dark ? 0.42 : 0.18),
                        radius: 13,
                        x: 0,
                        y: 5
                    )

                // 2. Outer 2nd-ring Tactile Porcelain crown keycap ("手机粘入")
                let outerShape = StageRoundedAnnularWedgeShape(
                    center: center,
                    innerRadius: outerSector.innerRadiusPt,
                    outerRadius: outerSector.outerRadiusPt,
                    startDeg: outerSector.startDeg,
                    sweepDeg: outerSector.sweepDeg
                )
                porcelainSectorKeycapView(shape: outerShape, selected: outerSelected)

                // 3. 5 inner Tactile Porcelain sector keycaps (30° each)
                ForEach(Array(innerSectors.enumerated()), id: \.offset) { _, spec in
                    let shape = StageRoundedAnnularWedgeShape(
                        center: center,
                        innerRadius: spec.innerRadiusPt,
                        outerRadius: spec.outerRadiusPt,
                        startDeg: spec.startDeg,
                        sweepDeg: spec.sweepDeg
                    )
                    porcelainSectorKeycapView(
                        shape: shape,
                        selected: hit.action == spec.action
                    )
                }

                // 4. Center recessed porcelain hub well (⌨ at rest, lock on dwell latch, danger-ink ✕ on cancel)
                let showCancel = everEngaged && hit.action == nil
                let hubSymbol = showCancel ? "xmark" : (dwellLatched ? "lock.fill" : "keyboard")
                let hubTint = showCancel ? palette.error : (dwellLatched ? palette.accent : palette.secondary)
                Image(systemName: hubSymbol)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(hubTint)
                    .frame(width: 48, height: 48)
                    .stagePorcelainSurface(Circle(), palette: palette, inset: true, intensity: 0.48)
                    .position(center)

                // 5. Outer 2nd-ring crown label ("手机粘入") — color strictly on ink
                let outerMidRad = Double(outerSector.midDeg) * Double.pi / 180.0
                let outerLabelR = (outerSector.innerRadiusPt + outerSector.outerRadiusPt) * 0.5
                if !isLandscape {
                    HStack(spacing: 3.5) {
                        Image(systemName: stageRadialActionSymbol(.pasteFromPhone))
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(outerSelected ? palette.accent : palette.secondary)
                        Text(L10n.tr("手机粘入"))
                            .font(.system(size: 10.5, weight: outerSelected ? .bold : .semibold))
                            .foregroundStyle(outerSelected ? palette.accent : palette.text)
                            .lineLimit(1)
                    }
                    .position(
                        x: center.x + CGFloat(cos(outerMidRad)) * outerLabelR,
                        y: center.y + CGFloat(sin(outerMidRad)) * outerLabelR
                    )
                } else {
                    VStack(spacing: 2) {
                        Image(systemName: stageRadialActionSymbol(.pasteFromPhone))
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(outerSelected ? palette.accent : palette.secondary)
                        Text(L10n.tr("手机粘入"))
                            .font(.system(size: 9.5, weight: outerSelected ? .bold : .semibold))
                            .foregroundStyle(outerSelected ? palette.accent : palette.text)
                            .multilineTextAlignment(.center)
                            .lineLimit(2)
                            .frame(width: 34)
                    }
                    .position(
                        x: center.x + CGFloat(cos(outerMidRad)) * outerLabelR,
                        y: center.y + CGFloat(sin(outerMidRad)) * outerLabelR
                    )
                }

                // 6. 5 inner sector keycap labels — color strictly on ink
                ForEach(Array(innerSectors.enumerated()), id: \.offset) { _, spec in
                    let selected = hit.action == spec.action
                    let midRad = Double(spec.midDeg) * Double.pi / 180.0
                    let labelR = (spec.innerRadiusPt + spec.outerRadiusPt) * 0.5 + 2
                    let badge = stageRadialActionBadge(spec.action, isMacHost: isMacHost)
                    VStack(spacing: 1.5) {
                        HStack(spacing: 2.5) {
                            Image(systemName: stageRadialActionSymbol(spec.action))
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(selected ? palette.accent : palette.secondary)
                            if let badge {
                                Text(badge)
                                    .font(.system(size: 8.8, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(
                                        selected ? palette.accent.opacity(0.88) : palette.secondary
                                    )
                                    .lineLimit(1)
                            }
                        }
                        Text(stageRadialActionTitle(spec.action))
                            .font(.system(size: 11, weight: selected ? .bold : .semibold))
                            .foregroundStyle(selected ? palette.accent : palette.text)
                            .lineLimit(1)
                        if selected && dwellLatched && spec.action.mouseSwitchButton != nil {
                            Capsule()
                                .fill(palette.accent)
                                .frame(width: 14, height: 2.5)
                        }
                    }
                    .position(
                        x: center.x + CGFloat(cos(midRad)) * labelR,
                        y: center.y + CGFloat(sin(midRad)) * labelR
                    )
                }
            }
            .scaleEffect(reduced || bloomed ? 1.0 : 0.90, anchor: anchorUnit)
            .onAppear {
                if reduced {
                    bloomed = true
                } else {
                    withAnimation(InteractionMotion.glyphRelease) {
                        bloomed = true
                    }
                }
            }

            // 7. Floating Frosted Jade status pill outside the dial apex
            let calloutText: String? = {
                if let action = hit.action {
                    let title = stageRadialActionTitle(action)
                    if let badge = stageRadialActionBadge(action, isMacHost: isMacHost) {
                        return "\(title)  \(badge)"
                    }
                    return title
                }
                if everEngaged { return L10n.tr("松手取消") }
                return nil
            }()
            if let calloutText {
                let rawX: CGFloat = {
                    if !isLandscape { return center.x }
                    return railEdge == .leading
                        ? (center.x + stageRadialOuterMaxPt + 74)
                        : (center.x - stageRadialOuterMaxPt - 74)
                }()
                let rawY: CGFloat = isLandscape
                    ? center.y
                    : (center.y - stageRadialOuterMaxPt - 28)
                let safeX = min(max(68, rawX), max(68, viewportSize.width - 68))
                let safeY = min(max(24, rawY), max(24, viewportSize.height - 24))
                Text(calloutText)
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(hit.action != nil ? palette.accent : palette.secondary)
                    .lineLimit(1)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .stageFrostedCapsule(palette: palette, shadowScale: 0.65)
                    .position(x: safeX, y: safeY)
            }
        }
    }
}

// MARK: - Scene-Accurate Hosting Window Probe & iOS 27.1 Foldable / iPhone Duo Support

private final class StageHostingWindowWeakBox {
    weak var probeView: UIView?
}

private final class StageHostingSceneProbeUIView: UIView {
    var onSceneStateChanged: (() -> Void)?
    private var tokens: [NSObjectProtocol] = []

    override init(frame: CGRect) {
        super.init(frame: frame)
        let nc = NotificationCenter.default
        tokens.append(
            nc.addObserver(forName: UIScene.didActivateNotification, object: nil, queue: .main) { [weak self] note in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    if let ws = note.object as? UIWindowScene, ws === self.window?.windowScene {
                        StageOverlayPresentation.shared.claimActiveScene(ObjectIdentifier(ws))
                    }
                    self.onSceneStateChanged?()
                }
            }
        )
        let passiveNames: [Notification.Name] = [
            UIScene.willDeactivateNotification,
            UIScene.willEnterForegroundNotification,
        ]
        for name in passiveNames {
            tokens.append(
                nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                    MainActor.assumeIsolated {
                        self?.onSceneStateChanged?()
                    }
                }
            )
        }
        for name in [UIScene.didEnterBackgroundNotification, UIScene.didDisconnectNotification] {
            tokens.append(
                nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                    MainActor.assumeIsolated {
                        guard let self else { return }
                        if let ws = note.object as? UIWindowScene, ws === self.window?.windowScene {
                            StageOverlayPresentation.shared.relinquishActiveScene(ObjectIdentifier(ws))
                        }
                        self.onSceneStateChanged?()
                    }
                }
            )
        }
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        for tok in tokens {
            NotificationCenter.default.removeObserver(tok)
        }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if let ws = window?.windowScene, ws.activationState == .foregroundActive {
            StageOverlayPresentation.shared.claimActiveScene(ObjectIdentifier(ws))
        }
        onSceneStateChanged?()
    }
}

private struct StageHostingWindowProbe: UIViewRepresentable {
    let box: StageHostingWindowWeakBox
    var onSceneStateChanged: (() -> Void)? = nil

    func makeUIView(context _: Context) -> StageHostingSceneProbeUIView {
        let view = StageHostingSceneProbeUIView(frame: .zero)
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        view.onSceneStateChanged = onSceneStateChanged
        box.probeView = view
        return view
    }

    func updateUIView(_ uiView: StageHostingSceneProbeUIView, context _: Context) {
        uiView.onSceneStateChanged = onSceneStateChanged
        box.probeView = uiView
    }
}

private func stageQueryReservedRegionFrames(
    in geo: GeometryProxy
) -> (occlusions: [CGRect], divisions: [CGRect]) {
    #if compiler(>=6.4)
    if #available(iOS 27.1, *) {
        let occlusions = geo.reservedRegions(kind: .occlusion)
            .filter(\.isActive)
            .map(\.frame)
        let divisions = geo.reservedRegions(kind: .division)
            .filter(\.isActive)
            .map(\.frame)
        return (occlusions, divisions)
    }
    #endif
    return ([], [])
}

private struct StageAdaptiveFormSheetModifier: ViewModifier {
    let isLargeFormat: Bool

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *), isLargeFormat {
            content.presentationSizing(.form)
        } else {
            content
        }
    }
}

private struct StageDuoSystemToolbarContext {
    let isActive: Bool
    let controlEnabled: Bool
    let canToggleHalfScreenDeck: Bool
    let compactVerticalSpan: Bool
    let hasSplitWindow: Bool
    let keyboardActive: Bool
    let menuSheetOpen: Bool
    let moreSheetOpen: Bool
    let voiceActive: Bool
    let micEnabled: Bool
    let pointerMode: RemoteDesktopPointerMode
    let supportsSharedWorkspace: Bool
    let sharedWorkspaceOpen: Bool
    let fileInputBusy: Bool
    let appId: String?
    let bundleId: String?
    let appName: String?
    let iconPngBase64: String?
    let fileInputMenuItems: () -> [OrbisMenuItem]
    let onOpenLauncher: () -> Void
    let onExitSplit: () -> Void
    let onEnableHalfScreenDeck: () -> Void
    let onToggleKeyboard: () -> Void
    let onQuickRadialAction: (StageRadialFanAction) -> Void
    let onOpenMenu: () -> Void
    let onOpenSharedWorkspace: () -> Void
    let onToggleVoice: () -> Void
    let onToggleVirtualMic: () -> Void
    let onTogglePointerMode: () -> Void
    let onOpenMore: () -> Void
}

private struct StageFoldableEnvironmentAdapter: ViewModifier {
    @Binding var systemVerticalBarEdge: StageRailHorizontalEdge?
    let duoToolbar: StageDuoSystemToolbarContext
    let onReturnedToPartiallyOpen: () -> Void

    func body(content: Content) -> some View {
        #if compiler(>=6.4)
        if #available(iOS 27.1, *) {
            StageFoldableEnvironmentReader27(
                systemVerticalBarEdge: $systemVerticalBarEdge,
                duoToolbar: duoToolbar,
                onReturnedToPartiallyOpen: onReturnedToPartiallyOpen
            ) {
                content
            }
        } else {
            content
        }
        #else
        content
        #endif
    }
}

#if compiler(>=6.4)
@available(iOS 27.1, *)
private struct StageFoldableEnvironmentReader27<Content: View>: View {
    @Binding var systemVerticalBarEdge: StageRailHorizontalEdge?
    let duoToolbar: StageDuoSystemToolbarContext
    let onReturnedToPartiallyOpen: () -> Void
    @ViewBuilder let content: () -> Content

    var body: some View {
        NavigationStack {
            StageFoldableInnerToolbarContent27(
                systemVerticalBarEdge: $systemVerticalBarEdge,
                duoToolbar: duoToolbar,
                content: content
            )
        }
        .onHingeChange { oldCtx, newCtx in
            let statusDesc: String = {
                guard let h = newCtx.hinge else { return "nil" }
                if h.status == .closed { return "closed" }
                if h.status == .partiallyOpen { return "partiallyOpen" }
                if h.status == .fullyOpen { return "fullyOpen" }
                return "other"
            }()
            stageSceneLogger.debug("onHingeChange status=\(statusDesc, privacy: .public)")
            if oldCtx.hinge?.status != .partiallyOpen && newCtx.hinge?.status == .partiallyOpen {
                onReturnedToPartiallyOpen()
            }
        }
    }
}

@available(iOS 27.1, *)
private struct StageFoldableInnerToolbarContent27<Content: View>: View {
    @Environment(\.toolbarVerticalEdge) private var toolbarVerticalEdge
    @Binding var systemVerticalBarEdge: StageRailHorizontalEdge?
    let duoToolbar: StageDuoSystemToolbarContext
    @ViewBuilder let content: () -> Content

    private var mappedEdge: StageRailHorizontalEdge? {
        switch toolbarVerticalEdge {
        case .leading: return .leading
        case .trailing: return .trailing
        case nil: return nil
        @unknown default: return nil
        }
    }

    private var hasVerticalSystemBar: Bool {
        mappedEdge != nil
    }

    private var showToolbarActions: Bool {
        hasVerticalSystemBar && duoToolbar.isActive
    }

    var body: some View {
        duoDecoratedContent
            .orbisSystemNavigationBarChrome(visible: showToolbarActions)
            .navigationBarHidden(!showToolbarActions)
            .orbisConfigureVerticalTabBar()
            .onChange(of: mappedEdge, initial: true) { _, next in
                if systemVerticalBarEdge != next {
                    systemVerticalBarEdge = next
                }
            }
    }

    @ViewBuilder
    private var duoDecoratedContent: some View {
        #if compiler(>=6.4)
        content()
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if showToolbarActions {
                    ToolbarItem(placement: .topBarLeading) {
                        duoAppLauncherButton
                    }
                    .axisBehavior(.verticalPreferred)
                    .visibilityPriority(.high)

                    if duoToolbar.canToggleHalfScreenDeck {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button(action: duoToolbar.onEnableHalfScreenDeck) {
                                Label(L10n.tr("半屏键盘"), systemImage: "laptopcomputer")
                            }
                            .accessibilityIdentifier("stage-duo-toolbar-halfscreen")
                            .accessibilityLabel(L10n.tr("半屏键盘"))
                        }
                        .axisBehavior(.verticalPreferred)
                        .visibilityPriority(.high)
                    }

                    ToolbarItem(placement: .topBarTrailing) {
                        duoKeyboardButton
                    }
                    .axisBehavior(.verticalPreferred)
                    .visibilityPriority(.high)

                    ToolbarItem(placement: .topBarTrailing) {
                        Button(action: duoToolbar.onOpenMenu) {
                            Label(L10n.tr("应用菜单"), systemImage: "menubar.rectangle")
                        }
                        .disabled(!duoToolbar.controlEnabled)
                        .accessibilityIdentifier("stage-duo-toolbar-menu")
                        .accessibilityLabel(L10n.tr("应用菜单"))
                    }
                    .axisBehavior(.verticalPreferred)
                    .visibilityPriority(.high)

                    if !duoToolbar.compactVerticalSpan && (duoToolbar.controlEnabled || duoToolbar.supportsSharedWorkspace) {
                        ToolbarItem(placement: .topBarTrailing) {
                            duoWorkspaceMenu
                        }
                        .axisBehavior(.verticalPreferred)
                    }

                    ToolbarItem(placement: .topBarTrailing) {
                        duoVoiceButton
                    }
                    .axisBehavior(.verticalPreferred)

                    if !duoToolbar.compactVerticalSpan && !duoToolbar.canToggleHalfScreenDeck {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button(action: duoToolbar.onTogglePointerMode) {
                                Label(
                                    duoToolbar.pointerMode == .direct ? L10n.tr("直点触控") : L10n.tr("玻璃触控板"),
                                    systemImage: duoToolbar.pointerMode == .direct
                                        ? "hand.tap"
                                        : "rectangle.and.hand.point.up.left"
                                )
                            }
                            .disabled(!duoToolbar.controlEnabled)
                            .accessibilityIdentifier("stage-duo-toolbar-pointer")
                            .accessibilityLabel(
                                duoToolbar.pointerMode == .direct ? L10n.tr("直点触控") : L10n.tr("玻璃触控板")
                            )
                        }
                        .axisBehavior(.verticalPreferred)
                    }

                    ToolbarItem(placement: .topBarTrailing) {
                        Button(action: duoToolbar.onOpenMore) {
                            Label(L10n.tr("更多操作"), systemImage: "ellipsis")
                        }
                        .accessibilityIdentifier("stage-duo-toolbar-more")
                        .accessibilityLabel(L10n.tr("更多操作"))
                    }
                    .axisBehavior(.verticalPreferred)
                    .visibilityPriority(.high)
                }
            }
        #else
        content()
        #endif
    }

    private var duoAppLauncherButton: some View {
        let appTitle = (duoToolbar.appName?.isEmpty == false)
            ? duoToolbar.appName!
            : L10n.tr("切换窗口与应用")
        return Button(action: duoToolbar.onOpenLauncher) {
            Label(appTitle, systemImage: "macwindow.on.rectangle")
        }
        .accessibilityIdentifier("stage-duo-toolbar-launcher")
        .accessibilityLabel(appTitle)
        .contextMenu {
            Button(action: duoToolbar.onOpenLauncher) {
                Label(L10n.tr("切换窗口与应用"), systemImage: "square.grid.2x2")
            }
            if duoToolbar.hasSplitWindow {
                Button(action: duoToolbar.onExitSplit) {
                    Label(L10n.tr("退出分屏"), systemImage: "rectangle.compress.vertical")
                }
            }
        }
        .accessibilityIdentifier("stage-duo-toolbar-launcher")
        .accessibilityLabel(L10n.tr("应用与窗口"))
    }

    private var duoKeyboardButton: some View {
        Button(action: duoToolbar.onToggleKeyboard) {
            Label(
                duoToolbar.keyboardActive ? L10n.tr("收起键盘") : L10n.tr("键盘"),
                systemImage: duoToolbar.keyboardActive ? "keyboard.chevron.compact.down" : "keyboard"
            )
        }
        .disabled(!duoToolbar.controlEnabled)
        .contextMenu {
            Button { duoToolbar.onQuickRadialAction(.undo) } label: {
                Label(L10n.tr("撤销"), systemImage: "arrow.uturn.backward")
            }
            Button { duoToolbar.onQuickRadialAction(.copySync) } label: {
                Label(L10n.tr("复制并同步"), systemImage: "doc.on.doc")
            }
            Button { duoToolbar.onQuickRadialAction(.paste) } label: {
                Label(L10n.tr("粘贴"), systemImage: "doc.on.clipboard")
            }
            Button { duoToolbar.onQuickRadialAction(.pasteFromPhone) } label: {
                Label(L10n.tr("粘贴手机剪贴板"), systemImage: "iphone.and.arrow.forward")
            }
            Divider()
            Button { duoToolbar.onQuickRadialAction(.rightClick) } label: {
                Label(L10n.tr("右键点击"), systemImage: "computermouse")
            }
            Button { duoToolbar.onQuickRadialAction(.middleClick) } label: {
                Label(L10n.tr("中键点击"), systemImage: "computermouse.fill")
            }
        }
        .accessibilityIdentifier("stage-duo-toolbar-keyboard")
        .accessibilityLabel(L10n.tr("键盘"))
    }

    private var duoWorkspaceMenu: some View {
        let menuItems = duoToolbar.fileInputMenuItems()
        let symbol = duoToolbar.sharedWorkspaceOpen
            ? "folder.fill"
            : (duoToolbar.supportsSharedWorkspace ? "folder" : "paperclip")
        return Menu {
            ForEach(menuItems) { item in
                if item.isDivider {
                    Divider()
                } else {
                    Button(role: item.destructive ? .destructive : nil) {
                        item.action()
                    } label: {
                        if let sym = item.symbol, !sym.isEmpty {
                            Label(item.title, systemImage: sym)
                        } else {
                            Text(item.title)
                        }
                    }
                    .disabled(item.disabled)
                }
            }
        } label: {
            Label(
                duoToolbar.supportsSharedWorkspace ? L10n.tr("文件与工作区") : L10n.tr("输入图片或文件"),
                systemImage: symbol
            )
        }
        .disabled(!duoToolbar.supportsSharedWorkspace && (!duoToolbar.controlEnabled || duoToolbar.fileInputBusy))
        .accessibilityIdentifier("stage-duo-toolbar-workspace")
    }

    private var duoVoiceButton: some View {
        let symbol: String = {
            if duoToolbar.voiceActive { return "stop.circle.fill" }
            if duoToolbar.micEnabled { return "headphones" }
            return "waveform"
        }()
        return Button(action: duoToolbar.onToggleVoice) {
            Label(duoToolbar.voiceActive ? L10n.tr("完成语音") : L10n.tr("语音输入"), systemImage: symbol)
        }
        .disabled(!duoToolbar.controlEnabled)
        .contextMenu {
            Button(action: duoToolbar.onToggleVoice) {
                Label(
                    duoToolbar.voiceActive ? L10n.tr("完成语音输入") : L10n.tr("免提语音输入"),
                    systemImage: "waveform"
                )
            }
            Button(action: duoToolbar.onToggleVirtualMic) {
                Label(
                    duoToolbar.micEnabled ? L10n.tr("关闭电脑麦克风") : L10n.tr("开启电脑麦克风"),
                    systemImage: "headphones"
                )
            }
        }
        .accessibilityIdentifier("stage-duo-toolbar-voice")
        .accessibilityLabel(L10n.tr("语音输入"))
    }
}
#endif

// MARK: - Tactile Porcelain Tabletop Mini-Laptop Control Deck (iPhone Duo Partially Open)

private final class StageTrackpadTouchView: UIView {
    var onTouchActivityChanged: ((Bool, Bool) -> Void)?
    private var activeTouches = NSHashTable<UITouch>.weakObjects()

    func syncActivity(beganNewTouch: Bool = false) {
        let recognizerActive = (gestureRecognizers ?? []).contains {
            $0.state == .began || $0.state == .changed
        }
        let active = !activeTouches.allObjects.isEmpty || recognizerActive
        onTouchActivityChanged?(active, beganNewTouch)
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        for t in touches {
            activeTouches.add(t)
        }
        syncActivity(beganNewTouch: true)
        super.touchesBegan(touches, with: event)
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        for t in touches {
            activeTouches.remove(t)
        }
        syncActivity(beganNewTouch: false)
        super.touchesEnded(touches, with: event)
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        for t in touches {
            activeTouches.remove(t)
        }
        syncActivity(beganNewTouch: false)
        super.touchesCancelled(touches, with: event)
    }

    override func willMove(toWindow newWindow: UIWindow?) {
        if newWindow == nil && !activeTouches.allObjects.isEmpty {
            activeTouches.removeAllObjects()
            onTouchActivityChanged?(false, false)
        }
        super.willMove(toWindow: newWindow)
    }
}

private struct StageTabletopTrackpadSurface: UIViewRepresentable {
    let isEnabled: Bool
    let onTouchActivity: (Bool, Bool) -> Void
    let onMove: (CGSize) -> Void
    let onLeftTap: (Bool) -> Void
    let onRightTap: () -> Void
    let onScroll: (Double, Double, StageScrollPhase) -> Void

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var parent: StageTabletopTrackpadSurface
        var lastOneFingerPt: CGPoint = .zero
        var lastTwoFingerPt: CGPoint = .zero
        var lastSingleTapUptime: TimeInterval = 0

        init(_ parent: StageTabletopTrackpadSurface) {
            self.parent = parent
        }

        @objc func handleOneFingerPan(_ gr: UIPanGestureRecognizer) {
            defer {
                if gr.state != .changed {
                    (gr.view as? StageTrackpadTouchView)?.syncActivity()
                }
            }
            guard parent.isEnabled, let view = gr.view else { return }
            let pt = gr.location(in: view)
            switch gr.state {
            case .began:
                lastOneFingerPt = pt
            case .changed:
                let dx = pt.x - lastOneFingerPt.x
                let dy = pt.y - lastOneFingerPt.y
                lastOneFingerPt = pt
                parent.onMove(CGSize(width: dx, height: dy))
            default:
                break
            }
        }

        @objc func handleTwoFingerPan(_ gr: UIPanGestureRecognizer) {
            defer {
                if gr.state != .changed {
                    (gr.view as? StageTrackpadTouchView)?.syncActivity()
                }
            }
            guard parent.isEnabled, let view = gr.view else { return }
            let pt = gr.location(in: view)
            switch gr.state {
            case .began:
                lastTwoFingerPt = pt
                parent.onScroll(0, 0, .began)
            case .changed:
                let dx = Double(pt.x - lastTwoFingerPt.x)
                let dy = Double(pt.y - lastTwoFingerPt.y)
                lastTwoFingerPt = pt
                parent.onScroll(dx, dy, .changed)
            case .ended:
                parent.onScroll(0, 0, .ended)
            case .cancelled, .failed:
                parent.onScroll(0, 0, .cancelled)
            default:
                break
            }
        }

        @objc func handleSingleTap(_ gr: UITapGestureRecognizer) {
            guard parent.isEnabled, gr.state == .ended else { return }
            OrbisHaptics.selectionChanged()
            let now = ProcessInfo.processInfo.systemUptime
            let isDouble = (now - lastSingleTapUptime) <= 0.30
            lastSingleTapUptime = isDouble ? 0 : now
            parent.onLeftTap(isDouble)
        }

        @objc func handleTwoFingerTap(_ gr: UITapGestureRecognizer) {
            guard parent.isEnabled, gr.state == .ended else { return }
            OrbisHaptics.commit()
            parent.onRightTap()
        }

        func gestureRecognizer(
            _: UIGestureRecognizer,
            shouldRecognizeSimultaneouslyWith _: UIGestureRecognizer
        ) -> Bool {
            false
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeUIView(context: Context) -> StageTrackpadTouchView {
        let view = StageTrackpadTouchView(frame: .zero)
        view.backgroundColor = .clear
        view.isMultipleTouchEnabled = true
        view.onTouchActivityChanged = { active, beganNewTouch in
            context.coordinator.parent.onTouchActivity(active, beganNewTouch)
        }

        let onePan = UIPanGestureRecognizer(
            target: context.coordinator,
            action: #selector(Coordinator.handleOneFingerPan(_:))
        )
        onePan.minimumNumberOfTouches = 1
        onePan.maximumNumberOfTouches = 1
        onePan.cancelsTouchesInView = false
        onePan.delegate = context.coordinator
        view.addGestureRecognizer(onePan)

        let twoPan = UIPanGestureRecognizer(
            target: context.coordinator,
            action: #selector(Coordinator.handleTwoFingerPan(_:))
        )
        twoPan.minimumNumberOfTouches = 2
        twoPan.maximumNumberOfTouches = 2
        twoPan.cancelsTouchesInView = false
        twoPan.delegate = context.coordinator
        view.addGestureRecognizer(twoPan)

        let oneTap = UITapGestureRecognizer(
            target: context.coordinator,
            action: #selector(Coordinator.handleSingleTap(_:))
        )
        oneTap.numberOfTouchesRequired = 1
        oneTap.numberOfTapsRequired = 1
        oneTap.cancelsTouchesInView = false
        view.addGestureRecognizer(oneTap)

        let twoTap = UITapGestureRecognizer(
            target: context.coordinator,
            action: #selector(Coordinator.handleTwoFingerTap(_:))
        )
        twoTap.numberOfTouchesRequired = 2
        twoTap.numberOfTapsRequired = 1
        twoTap.cancelsTouchesInView = false
        view.addGestureRecognizer(twoTap)

        return view
    }

    func updateUIView(_ uiView: StageTrackpadTouchView, context: Context) {
        context.coordinator.parent = self
        uiView.isUserInteractionEnabled = isEnabled
    }

    static func dismantleUIView(_ uiView: StageTrackpadTouchView, coordinator: Coordinator) {
        uiView.onTouchActivityChanged = nil
        coordinator.parent.onTouchActivity(false, false)
    }
}

private struct StageTabletopControlDeckView<
    KeyboardButton: View,
    VoiceButton: View,
    VirtualMicButton: View
>: View {
    let palette: OrbisPalette
    @ObservedObject var desktop: RemoteDesktopController
    let platform: String
    let isMacHost: Bool
    @Binding var cDeckMode: StageCDeckMode
    let viewportSize: CGSize
    let canvasSize: CGSize
    let menuSheetOpen: Bool
    let moreSheetOpen: Bool
    let keyboardActive: Bool
    let supportsSharedWorkspace: Bool
    let sharedWorkspaceOpen: Bool
    let fileInputMenuItems: () -> [OrbisMenuItem]
    let onOpenLauncher: () -> Void
    let onOpenMenu: () -> Void
    let onToggleSystemIme: () -> Void
    @ViewBuilder let keyboardButton: () -> KeyboardButton
    @ViewBuilder let voiceButton: () -> VoiceButton
    @ViewBuilder let virtualMicButton: () -> VirtualMicButton
    let onOpenSharedWorkspace: () -> Void
    let onExpandFullscreen: () -> Void
    let onOpenMore: () -> Void
    let onShowToast: (String) -> Void

    var body: some View {
        let p = palette
        let padShape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        let btnShape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        let effectiveCanvasSize = (canvasSize.width > 80 && canvasSize.height > 80)
            ? canvasSize
            : CGSize(width: max(320, viewportSize.width), height: max(180, viewportSize.height * 0.46))
        let compactHeader = viewportSize.height < 520

        VStack(spacing: compactHeader ? 5 : 7) {
            // 1. Top Window Switcher + [ ⌨ 键盘 | 🖱 触控板 ] Mode Toggle + Action Strip
            HStack(spacing: 5) {
                Button(action: onOpenLauncher) {
                    HStack(spacing: 6) {
                        StageAppIconBadge(
                            appId: desktop.currentStageAppId,
                            bundleId: desktop.currentStageBundleId,
                            appName: desktop.currentStageAppName,
                            iconPngBase64: desktop.currentStageIconPngBase64,
                            size: 20,
                            cornerRadius: 5.5
                        )
                        Text(desktop.currentStageDisplayTitle)
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(p.text)
                            .lineLimit(1)
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.up")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(p.secondary)
                    }
                    .padding(.leading, 8)
                    .padding(.trailing, 10)
                    .frame(height: compactHeader ? 30 : 34)
                    .frame(minWidth: 96, maxWidth: 200, alignment: .leading)
                }
                .buttonStyle(StagePorcelainButtonStyle(shape: Capsule(), palette: p, selected: false, intensity: 0.42))
                .accessibilityIdentifier("stage-tabletop-app-pill")

                let hasPlugin = desktop.stagePluginSurface != nil
                let cDeckOptions: [StageSlidingSegmentedOption<StageCDeckMode>] = {
                    var list: [StageSlidingSegmentedOption<StageCDeckMode>] = []
                    if let pluginSurface = desktop.stagePluginSurface {
                        list.append(
                            StageSlidingSegmentedOption(
                                id: StageCDeckMode.plugin,
                                title: pluginSurface.displayShortTitle
                            )
                        )
                    }
                    list.append(StageSlidingSegmentedOption(id: StageCDeckMode.keyboard, title: L10n.tr("键盘")))
                    list.append(StageSlidingSegmentedOption(id: StageCDeckMode.trackpad, title: L10n.tr("触控板")))
                    return list
                }()
                let effectiveDeckMode: StageCDeckMode = (!hasPlugin && cDeckMode == .plugin) ? .keyboard : cDeckMode

                StageSlidingSegmentedControl(
                    palette: p,
                    options: cDeckOptions,
                    selection: effectiveDeckMode,
                    trackCorner: 12,
                    slotCorner: 9,
                    minHeight: compactHeader ? 24 : 27,
                    onSelect: { next in cDeckMode = next }
                )
                .frame(width: hasPlugin ? 198 : 136)
                .accessibilityIdentifier("stage-cdeck-mode-toggle")

                Spacer(minLength: 2)

                deckDiscButton(
                    p: p,
                    symbol: "menubar.rectangle",
                    label: L10n.tr("应用菜单"),
                    size: compactHeader ? 30 : 32,
                    active: menuSheetOpen,
                    disabled: !desktop.controlEnabled,
                    action: onOpenMenu
                )

                if cDeckMode == .trackpad || viewportSize.width >= 600 {
                    keyboardButton()
                }

                if desktop.controlEnabled || supportsSharedWorkspace {
                    StageWorkspaceMenuDiscButton(
                        palette: p,
                        size: compactHeader ? 30 : 32,
                        controlEnabled: desktop.controlEnabled,
                        fileInputBusy: desktop.fileInputBusy,
                        supportsSharedWorkspace: supportsSharedWorkspace,
                        sharedWorkspaceOpen: sharedWorkspaceOpen,
                        items: fileInputMenuItems,
                        onOpenSharedWorkspace: onOpenSharedWorkspace
                    )
                }

                voiceButton()
                virtualMicButton()

                deckDiscButton(
                    p: p,
                    symbol: "arrow.up.left.and.arrow.down.right",
                    label: L10n.tr("铺满全屏"),
                    size: compactHeader ? 30 : 32,
                    active: false,
                    action: onExpandFullscreen
                )
                .accessibilityIdentifier("stage-tabletop-expand")

                deckDiscButton(
                    p: p,
                    symbol: "ellipsis",
                    label: L10n.tr("更多操作"),
                    size: compactHeader ? 30 : 32,
                    active: moreSheetOpen,
                    action: onOpenMore
                )
            }

            if cDeckMode == .plugin, let pluginSurface = desktop.stagePluginSurface {
                StagePluginDeckView(
                    palette: p,
                    desktop: desktop,
                    surface: pluginSurface
                )
                .padding(.horizontal, 4)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityIdentifier("stage-cdeck-plugin")
            } else if cDeckMode == .keyboard || (cDeckMode == .plugin && desktop.stagePluginSurface == nil) {
                StagePorcelainKeyboardDeckView(
                    palette: p,
                    desktop: desktop,
                    platform: platform,
                    isMacHost: isMacHost,
                    keyboardActive: keyboardActive,
                    onToggleSystemIme: onToggleSystemIme,
                    onShowToast: onShowToast
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityIdentifier("stage-cdeck-keyboard")
            } else {
                // 2. Center Multi-Touch Precision Glass Trackpad + Physical-Feel Click Buttons
                ZStack(alignment: .bottom) {
                    ZStack {
                        StageTabletopTrackpadSurface(
                            isEnabled: desktop.controlEnabled,
                            onTouchActivity: { active, beganNewTouch in
                                desktop.noteCanvasTouch(
                                    active: active,
                                    surface: .deckTrackpad,
                                    beganNewTouch: beganNewTouch
                                )
                            },
                            onMove: { delta in
                                desktop.sendTrackpadMove(
                                    viewDelta: delta,
                                    videoRectSize: effectiveCanvasSize
                                )
                            },
                            onLeftTap: { isDouble in
                                desktop.sendTrackpadClick(button: "left", doubleClick: isDouble)
                            },
                            onRightTap: {
                                desktop.sendTrackpadClick(button: "right")
                            },
                            onScroll: { dx, dy, phase in
                                desktop.sendTrackpadScroll(
                                    deltaX: dx * stageMouseWheelGainX(isMacHost: isMacHost),
                                    deltaY: dy * stageMouseWheelGainY(isMacHost: isMacHost),
                                    scrollPhase: phase
                                )
                            }
                        )

                        VStack(spacing: 4) {
                            Image(systemName: "hand.point.up.left")
                                .font(.system(size: 16, weight: .medium))
                                .foregroundStyle(p.secondary.opacity(0.45))
                            Text(L10n.tr("单指移动点按  双指滚动与右键"))
                                .font(.orbisCaption(.medium))
                                .foregroundStyle(p.secondary.opacity(0.58))
                                .lineLimit(1)
                        }
                        .allowsHitTesting(false)
                        .padding(.bottom, 28)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .stagePorcelainSurface(padShape, palette: p, inset: true, intensity: 0.56)

                    HStack(spacing: 8) {
                        deckMouseSwitchBarButton(p: p, shape: btnShape, button: .left, title: L10n.tr("左键"))
                        deckMouseSwitchBarButton(p: p, shape: btnShape, button: .middle, title: L10n.tr("中键"), maxWidth: 88)
                        deckMouseSwitchBarButton(p: p, shape: btnShape, button: .right, title: L10n.tr("右键"))
                    }
                    .padding(.horizontal, 10)
                    .padding(.bottom, 8)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityIdentifier("stage-tabletop-trackpad")

                // 3. Bottom Tactile Porcelain Modifier & Shortcut Keycap Strip
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        deckKeycap(p: p, title: "Esc") { desktop.sendKeyPress("Escape") }
                        deckKeycap(p: p, title: "Tab") { desktop.sendKeyPress("Tab") }
                        deckModifierCap(p: p, .ctrl)
                        deckModifierCap(p: p, .alt)
                        deckModifierCap(p: p, .meta)
                        deckModifierCap(p: p, .shift)
                        deckKeycap(p: p, title: L10n.tr("撤销")) {
                            desktop.sendKeyPress("z", explicitModifiers: [desktop.primaryShortcutModifier])
                            onShowToast(L10n.tr("已发送撤销"))
                        }
                        deckKeycap(p: p, title: L10n.tr("复制")) {
                            _ = desktop.copySelectionAndSyncClipboard()
                        }
                        deckKeycap(p: p, title: L10n.tr("粘贴")) {
                            _ = desktop.writeHostClipboardFromSystemAndPaste()
                        }
                        deckKeycap(p: p, title: "←") { desktop.sendKeyPress("ArrowLeft") }
                        deckKeycap(p: p, title: "↓") { desktop.sendKeyPress("ArrowDown") }
                        deckKeycap(p: p, title: "↑") { desktop.sendKeyPress("ArrowUp") }
                        deckKeycap(p: p, title: "→") { desktop.sendKeyPress("ArrowRight") }
                    }
                    .padding(.horizontal, 2)
                    .padding(.vertical, 2)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("stage-tabletop-deck")
    }

    private func deckDiscButton(
        p: OrbisPalette,
        symbol: String,
        label: String,
        size: CGFloat = 32,
        active: Bool,
        disabled: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: size <= 30 ? 12.5 : 13.5, weight: .semibold))
                .foregroundStyle(disabled ? p.faint : (active ? p.accent : p.secondary))
                .frame(width: size, height: size)
        }
        .buttonStyle(StagePorcelainButtonStyle(shape: Circle(), palette: p, selected: active, intensity: 0.4))
        .disabled(disabled)
        .accessibilityLabel(label)
    }

    private func deckMouseSwitchBarButton(
        p: OrbisPalette,
        shape: RoundedRectangle,
        button: RemoteDesktopMouseButton,
        title: String,
        maxWidth: CGFloat = .infinity
    ) -> some View {
        StageDeckMouseSwitchBarButton(
            palette: p,
            shape: shape,
            desktop: desktop,
            isMacHost: isMacHost,
            button: button,
            title: title,
            maxWidth: maxWidth
        )
    }

    private func deckKeycap(p: OrbisPalette, title: String, action: @escaping () -> Void) -> some View {
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        return Button {
            OrbisHaptics.selectionChanged()
            action()
        } label: {
            Text(title)
                .font(.orbisCaption(.semibold))
                .foregroundStyle(p.text)
                .padding(.horizontal, 10)
                .frame(minWidth: 34, minHeight: 30)
        }
        .buttonStyle(StagePorcelainButtonStyle(shape: shape, palette: p, selected: false, intensity: 0.4))
        .disabled(!desktop.controlEnabled)
    }

    private func deckModifierCap(p: OrbisPalette, _ modifier: RemoteDesktopModifier) -> some View {
        let armed = desktop.stickyModifiers.isArmed(modifier)
        let locked = desktop.stickyModifiers.isLocked(modifier)
        let label = modifier.keycapLabel(platform: platform)
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        return ZStack(alignment: .bottom) {
            Text(label)
                .font(.orbisCaption(armed ? .semibold : .medium))
                .foregroundStyle(armed ? p.accent : p.text)
                .padding(.horizontal, 9)
                .frame(minWidth: 36, minHeight: 30)
                .stagePorcelainSurface(shape, palette: p, inset: armed, intensity: locked ? 0.65 : 0.42)
            if locked {
                Capsule()
                    .fill(p.accent)
                    .frame(width: 14, height: 2.5)
                    .padding(.bottom, 2.5)
            }
        }
        .contentShape(shape)
        .onTapGesture {
            guard desktop.controlEnabled else { return }
            OrbisHaptics.selectionChanged()
            desktop.toggleModifier(modifier)
        }
        .onLongPressGesture(minimumDuration: 0.32) {
            guard desktop.controlEnabled else { return }
            OrbisHaptics.commit()
            desktop.toggleLockModifier(modifier)
        }
    }
}

// MARK: - 6-Row Tactile Porcelain ANSI MacBook/PC Keyboard C-Deck

private struct StagePorcelainKeyboardDeckView: View {
    let palette: OrbisPalette
    @ObservedObject var desktop: RemoteDesktopController
    let platform: String
    let isMacHost: Bool
    let keyboardActive: Bool
    let onToggleSystemIme: () -> Void
    let onShowToast: (String) -> Void

    var body: some View {
        let p = palette
        let bedShape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        let fnSpecs = stageCDeckFunctionRowSpecs(isMacHost: isMacHost)
        let ansiRows = stageCDeckAnsiRows(isMacHost: isMacHost)
        let shiftActive = desktop.stickyModifiers.isArmed(.shift)

        GeometryReader { kbGeo in
            let padH: CGFloat = kbGeo.size.width >= 760 ? 8 : 6
            let padV: CGFloat = kbGeo.size.height >= 260 ? 7 : 5
            let innerW = max(200, kbGeo.size.width - padH * 2)
            let innerH = max(140, kbGeo.size.height - padV * 2)
            let rowGap: CGFloat = innerH < 210 ? 3.5 : 5.0
            let keyGap: CGFloat = innerW < 640 ? 4.0 : 5.0
            let rawUnitH = (innerH - rowGap * 5) / 5.76
            let mainRowH = max(22, rawUnitH)
            let fnRowH = max(20, mainRowH * 0.76)
            let compactCaps = mainRowH < 34

            VStack(spacing: rowGap) {
                // Row 0: Function & Quick-Action Strip (Esc, Undo, Copy, Paste, F1..F12, Home/End/PgUp/PgDn)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: keyGap) {
                        ForEach(fnSpecs) { spec in
                            StagePorcelainKeyCapView(
                                palette: p,
                                spec: spec,
                                width: max(38, (innerW / 14.5) * spec.weight * 0.96),
                                height: fnRowH,
                                compact: true,
                                shiftActive: shiftActive,
                                isArmed: false,
                                isLocked: false,
                                isEnabled: desktop.controlEnabled,
                                onTrigger: { triggerKeySpec(spec) },
                                onLongPressModifier: nil
                            )
                        }
                    }
                    .padding(.leading, 1)
                    .padding(.trailing, 8)
                }
                .frame(height: fnRowH)
                .mask(
                    HStack(spacing: 0) {
                        Color.black
                        LinearGradient(
                            colors: [.black, .black.opacity(0.15)],
                            startPoint: .leading,
                            endPoint: .trailing
                        )
                        .frame(width: 8)
                    }
                )

                // Rows 1..5: Full 14.5-unit Staggered ANSI Matrix with Inverted-T Arrows
                ForEach(Array(ansiRows.enumerated()), id: \.offset) { _, row in
                    let totalWeight = max(1, row.reduce(CGFloat(0)) { $0 + $1.weight })
                    let usableRowW = max(120, innerW - CGFloat(max(0, row.count - 1)) * keyGap)
                    HStack(spacing: keyGap) {
                        ForEach(row) { spec in
                            let modState = modifierState(for: spec)
                            let imeSelected: Bool = {
                                if case .toggleSystemIme = spec.action { return keyboardActive }
                                return false
                            }()
                            let mouseBtn: RemoteDesktopMouseButton? = {
                                if case .mouseClick(let raw) = spec.action {
                                    return RemoteDesktopMouseButton(rawValue: raw)
                                }
                                return nil
                            }()
                            let mouseDepressed = mouseBtn.map { desktop.mouseSwitchState.isDepressed($0) } ?? false
                            let mouseLatched = mouseBtn.map { desktop.mouseSwitchState.isLatched($0) } ?? false
                            StagePorcelainKeyCapView(
                                palette: p,
                                spec: spec,
                                width: max(20, usableRowW * (spec.weight / totalWeight)),
                                height: mainRowH,
                                compact: compactCaps,
                                shiftActive: shiftActive,
                                isArmed: modState.armed || imeSelected || mouseDepressed,
                                isLocked: modState.locked || mouseLatched,
                                isEnabled: desktop.controlEnabled,
                                onTrigger: { triggerKeySpec(spec) },
                                onLongPressModifier: modState.modifier.map { mod in
                                    {
                                        OrbisHaptics.commit()
                                        desktop.toggleLockModifier(mod)
                                    }
                                },
                                onMomentaryMouseChange: mouseBtn.map { btn in
                                    { pressed in
                                        desktop.setMouseButtonMomentary(btn, source: .deckKeycap, pressed: pressed)
                                    }
                                }
                            )
                        }
                    }
                    .frame(width: innerW, height: mainRowH)
                }
            }
            .padding(.horizontal, padH)
            .padding(.vertical, padV)
            .frame(width: kbGeo.size.width, height: kbGeo.size.height)
        }
        .stagePorcelainSurface(bedShape, palette: p, inset: true, intensity: 0.50)
    }

    private func modifierState(for spec: StageCDeckKeySpec) -> (modifier: RemoteDesktopModifier?, armed: Bool, locked: Bool) {
        if case .modifier(let mod) = spec.action {
            return (
                mod,
                desktop.stickyModifiers.isArmed(mod),
                desktop.stickyModifiers.isLocked(mod)
            )
        }
        return (nil, false, false)
    }

    private func triggerKeySpec(_ spec: StageCDeckKeySpec) {
        guard desktop.controlEnabled else { return }
        switch spec.action {
        case .sendKey(let key):
            desktop.sendKeyPress(key)
        case .modifier(let mod):
            desktop.toggleModifier(mod)
        case .toggleSystemIme:
            onToggleSystemIme()
        case .mouseClick(let button):
            desktop.sendTrackpadClick(button: button)
        case .shortcutUndo:
            desktop.sendKeyPress("z", explicitModifiers: [desktop.primaryShortcutModifier])
            onShowToast(L10n.tr("已发送撤销"))
        case .shortcutCopy:
            _ = desktop.copySelectionAndSyncClipboard()
        case .shortcutPaste:
            _ = desktop.writeHostClipboardFromSystemAndPaste()
        }
    }
}

private struct StagePorcelainKeyCapView: View {
    let palette: OrbisPalette
    let spec: StageCDeckKeySpec
    let width: CGFloat
    let height: CGFloat
    let compact: Bool
    let shiftActive: Bool
    let isArmed: Bool
    let isLocked: Bool
    let isEnabled: Bool
    let onTrigger: () -> Void
    let onLongPressModifier: (() -> Void)?
    var onMomentaryMouseChange: ((Bool) -> Void)? = nil

    @State private var isPressed = false
    @State private var repeatTask: Task<Void, Never>? = nil
    @State private var didLongPressLock = false

    var body: some View {
        let p = palette
        let corner: CGFloat = compact ? 6.5 : 8.5
        let shape = RoundedRectangle(cornerRadius: corner, style: .continuous)
        let highlightText = isArmed || spec.isAccent

        ZStack(alignment: .bottom) {
            Group {
                if let sec = spec.secondary {
                    if compact {
                        HStack(spacing: 2) {
                            Text(shiftActive ? sec : spec.primary)
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(p.text)
                            Text(shiftActive ? spec.primary : sec)
                                .font(.system(size: 9.5, weight: .medium))
                                .foregroundStyle(p.secondary.opacity(0.76))
                        }
                    } else {
                        VStack(spacing: 0) {
                            Text(sec)
                                .font(.system(size: 10, weight: shiftActive ? .bold : .medium))
                                .foregroundStyle(shiftActive ? p.accent : p.secondary.opacity(0.78))
                                .lineLimit(1)
                            Text(spec.primary)
                                .font(.system(size: 13.5, weight: shiftActive ? .medium : .semibold))
                                .foregroundStyle(shiftActive ? p.secondary : p.text)
                                .lineLimit(1)
                        }
                    }
                } else {
                    let keyLabel: String = {
                        if AppLocalization.shared.language == .english {
                            if spec.id == "r5_lclick" { return "LMB" }
                            if spec.id == "r5_rclick" { return "RMB" }
                        }
                        return L10n.tr(spec.primary)
                    }()
                    let isSingleGlyph = keyLabel.count <= 2
                    let fontSize: CGFloat = {
                        if compact { return isSingleGlyph ? 12 : 10.5 }
                        return isSingleGlyph ? 14.5 : 12
                    }()
                    Text(keyLabel)
                        .font(.system(size: fontSize, weight: highlightText ? .semibold : .medium))
                        .foregroundStyle(
                            !isEnabled
                                ? p.faint
                                : (isArmed ? p.accent : (spec.isAccent ? p.text : p.text))
                        )
                        .lineLimit(1)
                        .minimumScaleFactor(0.72)
                        .padding(.horizontal, 3)
                }
            }
            .frame(width: width, height: height)
            .stagePorcelainSurface(
                shape,
                palette: p,
                inset: isPressed || isArmed,
                intensity: isLocked ? 0.66 : (spec.isAccent ? 0.50 : 0.42)
            )
            .scaleEffect(isPressed ? 0.97 : 1.0)

            if isLocked {
                Capsule()
                    .fill(p.accent)
                    .frame(width: min(16, width * 0.42), height: 2.5)
                    .padding(.bottom, 2.5)
            }
        }
        .contentShape(shape)
        .gesture(
            DragGesture(minimumDistance: 0)
                .onChanged { value in
                    guard isEnabled else { return }
                    let inside = value.location.x >= -10
                        && value.location.x <= width + 10
                        && value.location.y >= -10
                        && value.location.y <= height + 10
                    if !inside {
                        if isPressed {
                            cancelPress()
                        }
                        return
                    }
                    guard !isPressed else { return }
                    isPressed = true
                    didLongPressLock = false
                    if let mouseHoldFn = onMomentaryMouseChange {
                        OrbisHaptics.selectionChanged()
                        mouseHoldFn(true)
                    } else if spec.repeatable {
                        OrbisHaptics.selectionChanged()
                        onTrigger()
                        repeatTask?.cancel()
                        repeatTask = Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(340))
                            while !Task.isCancelled && isPressed {
                                onTrigger()
                                try? await Task.sleep(for: .milliseconds(65))
                            }
                        }
                    } else if let lockFn = onLongPressModifier {
                        repeatTask?.cancel()
                        repeatTask = Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(320))
                            guard !Task.isCancelled && isPressed else { return }
                            didLongPressLock = true
                            lockFn()
                        }
                    } else {
                        OrbisHaptics.selectionChanged()
                        onTrigger()
                    }
                }
                .onEnded { _ in
                    defer { cancelPress() }
                    guard isEnabled, isPressed else { return }
                    if onMomentaryMouseChange == nil && onLongPressModifier != nil && !didLongPressLock {
                        OrbisHaptics.selectionChanged()
                        onTrigger()
                    }
                }
        )
        .onDisappear {
            cancelPress()
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spec.primary)
        .accessibilityAddTraits(.isButton)
        .accessibilityAddTraits(isArmed ? .isSelected : [])
    }

    private func cancelPress() {
        let wasPressed = isPressed
        isPressed = false
        didLongPressLock = false
        repeatTask?.cancel()
        repeatTask = nil
        if wasPressed {
            onMomentaryMouseChange?(false)
        }
    }
}

// MARK: - Draggable Tactile Porcelain Mouse Microswitch & Scroll-Wheel Capsule (ADR-0156)

private struct StagePorcelainCircleActionButton: View {
    let palette: OrbisPalette
    let symbol: String
    let fontSize: CGFloat
    let label: String
    let size: CGFloat
    let active: Bool
    let tint: Color?
    let disabled: Bool
    let hapticOnTap: Bool
    let onLongPress: (() -> Void)?
    let action: () -> Void

    @State private var didLongPress = false

    var body: some View {
        Button {
            if didLongPress {
                didLongPress = false
                return
            }
            if hapticOnTap {
                OrbisHaptics.selectionChanged()
            }
            action()
        } label: {
            Image(systemName: symbol)
                .font(.system(size: fontSize, weight: .semibold))
                .foregroundStyle(disabled ? palette.faint : (active ? (tint ?? palette.accent) : palette.secondary))
                .frame(width: size, height: size)
        }
        .buttonStyle(StagePorcelainButtonStyle(shape: Circle(), palette: palette, selected: active, intensity: 0.4))
        .disabled(disabled)
        .simultaneousGesture(
            LongPressGesture(minimumDuration: 0.36)
                .onEnded { _ in
                    guard !disabled, let onLongPress else { return }
                    didLongPress = true
                    OrbisHaptics.commit()
                    onLongPress()
                }
        )
        .accessibilityLabel(label)
    }
}

@MainActor
private final class StageMiddleWheelScrubDriver {
    private static let notchSpanPt: Double = 14.0
    private static let minEmitIntervalSec: TimeInterval = 0.016
    private static let minHapticIntervalSec: TimeInterval = 0.028

    private(set) var isScrubbing = false
    private var axis: RemoteDesktopInputGeometry.StageSingleFingerAxis = .undecided
    private var pendingX: Double = 0
    private var pendingY: Double = 0
    private var notchProgressPt: CGFloat = 0
    private var lastNotchHapticUptime: TimeInterval = 0
    private var sentBegan = false
    private var momentumOpen = false
    private var lastEmitUptime: TimeInterval = 0
    private var flingTask: Task<Void, Never>?

    var isFlinging: Bool {
        flingTask != nil || momentumOpen
    }

    func stopFling(desktop: RemoteDesktopController?) {
        guard isFlinging else { return }
        flingTask?.cancel()
        flingTask = nil
        if momentumOpen {
            momentumOpen = false
            if desktop?.controlEnabled == true {
                desktop?.sendTrackpadScroll(deltaX: 0, deltaY: 0, scrollPhase: .ended)
            }
        }
    }

    func resetForTouchDown(desktop: RemoteDesktopController) {
        flingTask?.cancel()
        flingTask = nil
        if isScrubbing {
            desktop.noteCanvasTouch(active: false, surface: .wheelScrub)
        }
        if momentumOpen {
            momentumOpen = false
            if desktop.controlEnabled {
                desktop.sendTrackpadScroll(deltaX: 0, deltaY: 0, scrollPhase: .ended)
            }
        }
        isScrubbing = false
        axis = .undecided
        pendingX = 0
        pendingY = 0
        notchProgressPt = 0
        sentBegan = false
        lastEmitUptime = 0
    }

    func handlePanMove(
        total: CGPoint,
        step: CGPoint,
        canActivate: Bool,
        isMacHost: Bool,
        desktop: RemoteDesktopController
    ) -> Bool {
        guard desktop.controlEnabled else { return false }
        var effectiveStep = step
        if !isScrubbing {
            guard canActivate,
                  shouldActivateMiddleButtonWheelScrub(
                      totalDx: Double(total.x),
                      totalDy: Double(total.y)
                  ) else {
                return false
            }
            isScrubbing = true
            axis = abs(total.y) >= abs(total.x) * 0.85 ? .vertical : .horizontal
            effectiveStep = total
            desktop.noteCanvasTouch(active: true, surface: .wheelScrub, beganNewTouch: true)
            OrbisHaptics.selectionChanged()
            lastNotchHapticUptime = ProcessInfo.processInfo.systemUptime
        }

        let lockedDx: CGFloat = axis == .vertical ? 0 : effectiveStep.x
        let lockedDy: CGFloat = axis == .horizontal ? 0 : effectiveStep.y
        let activeStep = axis == .horizontal ? lockedDx : lockedDy
        notchProgressPt += activeStep
        let span = CGFloat(Self.notchSpanPt)
        let now = ProcessInfo.processInfo.systemUptime
        if abs(notchProgressPt) >= span {
            let notches = (notchProgressPt / span).rounded(.towardZero)
            notchProgressPt -= notches * span
            if (now - lastNotchHapticUptime) >= Self.minHapticIntervalSec {
                lastNotchHapticUptime = now
                OrbisHaptics.selectionChanged()
            }
        }

        let gainY = stageMouseWheelGainY(isMacHost: isMacHost, notchSpan: Self.notchSpanPt)
        let gainX = stageMouseWheelGainX(isMacHost: isMacHost, notchSpan: Self.notchSpanPt, horizontalBoost: 1.8)
        pendingX += Double(lockedDx) * gainX
        pendingY += Double(lockedDy) * gainY

        if !sentBegan || (now - lastEmitUptime) >= Self.minEmitIntervalSec {
            let sx = Int(pendingX.rounded())
            let sy = Int(pendingY.rounded())
            if sx != 0 || sy != 0 {
                pendingX -= Double(sx)
                pendingY -= Double(sy)
                lastEmitUptime = now
                let phase: StageScrollPhase = sentBegan ? .changed : .began
                sentBegan = true
                desktop.sendTrackpadScroll(
                    deltaX: Double(sx),
                    deltaY: Double(sy),
                    scrollPhase: phase
                )
            }
        }
        return true
    }

    func finishTouch(
        cancelled: Bool,
        velocityPtsPerSec: CGPoint,
        isMacHost: Bool,
        desktop: RemoteDesktopController
    ) {
        guard isScrubbing else { return }
        isScrubbing = false
        desktop.noteCanvasTouch(active: false, surface: .wheelScrub)
        let sx = Int(pendingX.rounded())
        let sy = Int(pendingY.rounded())
        pendingX = 0
        pendingY = 0

        if cancelled {
            if sentBegan {
                sentBegan = false
                desktop.sendTrackpadScroll(deltaX: 0, deltaY: 0, scrollPhase: .cancelled)
            }
            return
        }

        let lockedVx: CGFloat = axis == .vertical ? 0 : velocityPtsPerSec.x
        let lockedVy: CGFloat = axis == .horizontal ? 0 : velocityPtsPerSec.y
        let speed = hypot(lockedVx, lockedVy)
        let willStartInertia = desktop.controlEnabled && speed >= 220

        if sx != 0 || sy != 0 {
            let phase: StageScrollPhase = !sentBegan ? .began : (willStartInertia ? .changed : .ended)
            sentBegan = true
            desktop.sendTrackpadScroll(deltaX: Double(sx), deltaY: Double(sy), scrollPhase: phase)
        } else if sentBegan && !willStartInertia {
            desktop.sendTrackpadScroll(deltaX: 0, deltaY: 0, scrollPhase: .ended)
        }
        let hadSentBegan = sentBegan
        sentBegan = false

        guard willStartInertia else { return }
        let gainY = stageMouseWheelGainY(isMacHost: isMacHost, notchSpan: Self.notchSpanPt)
        let gainX = stageMouseWheelGainX(isMacHost: isMacHost, notchSpan: Self.notchSpanPt, horizontalBoost: 1.8)
        flingTask?.cancel()
        flingTask = Task { @MainActor [weak self, weak desktop] in
            var vx = Double(lockedVx) * 0.016
            var vy = Double(lockedVy) * 0.016
            var remX = 0.0
            var remY = 0.0
            var sentMomentum = false
            while !Task.isCancelled, let desktop, desktop.controlEnabled, hypot(vx, vy) >= 0.9 {
                try? await Task.sleep(for: .milliseconds(16))
                guard !Task.isCancelled else { break }
                remX += vx * gainX
                remY += vy * gainY
                let mx = Int(remX.rounded())
                let my = Int(remY.rounded())
                if mx != 0 || my != 0 {
                    remX -= Double(mx)
                    remY -= Double(my)
                    sentMomentum = true
                    self?.momentumOpen = true
                    desktop.sendTrackpadScroll(
                        deltaX: Double(mx),
                        deltaY: Double(my),
                        scrollPhase: .momentum
                    )
                }
                vx *= 0.88
                vy *= 0.88
            }
            if !Task.isCancelled, (sentMomentum || hadSentBegan), let desktop {
                self?.momentumOpen = false
                if desktop.controlEnabled {
                    desktop.sendTrackpadScroll(deltaX: 0, deltaY: 0, scrollPhase: .ended)
                }
            }
            self?.flingTask = nil
        }
    }

    func cancelImmediate(desktop: RemoteDesktopController?) {
        flingTask?.cancel()
        flingTask = nil
        let wasScrubbing = isScrubbing
        let shouldSendCancel = isScrubbing && sentBegan
        let shouldEndMomentum = !shouldSendCancel && momentumOpen
        isScrubbing = false
        sentBegan = false
        momentumOpen = false
        pendingX = 0
        pendingY = 0
        if wasScrubbing {
            desktop?.noteCanvasTouch(active: false, surface: .wheelScrub)
        }
        if shouldSendCancel {
            desktop?.sendTrackpadScroll(deltaX: 0, deltaY: 0, scrollPhase: .cancelled)
        } else if shouldEndMomentum, desktop?.controlEnabled == true {
            desktop?.sendTrackpadScroll(deltaX: 0, deltaY: 0, scrollPhase: .ended)
        }
    }
}

private final class StageNonExclusivePressUIView: UIView {
    var isEnabled = true
    var wasLatchedProvider: (() -> Bool)?
    var onPressBegan: ((Bool) -> Void)?
    var onPanMove: ((CGPoint, CGPoint) -> Bool)?
    var onPressEnded: ((Bool, Bool, TimeInterval, Bool, CGPoint) -> Bool)?

    private var activeTouchId: ObjectIdentifier?
    private var downUptime: TimeInterval = 0
    private var lastQualifiedShortTapUptime: TimeInterval = 0
    private var wasLatchedAtDown = false
    private var latchedDuringPress = false
    private var startPoint: CGPoint = .zero
    private var lastPoint: CGPoint = .zero
    private var lastSampleUptime: TimeInterval = 0
    private var velX: CGFloat = 0
    private var velY: CGFloat = 0
    private var unboundedDragActive = false

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
        isExclusiveTouch = false
        isMultipleTouchEnabled = false
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard isEnabled, activeTouchId == nil, let touch = touches.first else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let isDouble = lastQualifiedShortTapUptime > 0 && (now - lastQualifiedShortTapUptime) <= 0.30
        if isDouble {
            lastQualifiedShortTapUptime = 0
        }
        let pt = touch.location(in: self)
        activeTouchId = ObjectIdentifier(touch)
        downUptime = now
        startPoint = pt
        lastPoint = pt
        lastSampleUptime = now
        velX = 0
        velY = 0
        unboundedDragActive = false
        wasLatchedAtDown = wasLatchedProvider?() ?? false
        latchedDuringPress = isDouble && !wasLatchedAtDown
        onPressBegan?(isDouble)
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard let activeId = activeTouchId,
              let touch = touches.first(where: { ObjectIdentifier($0) == activeId }) else {
            return
        }
        let pt = touch.location(in: self)
        let now = ProcessInfo.processInfo.systemUptime
        let dt = max(0.001, min(0.08, now - lastSampleUptime))
        lastSampleUptime = now
        let step = CGPoint(x: pt.x - lastPoint.x, y: pt.y - lastPoint.y)
        let total = CGPoint(x: pt.x - startPoint.x, y: pt.y - startPoint.y)
        lastPoint = pt
        let instVx = step.x / CGFloat(dt)
        let instVy = step.y / CGFloat(dt)
        velX = velX == 0 ? instVx : (velX * 0.45 + instVx * 0.55)
        velY = velY == 0 ? instVy : (velY * 0.45 + instVy * 0.55)

        if onPanMove?(total, step) == true {
            unboundedDragActive = true
        }
        if !unboundedDragActive && !bounds.insetBy(dx: -14, dy: -14).contains(pt) {
            let dur = max(0, now - downUptime)
            activeTouchId = nil
            lastQualifiedShortTapUptime = 0
            _ = onPressEnded?(wasLatchedAtDown, latchedDuringPress, dur, true, .zero)
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard let activeId = activeTouchId,
              touches.contains(where: { ObjectIdentifier($0) == activeId }) else {
            return
        }
        let now = ProcessInfo.processInfo.systemUptime
        let dur = max(0, now - downUptime)
        let liftVel = (now - lastSampleUptime) <= 0.065 ? CGPoint(x: velX, y: velY) : .zero
        activeTouchId = nil
        unboundedDragActive = false
        let qualifiedShortTap = onPressEnded?(wasLatchedAtDown, latchedDuringPress, dur, false, liftVel) ?? false
        lastQualifiedShortTapUptime = qualifiedShortTap ? now : 0
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard let activeId = activeTouchId,
              touches.contains(where: { ObjectIdentifier($0) == activeId }) else {
            return
        }
        let dur = max(0, ProcessInfo.processInfo.systemUptime - downUptime)
        activeTouchId = nil
        unboundedDragActive = false
        lastQualifiedShortTapUptime = 0
        _ = onPressEnded?(wasLatchedAtDown, latchedDuringPress, dur, true, .zero)
    }
}

private struct StageNonExclusivePressOverlay: UIViewRepresentable {
    let isEnabled: Bool
    var wasLatched: Bool = false
    let onPressBegan: (Bool) -> Void
    var onPanMove: ((CGPoint, CGPoint) -> Bool)? = nil
    let onPressEnded: (Bool, Bool, TimeInterval, Bool, CGPoint) -> Bool

    func makeUIView(context: Context) -> StageNonExclusivePressUIView {
        let view = StageNonExclusivePressUIView()
        view.isEnabled = isEnabled
        view.wasLatchedProvider = { wasLatched }
        view.onPressBegan = onPressBegan
        view.onPanMove = onPanMove
        view.onPressEnded = onPressEnded
        return view
    }

    func updateUIView(_ uiView: StageNonExclusivePressUIView, context: Context) {
        uiView.isEnabled = isEnabled
        uiView.wasLatchedProvider = { wasLatched }
        uiView.onPressBegan = onPressBegan
        uiView.onPanMove = onPanMove
        uiView.onPressEnded = onPressEnded
    }
}

private struct StageDeckMouseSwitchBarButton: View {
    let palette: OrbisPalette
    let shape: RoundedRectangle
    @ObservedObject var desktop: RemoteDesktopController
    let isMacHost: Bool
    let button: RemoteDesktopMouseButton
    let title: String
    let maxWidth: CGFloat

    @State private var wheelScrub = StageMiddleWheelScrubDriver()
    @State private var momentaryTask: Task<Void, Never>? = nil
    @State private var isTouchDown = false
    @State private var engagedMomentary = false
    @State private var latchedDuringPress = false
    @State private var pendingDoubleTapLatch = false

    var body: some View {
        let p = palette
        let state = desktop.mouseSwitchState
        let depressed = state.isDepressed(button)
        let latched = state.isLatched(button)

        ZStack(alignment: .bottom) {
            HStack(spacing: 3) {
                Text(title)
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(depressed ? p.accent : p.text)
                if button == .middle {
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(depressed ? p.accent : p.secondary.opacity(0.75))
                }
            }
            .frame(maxWidth: maxWidth)
            .frame(height: 28)
            .stagePorcelainSurface(
                shape,
                palette: p,
                inset: depressed,
                intensity: latched ? 0.65 : 0.44
            )

            if latched {
                Capsule()
                    .fill(p.accent)
                    .frame(width: 16, height: 2.5)
                    .padding(.bottom, 2.5)
            }

            StageNonExclusivePressOverlay(
                isEnabled: desktop.controlEnabled,
                wasLatched: latched,
                onPressBegan: { isDoubleTap in
                    guard desktop.controlEnabled else { return }
                    momentaryTask?.cancel()
                    momentaryTask = nil
                    wheelScrub.resetForTouchDown(desktop: desktop)
                    isTouchDown = true
                    engagedMomentary = false
                    latchedDuringPress = false
                    pendingDoubleTapLatch = false

                    if isDoubleTap && !desktop.mouseSwitchState.isLatched(button) {
                        if button != .middle {
                            latchedDuringPress = true
                            OrbisHaptics.commit()
                            desktop.setMouseButtonLatched(button, locked: true, source: .deckBar, openCapsule: false)
                            engagedMomentary = true
                            desktop.setMouseButtonMomentary(button, source: .deckBar, pressed: true)
                            return
                        }
                        pendingDoubleTapLatch = true
                    }

                    if button != .middle {
                        OrbisHaptics.selectionChanged()
                        engagedMomentary = true
                        desktop.setMouseButtonMomentary(button, source: .deckBar, pressed: true)
                    } else if !desktop.mouseSwitchState.isLatched(.middle) {
                        momentaryTask = Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(90))
                            guard !Task.isCancelled, isTouchDown, !wheelScrub.isScrubbing else { return }
                            if pendingDoubleTapLatch {
                                pendingDoubleTapLatch = false
                                latchedDuringPress = true
                                OrbisHaptics.commit()
                                desktop.setMouseButtonLatched(.middle, locked: true, source: .deckBar, openCapsule: false)
                            } else {
                                OrbisHaptics.selectionChanged()
                            }
                            engagedMomentary = true
                            desktop.setMouseButtonMomentary(.middle, source: .deckBar, pressed: true)
                        }
                    }
                },
                onPanMove: button == .middle ? { total, step in
                    let active = wheelScrub.handlePanMove(
                        total: total,
                        step: step,
                        canActivate: !engagedMomentary && !latchedDuringPress,
                        isMacHost: isMacHost,
                        desktop: desktop
                    )
                    if active {
                        pendingDoubleTapLatch = false
                        momentaryTask?.cancel()
                        momentaryTask = nil
                    }
                    return active
                } : nil,
                onPressEnded: { wasLatchedAtDown, _, durationSec, cancelled, liftVel in
                    isTouchDown = false
                    momentaryTask?.cancel()
                    momentaryTask = nil
                    let wasLatchedInPress = latchedDuringPress
                    let shouldCommitDoubleTap = pendingDoubleTapLatch
                    latchedDuringPress = false
                    pendingDoubleTapLatch = false

                    if button == .middle && wheelScrub.isScrubbing {
                        wheelScrub.finishTouch(
                            cancelled: cancelled,
                            velocityPtsPerSec: liftVel,
                            isMacHost: isMacHost,
                            desktop: desktop
                        )
                        return false
                    }

                    let hadMomentary = engagedMomentary
                    engagedMomentary = false
                    if hadMomentary {
                        desktop.setMouseButtonMomentary(button, source: .deckBar, pressed: false)
                    }

                    if button == .middle && !cancelled && shouldCommitDoubleTap && !desktop.mouseSwitchState.isLatched(.middle) {
                        OrbisHaptics.commit()
                        desktop.setMouseButtonLatched(.middle, locked: true, source: .deckBar, openCapsule: false)
                        return false
                    }

                    if !cancelled && wasLatchedAtDown && !wasLatchedInPress && durationSec < 0.24 {
                        OrbisHaptics.selectionChanged()
                        desktop.setMouseButtonLatched(button, locked: false, openCapsule: false)
                        return false
                    }
                    if button == .middle && !cancelled && !wasLatchedAtDown && !wasLatchedInPress && !hadMomentary && durationSec < 0.24 {
                        OrbisHaptics.selectionChanged()
                        desktop.sendTrackpadClick(button: "middle")
                        return true
                    }
                    return !cancelled && !wasLatchedAtDown && !wasLatchedInPress && durationSec < 0.20
                }
            )
        }
        .frame(maxWidth: maxWidth)
        .frame(height: 28)
        .onChange(of: desktop.mouseSwitchState.canvasTouchSources) { _, sources in
            if button == .middle && sources.contains(.deckTrackpad) && isTouchDown && !engagedMomentary && !wheelScrub.isScrubbing && !desktop.mouseSwitchState.isLatched(.middle) {
                momentaryTask?.cancel()
                momentaryTask = nil
                engagedMomentary = true
                OrbisHaptics.selectionChanged()
                desktop.setMouseButtonMomentary(.middle, source: .deckBar, pressed: true)
            }
        }
        .onChange(of: desktop.mouseSwitchState.canvasTouchGeneration) { _, _ in
            if button == .middle && !isTouchDown && wheelScrub.isFlinging {
                wheelScrub.stopFling(desktop: desktop)
            }
        }
        .onChange(of: desktop.mouseSwitchState.wheelLocked) { _, locked in
            if button == .middle && !locked && wheelScrub.isFlinging {
                wheelScrub.stopFling(desktop: desktop)
            }
        }
        .onDisappear {
            isTouchDown = false
            momentaryTask?.cancel()
            momentaryTask = nil
            wheelScrub.cancelImmediate(desktop: desktop)
            if engagedMomentary {
                engagedMomentary = false
                desktop.setMouseButtonMomentary(button, source: .deckBar, pressed: false)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityAddTraits(.isButton)
        .accessibilityAddTraits(depressed ? .isSelected : [])
    }
}

private struct StageMouseMicroswitchCapsule: View {
    let palette: OrbisPalette
    @ObservedObject var desktop: RemoteDesktopController
    let isMacHost: Bool
    let onDragChanged: (CGSize) -> Void
    let onDragEnded: () -> Void
    let onShowToast: (String) -> Void

    var body: some View {
        let p = palette
        let state = desktop.mouseSwitchState
        HStack(spacing: 5) {
            HStack(spacing: 3) {
                Image(systemName: "computermouse.fill")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle((state.heldButtons.isEmpty && !state.wheelLocked) ? p.secondary : p.accent)
            }
            .frame(width: 22, height: 28)
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 2)
                    .onChanged { value in onDragChanged(value.translation) }
                    .onEnded { _ in onDragEnded() }
            )

            StageCapsuleMicroswitchKey(
                palette: p,
                desktop: desktop,
                isMacHost: isMacHost,
                button: .left,
                title: L10n.tr("左键"),
                onShowToast: onShowToast
            )
            StageCapsuleMicroswitchKey(
                palette: p,
                desktop: desktop,
                isMacHost: isMacHost,
                button: .middle,
                title: L10n.tr("中键"),
                onShowToast: onShowToast
            )
            StageCapsuleMicroswitchKey(
                palette: p,
                desktop: desktop,
                isMacHost: isMacHost,
                button: .right,
                title: L10n.tr("右键"),
                onShowToast: onShowToast
            )
            StageCapsuleWheelToggleKey(
                palette: p,
                desktop: desktop,
                onShowToast: onShowToast
            )

            Button {
                OrbisHaptics.selectionChanged()
                desktop.closeStageMouseCapsule()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(p.secondary)
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(StagePorcelainButtonStyle(shape: Circle(), palette: p, intensity: 0.36))
            .accessibilityLabel(L10n.tr("取消"))
        }
        .padding(.leading, 7)
        .padding(.trailing, 5)
        .padding(.vertical, 5)
        .stageFrostedCapsule(palette: p, shadowScale: 0.72)
    }
}

private struct StageCapsuleWheelToggleKey: View {
    let palette: OrbisPalette
    @ObservedObject var desktop: RemoteDesktopController
    let onShowToast: (String) -> Void

    var body: some View {
        let p = palette
        let active = desktop.mouseSwitchState.wheelLocked
        let shape = RoundedRectangle(cornerRadius: 9, style: .continuous)

        Button {
            guard desktop.controlEnabled else { return }
            OrbisHaptics.selectionChanged()
            let locked = desktop.toggleStageWheelLocked()
            onShowToast(L10n.tr(locked ? "已开启单指滚轮" : "已关闭单指滚轮"))
        } label: {
            ZStack(alignment: .bottom) {
                HStack(spacing: 3) {
                    if active {
                        Circle()
                            .fill(p.accent)
                            .frame(width: 5, height: 5)
                    }
                    Text(L10n.tr("滚轮"))
                        .font(.orbisCaption(active ? .semibold : .medium))
                        .foregroundStyle(active ? p.accent : p.text)
                        .lineLimit(1)
                }
                .padding(.horizontal, 8)
                .frame(minWidth: 42, minHeight: 28)
                .stagePorcelainSurface(
                    shape,
                    palette: p,
                    inset: active,
                    intensity: active ? 0.66 : 0.44
                )

                if active {
                    Capsule()
                        .fill(p.accent)
                        .frame(width: 14, height: 2.5)
                        .padding(.bottom, 2.5)
                }
            }
        }
        .buttonStyle(.plain)
        .disabled(!desktop.controlEnabled)
        .accessibilityLabel(L10n.tr("滚轮"))
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}

private struct StageCapsuleMicroswitchKey: View {
    let palette: OrbisPalette
    @ObservedObject var desktop: RemoteDesktopController
    let isMacHost: Bool
    let button: RemoteDesktopMouseButton
    let title: String
    let onShowToast: (String) -> Void

    @State private var wheelScrub = StageMiddleWheelScrubDriver()
    @State private var momentaryTask: Task<Void, Never>? = nil
    @State private var latchTask: Task<Void, Never>? = nil
    @State private var engagedMomentary = false
    @State private var pendingLatchOnLift = false
    @State private var handledDoubleTapAtBegan = false
    @State private var pendingDoubleTapLatch = false
    @State private var sawConcurrentCanvasStroke = false
    @State private var pressStartCanvasGeneration: Int = 0

    private var lockedToastText: String {
        switch button {
        case .left: return L10n.tr("左键已锁定")
        case .middle: return L10n.tr("中键已锁定")
        case .right: return L10n.tr("右键已锁定")
        }
    }

    var body: some View {
        let p = palette
        let state = desktop.mouseSwitchState
        let armed = state.isArmed(button)
        let depressed = state.isDepressed(button)
        let latched = state.isLatched(button) || pendingLatchOnLift
        let shape = RoundedRectangle(cornerRadius: 9, style: .continuous)

        ZStack(alignment: .bottom) {
            HStack(spacing: 3) {
                if depressed || armed {
                    Circle()
                        .fill(p.accent)
                        .opacity(depressed ? 1.0 : 0.45)
                        .frame(width: 5, height: 5)
                }
                Text(title)
                    .font(.orbisCaption((depressed || armed) ? .semibold : .medium))
                    .foregroundStyle((depressed || armed) ? p.accent : p.text)
                    .lineLimit(1)
                if button == .middle {
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle((depressed || armed) ? p.accent : p.secondary.opacity(0.75))
                }
            }
            .padding(.horizontal, 8)
            .frame(minWidth: 42, minHeight: 28)
            .stagePorcelainSurface(
                shape,
                palette: p,
                inset: depressed || armed,
                intensity: latched ? 0.66 : 0.44
            )

            if latched {
                Capsule()
                    .fill(p.accent)
                    .frame(width: 14, height: 2.5)
                    .padding(.bottom, 2.5)
            }

            StageNonExclusivePressOverlay(
                isEnabled: desktop.controlEnabled,
                wasLatched: state.isLatched(button),
                onPressBegan: { isDoubleTap in
                    momentaryTask?.cancel()
                    latchTask?.cancel()
                    wheelScrub.resetForTouchDown(desktop: desktop)
                    engagedMomentary = false
                    pendingLatchOnLift = false
                    handledDoubleTapAtBegan = false
                    pendingDoubleTapLatch = false
                    let snap = desktop.mouseSwitchState
                    pressStartCanvasGeneration = snap.canvasTouchGeneration
                    sawConcurrentCanvasStroke = snap.canvasTouchActive || !snap.canvasHeld.isEmpty
                    if !snap.isLatched(button) && isDoubleTap {
                        if button != .middle {
                            handledDoubleTapAtBegan = true
                            OrbisHaptics.commit()
                            desktop.setMouseButtonLatched(button, locked: true, source: .capsule, openCapsule: true)
                            onShowToast(lockedToastText)
                            return
                        }
                        pendingDoubleTapLatch = true
                    }

                    guard !snap.isLatched(button) else { return }

                    momentaryTask = Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(stageCapsuleMomentaryHoldMs))
                        guard !Task.isCancelled, !wheelScrub.isScrubbing else { return }
                        if pendingDoubleTapLatch {
                            pendingDoubleTapLatch = false
                            handledDoubleTapAtBegan = true
                            OrbisHaptics.commit()
                            desktop.setMouseButtonLatched(button, locked: true, source: .capsule, openCapsule: true)
                            onShowToast(lockedToastText)
                            return
                        }
                        engagedMomentary = true
                        OrbisHaptics.selectionChanged()
                        desktop.setMouseButtonMomentary(button, source: .capsule, pressed: true)
                    }
                    latchTask = Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(stageCapsuleLatchHoldMs))
                        guard !Task.isCancelled, !wheelScrub.isScrubbing, !handledDoubleTapAtBegan else { return }
                        let cur = desktop.mouseSwitchState
                        let concurrent = sawConcurrentCanvasStroke
                            || cur.canvasTouchActive
                            || cur.canvasTouchGeneration != pressStartCanvasGeneration
                            || !cur.canvasHeld.isEmpty
                        if !concurrent && !cur.isLatched(button) {
                            pendingLatchOnLift = true
                            OrbisHaptics.commit()
                        }
                    }
                },
                onPanMove: button == .middle ? { total, step in
                    let active = wheelScrub.handlePanMove(
                        total: total,
                        step: step,
                        canActivate: !engagedMomentary && !handledDoubleTapAtBegan,
                        isMacHost: isMacHost,
                        desktop: desktop
                    )
                    if active {
                        pendingDoubleTapLatch = false
                        momentaryTask?.cancel()
                        momentaryTask = nil
                        latchTask?.cancel()
                        latchTask = nil
                        pendingLatchOnLift = false
                    }
                    return active
                } : nil,
                onPressEnded: { wasLatchedAtDown, _, durationSec, cancelled, liftVel in
                    momentaryTask?.cancel()
                    momentaryTask = nil
                    latchTask?.cancel()
                    latchTask = nil
                    let wasHandledDoubleTap = handledDoubleTapAtBegan
                    let shouldCommitDoubleTap = pendingDoubleTapLatch
                    handledDoubleTapAtBegan = false
                    pendingDoubleTapLatch = false
                    let cur = desktop.mouseSwitchState
                    let concurrent = sawConcurrentCanvasStroke
                        || cur.canvasTouchActive
                        || cur.canvasTouchGeneration != pressStartCanvasGeneration
                        || !cur.canvasHeld.isEmpty
                    let shouldLatch = !cancelled && pendingLatchOnLift && !concurrent
                    let hadMomentary = engagedMomentary
                    engagedMomentary = false
                    pendingLatchOnLift = false
                    sawConcurrentCanvasStroke = false

                    if button == .middle && wheelScrub.isScrubbing {
                        wheelScrub.finishTouch(
                            cancelled: cancelled,
                            velocityPtsPerSec: liftVel,
                            isMacHost: isMacHost,
                            desktop: desktop
                        )
                        return false
                    }
                    if button == .middle && !cancelled && shouldCommitDoubleTap && !cur.isLatched(.middle) {
                        OrbisHaptics.commit()
                        desktop.setMouseButtonLatched(.middle, locked: true, source: .capsule, openCapsule: true)
                        onShowToast(lockedToastText)
                        return false
                    }
                    if wasHandledDoubleTap {
                        if hadMomentary {
                            desktop.setMouseButtonMomentary(button, source: .capsule, pressed: false)
                        }
                        return false
                    }
                    if shouldLatch {
                        desktop.setMouseButtonLatched(button, locked: true, source: .capsule, openCapsule: true)
                        if hadMomentary {
                            desktop.setMouseButtonMomentary(button, source: .capsule, pressed: false)
                        }
                        onShowToast(lockedToastText)
                        return false
                    }
                    if hadMomentary {
                        desktop.setMouseButtonMomentary(button, source: .capsule, pressed: false)
                    }
                    if !cancelled && durationSec < stageCapsuleShortTapMaxSec {
                        if wasLatchedAtDown {
                            OrbisHaptics.selectionChanged()
                            desktop.setMouseButtonLatched(button, locked: false, source: .capsule, openCapsule: true)
                            onShowToast(L10n.tr("已解除鼠键锁定"))
                            return false
                        }
                        if !hadMomentary {
                            OrbisHaptics.selectionChanged()
                            desktop.tapStageMouseCapsuleButton(button)
                            return true
                        }
                    }
                    return false
                }
            )
        }
        .onChange(of: desktop.mouseSwitchState.canvasTouchActive) { _, active in
            if active {
                sawConcurrentCanvasStroke = true
                if pendingLatchOnLift {
                    pendingLatchOnLift = false
                }
            }
        }
        .onChange(of: desktop.mouseSwitchState.canvasTouchGeneration) { _, gen in
            if gen != pressStartCanvasGeneration {
                sawConcurrentCanvasStroke = true
                if pendingLatchOnLift {
                    pendingLatchOnLift = false
                }
            }
            if button == .middle && !wheelScrub.isScrubbing && wheelScrub.isFlinging {
                wheelScrub.stopFling(desktop: desktop)
            }
        }
        .onChange(of: desktop.mouseSwitchState.wheelLocked) { _, locked in
            if button == .middle && !locked && wheelScrub.isFlinging {
                wheelScrub.stopFling(desktop: desktop)
            }
        }
        .onChange(of: desktop.mouseSwitchState.canvasHeld) { _, canvasHeld in
            if !canvasHeld.isEmpty {
                sawConcurrentCanvasStroke = true
                if pendingLatchOnLift {
                    pendingLatchOnLift = false
                }
            }
        }
        .onDisappear {
            momentaryTask?.cancel()
            momentaryTask = nil
            latchTask?.cancel()
            latchTask = nil
            wheelScrub.cancelImmediate(desktop: desktop)
            if engagedMomentary {
                engagedMomentary = false
                desktop.setMouseButtonMomentary(button, source: .capsule, pressed: false)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityAddTraits(.isButton)
        .accessibilityAddTraits((depressed || armed) ? .isSelected : [])
    }
}
#endif
