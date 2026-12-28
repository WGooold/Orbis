#if canImport(UIKit)
import AVFoundation
import SwiftUI
import UIKit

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
    let voiceActive: Bool
    let voiceLiveText: String
    let voiceHoldCancelArmed: Bool
    let voiceFinalizing: Bool
    let onVoicePressStart: (RemoteDesktopVoiceAnchor) -> Void
    let onVoicePressDrag: (CGFloat, CGFloat, RemoteDesktopVoiceAnchor) -> Void
    let onVoicePressRelease: (CGFloat, CGFloat, RemoteDesktopVoiceAnchor) -> Void
    let onVoicePressCancel: () -> Void
    let onSwitchToChat: () -> Void
    let onDisconnect: () -> Void

    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisReduceMotion) private var reduced
    @Environment(\.displayScale) private var displayScale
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
    @State private var keyboardFocused = false
    @State private var manualKeyboardOpen = false
    @State private var keyboardVisibleHeight: CGFloat = 0
    @State private var composingPreview = ""
    @State private var landscapeRailHidden = false
    @State private var moreSheetOpen = false
    @State private var menuSheetOpen = false
    @State private var canvasViewportSize: CGSize = .zero
    @State private var canvasBottomChromeInset: CGFloat = 0
    @State private var armedMouseButton: String? = nil
    @State private var localActionToast: String? = nil
    @State private var localActionToastTask: Task<Void, Never>? = nil
    @State private var radialFanOpen = false
    @State private var radialAnchorPt: CGPoint = .zero
    @State private var radialEverEngaged = false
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
        keyboardFocused || keyboardVisibleHeight > 1
    }

    private var activeImePanY: CGFloat {
        guard keyboardActive else { return 0 }
        let focusNormY = desktop.stageTextFocus.caretNormRect?.centerNormY ?? desktop.stageLastTapNormY
        let effectiveKeyboardOverlap = max(0, keyboardVisibleHeight - canvasBottomChromeInset)
        return computeStageImePanY(
            canvasHeight: canvasViewportSize.height,
            keyboardHeight: effectiveKeyboardOverlap,
            keyRowHeight: keyboardVisibleHeight > 0 ? 44 : 0,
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

    private func triggerRadialFanAction(_ action: StageRadialFanAction) {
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
        case .rightClick:
            OrbisHaptics.selectionChanged()
            if desktop.pointerMode == .trackpad {
                desktop.sendTrackpadClick(button: "right")
                showLocalStageToast(L10n.tr("已发送右键"))
            } else {
                armedMouseButton = (armedMouseButton == "right") ? nil : "right"
            }
        case .middleClick:
            OrbisHaptics.selectionChanged()
            if desktop.pointerMode == .trackpad {
                desktop.sendTrackpadClick(button: "middle")
                showLocalStageToast(L10n.tr("已发送中键"))
            } else {
                armedMouseButton = (armedMouseButton == "middle") ? nil : "middle"
            }
        }
    }

    var body: some View {
        let p = palette

        ZStack {
            p.base.ignoresSafeArea(.all)

            // Porcelain-framed Stage canvas placed inside `.ignoresSafeArea(.keyboard)` so
            // opening/closing the soft keyboard NEVER changes `viewportPoints`.
            GeometryReader { geo in
                let isLandscape = geo.size.width > geo.size.height
                let bottomChromeInset = geo.safeAreaInsets.bottom + (isLandscape ? 0 : 66)
                let bedCorner: CGFloat = isLandscape ? 8 : 12
                let bedShape = RoundedRectangle(cornerRadius: bedCorner, style: .continuous)
                let dockAppsCount = stageDockApps(from: desktop.stageLauncherApps, custom: dockCustomState).count
                let hasLauncherWindows = !desktop.stageLauncherWindows.isEmpty
                let showLauncherDock = dockAppsCount > 0 || !desktop.stageLauncherApps.isEmpty
                let basePeekPt: CGFloat = {
                    if showLauncherDock && hasLauncherWindows { return 372 }
                    if showLauncherDock { return 324 }
                    return 248
                }()
                let launcherFullTargetPt = max(
                    260,
                    geo.size.height + geo.safeAreaInsets.bottom - 8
                )
                let launcherPeekTargetPt = max(
                    min(200, launcherFullTargetPt),
                    min(launcherFullTargetPt * 0.66, basePeekPt + geo.safeAreaInsets.bottom)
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

                ZStack {
                    p.base

                    StageDirectImeProxy(
                        isFocused: Binding(
                            get: { isForegroundVisible && keyboardFocused && desktop.controlEnabled && launcherState == .closed },
                            set: { next in
                                keyboardFocused = next
                                if !next {
                                    manualKeyboardOpen = false
                                    composingPreview = ""
                                }
                            }
                        ),
                        resetToken: desktop.stageTextResetToken,
                        isSecureTextTarget: desktop.stageTextFocus.secure,
                        hasActiveCommandModifiers: desktop.stickyModifiers.hasNonShiftArmed,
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

                    VStack(spacing: 0) {
                        ZStack {
                            RemoteDesktopCanvasRepresentable(
                                desktop: desktop,
                                isMacHost: isMacHost,
                                wheelModeLocked: false,
                                zoomScale: $zoomScale,
                                resetZoomToken: resetZoomToken,
                                toggleOverviewToken: toggleOverviewToken,
                                imePanY: activeImePanY,
                                isStageMode: true,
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
                                },
                                armedMouseButton: armedMouseButton,
                                onConsumeArmedMouseButton: {
                                    armedMouseButton = nil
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
                                // Seal 1pt remote window chrome bleed around the outer perimeter
                                bedShape.strokeBorder(p.base, lineWidth: 1.0)
                                // Continuous, uniform porcelain hairline border seated flush on the inner rim
                                RoundedRectangle(cornerRadius: max(0, bedCorner - 1.0), style: .continuous)
                                    .inset(by: 1.0)
                                    .strokeBorder(
                                        p.outline.opacity(p.dark ? 0.58 : 0.78),
                                        lineWidth: 0.75
                                    )
                            }
                            .allowsHitTesting(false)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(
                            GeometryReader { canvasGeo in
                                Color.clear
                                    .onAppear {
                                        syncViewportSize(canvasGeo.size)
                                    }
                                    .onChange(of: canvasGeo.size) { _, nextSize in
                                        syncViewportSize(nextSize)
                                    }
                            }
                        )
                        .padding(.horizontal, 3)
                        .padding(.top, isLandscape ? 3 : 2)
                        .padding(.bottom, isLandscape ? 3 : 2)
                        .ignoresSafeArea(.container, edges: isLandscape ? .all : .horizontal)

                        if !isLandscape {
                            let barFade = max(0, min(1, 1.0 - Double(livePeekFraction) * 1.45))
                            let barLift = -min(18, liveLauncherHeightPt * 0.14)
                            portraitBottomBar(
                                p: p,
                                viewportSize: geo.size,
                                peekTargetPt: launcherPeekTargetPt,
                                fullTargetPt: launcherFullTargetPt,
                                barFade: keyboardActive ? 0 : barFade,
                                barLiftPt: barLift
                            )
                                .padding(.horizontal, 12)
                                .padding(.top, 8)
                                .padding(.bottom, max(6, geo.safeAreaInsets.bottom > 0 ? 4 : 8))
                                .offset(y: keyboardActive ? 14 : 0)
                                .scaleEffect(keyboardActive ? 0.96 : 1.0)
                                .animation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90), value: keyboardActive)
                                .allowsHitTesting(!keyboardActive && launcherState == .closed)
                                .accessibilityHidden(keyboardActive || launcherState != .closed)
                        }
                    }

                    if isLandscape && !keyboardActive && launcherState == .closed {
                        landscapeRightRailOverlay(p: p, isLandscape: isLandscape, viewportSize: geo.size)
                            .transition(.move(edge: .trailing).combined(with: .opacity))
                    }

                    // Single-shot armed Right / Middle click banner (DirectTouch precision override)
                    if let armed = armedMouseButton, desktop.controlEnabled, launcherState == .closed {
                        let bannerText = armed == "middle"
                            ? L10n.tr("点画面任意处触发中键")
                            : L10n.tr("点画面任意处触发右键")
                        VStack {
                            HStack(spacing: 8) {
                                Image(systemName: "computermouse.fill")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(p.accent)
                                Text(bannerText)
                                    .font(.orbisLabel(.semibold))
                                    .foregroundStyle(p.text)
                                    .lineLimit(1)
                                Button {
                                    OrbisHaptics.selectionChanged()
                                    armedMouseButton = nil
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 10.5, weight: .bold))
                                        .foregroundStyle(p.secondary)
                                        .frame(width: 24, height: 24)
                                }
                                .buttonStyle(StagePorcelainButtonStyle(shape: Circle(), palette: p, intensity: 0.36))
                                .accessibilityLabel(L10n.tr("取消"))
                            }
                            .padding(.leading, 13)
                            .padding(.trailing, 6)
                            .padding(.vertical, 6)
                            .stageFrostedCapsule(palette: p, shadowScale: 0.72)
                            .padding(.top, 10)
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
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
                            .allowsHitTesting(false)
                            .accessibilityIdentifier("stage-voice-draft")
                    }

                    if let toast = activeToastMessage ?? (desktop.fileInputBusy ? (L10n.tr("正在输入 {0}…", desktop.fileInputLabel ?? L10n.tr("文件")) + " (\(min(100, max(0, Int(((desktop.fileInputProgress ?? 0) * 100.0).rounded()))))%)") : nil), launcherState == .closed {
                        VStack {
                            Spacer()
                            Text(toast)
                                .font(.orbisLabel(.medium))
                                .foregroundStyle(p.text)
                                .lineLimit(2)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 9)
                                .stageFrostedCapsule(palette: p, shadowScale: 0.65)
                                .padding(.bottom, keyboardActive ? (keyboardVisibleHeight + 56) : (isLandscape ? 18 : 78))
                                .animation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90), value: keyboardActive)
                        }
                        .allowsHitTesting(false)
                        .transition(.opacity.combined(with: .move(edge: .bottom)))
                    }

                    if radialFanOpen && desktop.controlEnabled {
                        let clampedCenter = clampStageRadialFanCenter(
                            anchor: radialAnchorPt,
                            viewportSize: geo.size,
                            isLandscape: isLandscape
                        )
                        StageKeyboardRadialFanOverlay(
                            palette: p,
                            center: clampedCenter,
                            viewportSize: geo.size,
                            hit: radialHit,
                            everEngaged: radialEverEngaged,
                            isLandscape: isLandscape,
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
                                    appId: group.bundleId,
                                    appName: group.appName,
                                    pid: group.pid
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
                }
                .onChange(of: bottomChromeInset) { _, next in
                    canvasBottomChromeInset = next
                }
                .onChange(of: desktop.controlEnabled) { _, enabled in
                    if !enabled {
                        manualKeyboardOpen = false
                        keyboardFocused = false
                        armedMouseButton = nil
                        radialFanOpen = false
                        radialEverEngaged = false
                    }
                }
                .onChange(of: isForegroundVisible) { _, visible in
                    if !visible {
                        armedMouseButton = nil
                        radialFanOpen = false
                        radialEverEngaged = false
                    }
                }
            }
            .ignoresSafeArea(.keyboard, edges: .bottom)
            .ignoresSafeArea(.container, edges: .horizontal)

            // Floating single-row porcelain keycap modifier & arrow bar OUTSIDE `.ignoresSafeArea(.keyboard)`
            // so it rides flush above the iOS soft keyboard.
            if keyboardActive && desktop.controlEnabled && launcherState == .closed {
                VStack(spacing: 0) {
                    Spacer(minLength: 0)
                    if !composingPreview.isEmpty {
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
                    stageModifierKeyBar(p: p)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .animation(reduced ? nil : .easeOut(duration: 0.16), value: composingPreview.isEmpty)
                .transition(.move(edge: .bottom).combined(with: .opacity))
                .zIndex(8)
            }
        }
        .animation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90), value: keyboardActive)
        .environment(\.orbisAppearance, OrbisAppearance.mist.rawValue)
        .statusBarHidden(false)
        .sheet(isPresented: $moreSheetOpen) {
            StageMoreSheet(
                desktop: desktop,
                supportsSharedWorkspace: supportsSharedWorkspace,
                onOpenSharedWorkspace: onOpenSharedWorkspace.map { openWs in
                    {
                        moreSheetOpen = false
                        manualKeyboardOpen = false
                        keyboardFocused = false
                        openWs()
                    }
                },
                onOpenBarcodeScanner: onOpenBarcodeScanner.map { fn in
                    {
                        moreSheetOpen = false
                        manualKeyboardOpen = false
                        keyboardFocused = false
                        fn()
                    }
                },
                onOpenSignaturePad: onOpenSignaturePad.map { fn in
                    {
                        moreSheetOpen = false
                        manualKeyboardOpen = false
                        keyboardFocused = false
                        fn()
                    }
                },
                onSwitchToChat: {
                    moreSheetOpen = false
                    manualKeyboardOpen = false
                    keyboardFocused = false
                    onSwitchToChat()
                },
                onDismiss: { moreSheetOpen = false },
                onDisconnect: {
                    moreSheetOpen = false
                    onDisconnect()
                }
            )
            .presentationDetents([.fraction(0.68), .large])
            .presentationDragIndicator(.hidden)
            .presentationCornerRadius(OrbisRadius.sheet)
            .presentationBackground(p.base)
        }
        .sheet(isPresented: $menuSheetOpen) {
            StageAppMenuSheet(
                desktop: desktop,
                onDismiss: { menuSheetOpen = false }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
            .presentationBackground(p.base)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { note in
            updateKeyboardHeight(from: note, hiding: false)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { note in
            updateKeyboardHeight(from: note, hiding: true)
        }
        .onChange(of: isForegroundVisible) { _, visible in
            if !visible {
                manualKeyboardOpen = false
                keyboardFocused = false
                keyboardVisibleHeight = 0
                composingPreview = ""
                moreSheetOpen = false
                menuSheetOpen = false
                onVoicePressCancel()
            }
        }
        .onChange(of: desktop.stageTapFocusSettlement) { _, settlement in
            guard let settlement,
                  isForegroundVisible,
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
                if !keyboardActive {
                    manualKeyboardOpen = false
                }
                if !keyboardFocused {
                    withAnimation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90)) {
                        keyboardFocused = true
                    }
                }
            case .dismissAuto:
                if keyboardActive {
                    manualKeyboardOpen = false
                    withAnimation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90)) {
                        keyboardFocused = false
                    }
                }
            case .none:
                break
            }
        }
        .onAppear {
            dockCustomState = StageDockStore.load(hostId: hostIdentityKey)
        }
        .onChange(of: hostIdentityKey) { _, nextHostId in
            dockCustomState = StageDockStore.load(hostId: nextHostId)
        }
        .onChange(of: desktop.stageState?.activeWindowId) { prevId, nextId in
            if prevId != nil, prevId != nextId, keyboardActive, !manualKeyboardOpen {
                withAnimation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90)) {
                    keyboardFocused = false
                }
            }
        }
        .onChange(of: launcherState) { _, next in
            if next != .closed {
                manualKeyboardOpen = false
                keyboardFocused = false
                desktop.requestStageLauncherList(includeThumbnails: true)
            } else {
                openFullLauncherInDockEdit = false
            }
        }
        .onChange(of: desktop.stageRequestedLauncherOpenToken) { _, _ in
            guard isForegroundVisible else { return }
            withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                launcherState = .full
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("stage-workspace-view")
    }

    // MARK: - Portrait Bottom Floating Frosted Jade Bar

    private func portraitBottomBar(
        p: OrbisPalette,
        viewportSize: CGSize,
        peekTargetPt: CGFloat,
        fullTargetPt: CGFloat,
        barFade: Double = 1.0,
        barLiftPt: CGFloat = 0
    ) -> some View {
        let hasSplit = desktop.hasStageSecondaryWindow
        let discSize: CGFloat = hasSplit ? 34 : 36
        let itemSpacing: CGFloat = hasSplit ? 5 : 7

        return VStack(spacing: 0) {
            ZStack(alignment: .bottom) {
                Color.clear
                StageRecessedGrip(
                    palette: p,
                    width: isPullingBottomBar ? 46 : 36,
                    height: 4.5,
                    emphasized: isPullingBottomBar && dragDetentZone == .full
                )
                .padding(.bottom, 6)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 26)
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
                            iconPngBase64: desktop.stageSwitchingTarget?.iconPngBase64 ?? desktop.activeStageWindow?.iconPngBase64,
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
                    .padding(.leading, 9)
                    .padding(.trailing, 12)
                    .frame(height: 40)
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
                    manualKeyboardOpen = false
                    keyboardFocused = false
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
                            manualKeyboardOpen = false
                            keyboardFocused = false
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

                stageCircleBarButton(
                    p: p,
                    symbol: "ellipsis",
                    label: L10n.tr("更多操作"),
                    size: discSize,
                    active: moreSheetOpen
                ) {
                    OrbisHaptics.selectionChanged()
                    moreSheetOpen = true
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .stageFrostedCapsule(palette: p, shadowScale: 0.9)
        }
        .opacity(barFade)
        .offset(y: barLiftPt)
        .gesture(
            DragGesture(minimumDistance: 4, coordinateSpace: .global)
                .onChanged { value in
                    let up = max(0, -value.translation.height)
                    if !isPullingBottomBar && up > 2 {
                        isPullingBottomBar = true
                        dragDetentZone = .closed
                        manualKeyboardOpen = false
                        keyboardFocused = false
                        _ = desktop.requestStageLauncherList(includeThumbnails: true)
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
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundStyle(disabled ? p.faint : (active ? (tint ?? p.accent) : p.secondary))
                .frame(width: size, height: size)
        }
        .buttonStyle(StagePorcelainButtonStyle(shape: Circle(), palette: p, selected: active, intensity: 0.4))
        .disabled(disabled)
        .accessibilityLabel(label)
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
        viewportSize: CGSize
    ) -> some View {
        StageKeyboardRadialGestureView(
            active: !isLandscape && keyboardActive,
            disabled: !desktop.controlEnabled,
            size: size,
            onShortTap: {
                OrbisHaptics.selectionChanged()
                withAnimation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90)) {
                    if keyboardActive {
                        manualKeyboardOpen = false
                        keyboardFocused = false
                    } else {
                        manualKeyboardOpen = true
                        keyboardFocused = true
                    }
                }
            },
            onFanOpen: { center, fingerPt in
                radialAnchorPt = center
                let initialHit = resolveStageRadialFanTouchHit(
                    anchor: center,
                    fingerPoint: fingerPt,
                    viewportSize: viewportSize,
                    isLandscape: isLandscape
                )
                radialEverEngaged = initialHit.action != nil || !initialHit.inDeadZone
                radialHit = initialHit
                radialFanOpen = true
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
                    isLandscape: isLandscape
                )
                if nextHit.action != nil || !nextHit.inDeadZone {
                    radialEverEngaged = true
                }
                if nextHit.action != radialHit.action {
                    if nextHit.action == .pasteFromPhone {
                        OrbisHaptics.commit()
                    } else {
                        OrbisHaptics.selectionChanged()
                    }
                }
                radialHit = nextHit
            },
            onFanRelease: { fingerPt in
                let finalHit = resolveStageRadialFanTouchHit(
                    anchor: radialAnchorPt,
                    fingerPoint: fingerPt,
                    viewportSize: viewportSize,
                    isLandscape: isLandscape
                )
                radialFanOpen = false
                radialEverEngaged = false
                if let action = finalHit.action {
                    triggerRadialFanAction(action)
                }
            },
            onFanCancel: {
                radialFanOpen = false
                radialEverEngaged = false
            }
        )
    }

    // MARK: - Landscape Compact Right Vertical Frosted Jade Rail

    private func landscapeRightRailOverlay(
        p: OrbisPalette,
        isLandscape: Bool,
        viewportSize: CGSize
    ) -> some View {
        HStack {
            Spacer()
            if landscapeRailHidden {
                Button {
                    OrbisHaptics.selectionChanged()
                    withAnimation(reduced ? nil : .easeOut(duration: 0.2)) {
                        landscapeRailHidden = false
                    }
                } label: {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(p.secondary)
                        .frame(width: 24, height: 54)
                        .stageFrostedCapsule(palette: p, shadowScale: 0.65)
                }
                .buttonStyle(.plain)
                .padding(.trailing, 4)
                .accessibilityLabel(L10n.tr("显示工具栏"))
            } else {
                VStack(spacing: 6) {
                    railButton(p: p, symbol: "square.grid.2x2", label: L10n.tr("应用与窗口")) {
                        withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                            launcherState = .full
                        }
                    }
                    railButton(p: p, symbol: "menubar.rectangle", label: L10n.tr("应用菜单"), active: menuSheetOpen, disabled: !desktop.controlEnabled) {
                        manualKeyboardOpen = false
                        keyboardFocused = false
                        desktop.requestStageMenuList()
                        menuSheetOpen = true
                    }
                    stageKeyboardRadialButton(
                        p: p,
                        size: 34,
                        isLandscape: isLandscape,
                        viewportSize: viewportSize
                    )
                    .accessibilityIdentifier("stage-rail-keyboard")
                    if desktop.controlEnabled || (supportsSharedWorkspace && onOpenSharedWorkspace != nil) {
                        StageWorkspaceMenuDiscButton(
                            palette: p,
                            size: 34,
                            controlEnabled: desktop.controlEnabled,
                            fileInputBusy: desktop.fileInputBusy,
                            supportsSharedWorkspace: supportsSharedWorkspace && onOpenSharedWorkspace != nil,
                            sharedWorkspaceOpen: sharedWorkspaceOpen,
                            items: fileInputMenuItems,
                            onOpenSharedWorkspace: {
                                manualKeyboardOpen = false
                                keyboardFocused = false
                                moreSheetOpen = false
                                menuSheetOpen = false
                                onOpenSharedWorkspace?()
                            }
                        )
                        .accessibilityIdentifier("stage-rail-file-input")
                    }
                    stageVoiceHoldButton(anchor: .rightEdge, size: 34)
                        .accessibilityIdentifier("stage-rail-voice")
                    if desktop.micEnabled {
                        stageVirtualMicActiveButton(p: p, size: 34)
                            .accessibilityIdentifier("stage-rail-virtual-mic")
                    }
                    railButton(
                        p: p,
                        symbol: desktop.pointerMode == .direct ? "hand.tap" : "rectangle.and.hand.point.up.left",
                        label: desktop.pointerMode == .direct ? L10n.tr("直点触控") : L10n.tr("玻璃触控板"),
                        active: desktop.pointerMode == .trackpad
                    ) {
                        desktop.setPointerMode(desktop.pointerMode == .direct ? .trackpad : .direct)
                    }
                    railButton(p: p, symbol: "doc.on.doc", label: L10n.tr("复制"), disabled: !desktop.controlEnabled) {
                        _ = desktop.copySelectionAndSyncClipboard()
                    }
                    railButton(p: p, symbol: "doc.on.clipboard", label: L10n.tr("粘贴"), disabled: !desktop.controlEnabled) {
                        _ = desktop.writeHostClipboardFromSystemAndPaste()
                    }
                    railButton(p: p, symbol: "chevron.right.to.line", label: L10n.tr("收起工具栏")) {
                        withAnimation(reduced ? nil : .easeOut(duration: 0.2)) {
                            landscapeRailHidden = true
                        }
                    }
                    railButton(p: p, symbol: "ellipsis", label: L10n.tr("更多操作"), active: moreSheetOpen) {
                        moreSheetOpen = true
                    }
                }
                .padding(.vertical, 8)
                .padding(.horizontal, 6)
                .stageFrostedCapsule(palette: p, shadowScale: 0.85)
                .padding(.trailing, 8)
            }
        }
    }

    private func railButton(
        p: OrbisPalette,
        symbol: String,
        label: String,
        active: Bool = false,
        disabled: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            OrbisHaptics.selectionChanged()
            action()
        } label: {
            Image(systemName: symbol)
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(disabled ? p.faint : (active ? p.accent : p.secondary))
                .frame(width: 34, height: 34)
        }
        .buttonStyle(StagePorcelainButtonStyle(shape: Circle(), palette: p, selected: active, intensity: 0.4))
        .disabled(disabled)
        .accessibilityLabel(label)
    }

    // MARK: - Single-Row Porcelain Keycap Modifier & Arrow Bar

    private func stageModifierKeyBar(p: OrbisPalette) -> some View {
        HStack(spacing: 5) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    stageKeycap(p: p, title: "Esc", accessibility: "Escape") {
                        desktop.sendKeyPress("Escape")
                    }
                    stageKeycap(p: p, title: "Tab", accessibility: "Tab") {
                        desktop.sendKeyPress("Tab")
                    }
                    stageModifierCap(p: p, .ctrl)
                    stageModifierCap(p: p, .alt)
                    stageModifierCap(p: p, .meta)
                    stageModifierCap(p: p, .shift)
                    stageKeycap(p: p, title: "←", accessibility: L10n.tr("左方向键")) {
                        desktop.sendKeyPress("ArrowLeft")
                    }
                    stageKeycap(p: p, title: "↓", accessibility: L10n.tr("下方向键")) {
                        desktop.sendKeyPress("ArrowDown")
                    }
                    stageKeycap(p: p, title: "↑", accessibility: L10n.tr("上方向键")) {
                        desktop.sendKeyPress("ArrowUp")
                    }
                    stageKeycap(p: p, title: "→", accessibility: L10n.tr("右方向键")) {
                        desktop.sendKeyPress("ArrowRight")
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
            }

            Button {
                OrbisHaptics.selectionChanged()
                withAnimation(reduced ? nil : .spring(response: 0.26, dampingFraction: 0.90)) {
                    manualKeyboardOpen = false
                    keyboardFocused = false
                }
            } label: {
                Image(systemName: "keyboard.chevron.compact.down")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(p.secondary)
                    .frame(width: 38, height: 32)
            }
            .buttonStyle(
                StagePorcelainButtonStyle(
                    shape: RoundedRectangle(cornerRadius: 8, style: .continuous),
                    palette: p,
                    selected: false,
                    intensity: 0.4
                )
            )
            .accessibilityLabel(L10n.tr("收起键盘"))
            .accessibilityIdentifier("stage-keyboard-dismiss")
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

    private func stageKeycap(p: OrbisPalette, title: String, accessibility: String, action: @escaping () -> Void) -> some View {
        Button {
            OrbisHaptics.selectionChanged()
            action()
        } label: {
            Text(title)
                .font(.orbisCaption(.semibold))
                .foregroundStyle(p.text)
                .padding(.horizontal, 10)
                .frame(minWidth: 34, minHeight: 32)
        }
        .buttonStyle(
            StagePorcelainButtonStyle(
                shape: RoundedRectangle(cornerRadius: 8, style: .continuous),
                palette: p,
                selected: false,
                intensity: 0.4
            )
        )
        .accessibilityLabel(accessibility)
    }

    private func stageModifierCap(p: OrbisPalette, _ modifier: RemoteDesktopModifier) -> some View {
        let armed = desktop.stickyModifiers.isArmed(modifier)
        let locked = desktop.stickyModifiers.isLocked(modifier)
        let label = modifier.keycapLabel(platform: platform)
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)

        return ZStack(alignment: .bottom) {
            Text(label)
                .font(.orbisCaption(armed ? .semibold : .medium))
                .foregroundStyle(armed ? p.accent : p.text)
                .padding(.horizontal, 9)
                .frame(minWidth: 36, minHeight: 32)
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
            OrbisHaptics.selectionChanged()
            desktop.toggleModifier(modifier)
        }
        .onLongPressGesture(minimumDuration: 0.32) {
            OrbisHaptics.commit()
            desktop.toggleLockModifier(modifier)
        }
        .accessibilityLabel(label)
        .accessibilityAddTraits(armed ? [.isButton, .isSelected] : .isButton)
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
        guard size.width >= 100, size.height >= 100 else { return }
        if abs(canvasViewportSize.width - size.width) > 0.5 || abs(canvasViewportSize.height - size.height) > 0.5 {
            canvasViewportSize = size
        }
        guard !keyboardActive else { return }
        let scale = min(4.0, max(1.0, Double(displayScale)))
        desktop.updateStageViewport(width: Double(size.width), height: Double(size.height), scale: scale)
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
        let windowScene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first(where: { $0.activationState == .foregroundActive })
            ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let screenHeight = windowScene?.screen.bounds.height ?? UIScreen.main.bounds.height
        let overlap = max(0, screenHeight - endFrame.minY)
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

private struct StageSlidingSegmentedOption<ID: Hashable>: Identifiable {
    let id: ID
    let title: String
}

private struct StageSlidingSegmentedControl<ID: Hashable>: View {
    @Environment(\.orbisReduceMotion) private var reduced
    let palette: OrbisPalette
    let options: [StageSlidingSegmentedOption<ID>]
    let selection: ID
    var trackCorner: CGFloat = 14
    var slotCorner: CGFloat = 10.5
    var minHeight: CGFloat = 36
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
        .padding(3.5)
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
                                iconPngBase64: desktop.stageSwitchingTarget?.iconPngBase64
                                    ?? desktop.activeStageWindow?.iconPngBase64,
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
                        if desktop.isStageModeActive {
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
                    iconPngBase64: desktop.activeStageWindow?.iconPngBase64,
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

    func path(in _: CGRect) -> Path {
        let hubR: CGFloat = 35
        let hubRect = CGRect(
            x: center.x - hubR,
            y: center.y - hubR,
            width: hubR * 2,
            height: hubR * 2
        )
        let hubCG = CGPath(ellipseIn: hubRect, transform: nil)
        let fanBed = buildStageRoundedAnnularSectorPath(
            center: center,
            innerRadius: 24,
            outerRadius: stageRadialInnerMaxPt + 7,
            startDeg: isLandscape ? 100 : -170,
            sweepDeg: 160,
            cornerRadius: 14
        ).cgPath
        let crownBed = buildStageRoundedAnnularSectorPath(
            center: center,
            innerRadius: stageRadialInnerMaxPt - 8,
            outerRadius: stageRadialOuterMaxPt + 7,
            startDeg: isLandscape ? 141 : -129,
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
    let isLandscape: Bool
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
        let innerSectors = stageRadialInnerSectors(isLandscape: isLandscape)
        let outerSector = stageRadialOuterPasteSector(isLandscape: isLandscape)
        let frostAlpha = palette.dark
            ? VitalityGeometry.frostedDarkOpacity
            : VitalityGeometry.frostedLightOpacity
        let outerSelected = hit.action == .pasteFromPhone
        let chassisShape = StageRadialDialChassisShape(center: center, isLandscape: isLandscape)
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

                // 4. Center recessed porcelain hub well (⌨ at rest, danger-ink ✕ on cancel)
                let showCancel = everEngaged && hit.action == nil
                Image(systemName: showCancel ? "xmark" : "keyboard")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(showCancel ? palette.error : palette.secondary)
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
                let rawX: CGFloat = isLandscape
                    ? (center.x - stageRadialOuterMaxPt - 74)
                    : center.x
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
#endif
