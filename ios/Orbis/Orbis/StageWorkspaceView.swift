#if canImport(UIKit)
import SwiftUI
import UIKit

private enum StageLauncherPresentation: Equatable {
    case closed
    case quickPeek
    case full
}

private enum StageGlassTokens {
    static let canvasBackground = Color(hex: 0x050506)
    static let barFill = Color(red: 18.0 / 255.0, green: 20.0 / 255.0, blue: 26.0 / 255.0).opacity(0.88)
    static let barBorder = Color.white.opacity(0.16)
    static let keyFill = Color.white.opacity(0.11)
    static let keyActiveFill = Color.white.opacity(0.28)
    static let sheetBackground = Color(hex: 0x101218)
    static let danger = Color(hex: 0xEF4444)
}

/// Pinnace-clean Stage Core workspace (ADR-0139):
/// - Near-black canvas, zero fake window chrome, zero explanatory copy.
/// - Portrait: full-bleed 1:1 canvas + bottom floating glass bar with two-stage pull-up launcher.
/// - Landscape: full-bleed canvas + compact right vertical rail (hideable).
/// - Zero-reflow local keyboard avoidance: `viewportPoints` always reports full canvas without
///   subtracting soft keyboard height, while `imePanY` shifts the video & touch matrix locally.
struct StageWorkspaceView: View {
    @ObservedObject var store: OrbisStore
    @ObservedObject var desktop: RemoteDesktopController
    let isForegroundVisible: Bool
    let fileInputMenuItems: () -> [OrbisMenuItem]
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

    @Environment(\.displayScale) private var displayScale
    @State private var zoomScale: CGFloat = 1.0
    @State private var resetZoomToken: Int = 0
    @State private var launcherState: StageLauncherPresentation = .closed
    @State private var openFullLauncherInDockEdit = false
    @State private var dockCustomState: StageDockCustomState = StageDockCustomState()
    @State private var pullDragOffset: CGFloat = 0
    @State private var pullDetentStage: Int = 0
    @State private var isPullingBottomBar = false
    @State private var keyboardFocused = false
    @State private var keyboardVisibleHeight: CGFloat = 0
    @State private var composingPreview = ""
    @State private var landscapeRailHidden = false
    @State private var moreSheetOpen = false
    @State private var menuSheetOpen = false
    @State private var canvasViewportSize: CGSize = .zero
    @State private var canvasBottomChromeInset: CGFloat = 0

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
            focusNormY: focusNormY
        )
    }

    private var activeToastMessage: String? {
        if let notice = desktop.stageNotice, !notice.isEmpty { return notice }
        if let clip = desktop.clipboardFeedback, !clip.isEmpty { return clip }
        if let err = desktop.statusError, !err.isEmpty { return err }
        return nil
    }

    var body: some View {
        ZStack {
            StageGlassTokens.canvasBackground.ignoresSafeArea(.all)

            // Full-bleed Stage canvas placed inside `.ignoresSafeArea(.keyboard)` so
            // opening/closing the soft keyboard NEVER changes `viewportPoints`.
            GeometryReader { geo in
                let isLandscape = geo.size.width > geo.size.height
                let bottomChromeInset = geo.safeAreaInsets.bottom + (isLandscape ? 0 : 62)

                ZStack {
                    StageGlassTokens.canvasBackground

                    StageDirectImeProxy(
                        isFocused: Binding(
                            get: { isForegroundVisible && keyboardFocused && desktop.controlEnabled && launcherState == .closed },
                            set: { next in
                                keyboardFocused = next
                                if !next {
                                    composingPreview = ""
                                }
                            }
                        ),
                        resetToken: desktop.stageTextResetToken,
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
                                imePanY: activeImePanY,
                                isStageMode: true,
                                onStageDirectTapNormY: { normY in
                                    desktop.recordStageTapNormY(normY)
                                }
                            )

                            if let target = desktop.stageSwitchingTarget, desktop.stageSwitchingOverlayVisible {
                                switchingOverlay(target: target)
                            } else if !desktop.hasReceivedFrame {
                                connectingOverlay
                            }

                            if !desktop.controlEnabled {
                                VStack {
                                    HStack {
                                        Text(L10n.tr("仅查看"))
                                            .font(.system(size: 11, weight: .semibold))
                                            .foregroundStyle(Color.white.opacity(0.86))
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 5)
                                            .background(StageGlassTokens.barFill, in: Capsule())
                                            .overlay(Capsule().strokeBorder(StageGlassTokens.barBorder, lineWidth: 0.6))
                                        Spacer()
                                    }
                                    .padding(.horizontal, 14)
                                    .padding(.top, 10)
                                    Spacer()
                                }
                                .allowsHitTesting(false)
                            }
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
                        .ignoresSafeArea(.container, edges: isLandscape ? .all : .horizontal)

                        if !isLandscape {
                            portraitBottomBar
                                .padding(.horizontal, 14)
                                .padding(.top, 4)
                                .padding(.bottom, max(6, geo.safeAreaInsets.bottom > 0 ? 4 : 8))
                                .opacity(keyboardActive ? 0 : 1)
                                .allowsHitTesting(!keyboardActive)
                                .accessibilityHidden(keyboardActive)
                        }
                    }

                    if isLandscape && !keyboardActive && launcherState == .closed {
                        landscapeRightRailOverlay
                    }

                    // Plain center-screen live voice draft (zero decoration, zero extra buttons; gesture cancel preserved)
                    if voiceActive {
                        let draftText: String = {
                            if voiceHoldCancelArmed { return L10n.tr("松手取消") }
                            if !voiceLiveText.isEmpty { return voiceLiveText }
                            if voiceFinalizing { return L10n.tr("正在整理语音") }
                            return L10n.tr("正在聆听…")
                        }()
                        Text(draftText)
                            .font(.system(size: 18, weight: .medium))
                            .foregroundStyle(voiceHoldCancelArmed ? Color(red: 1.0, green: 0.42, blue: 0.42) : Color.white)
                            .multilineTextAlignment(.center)
                            .lineLimit(6)
                            .shadow(color: Color.black.opacity(0.72), radius: 6, x: 0, y: 1.5)
                            .padding(.horizontal, 28)
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
                            .allowsHitTesting(false)
                            .accessibilityIdentifier("stage-voice-draft")
                    }

                    if let toast = activeToastMessage ?? (desktop.fileInputBusy ? (L10n.tr("正在输入 {0}…", desktop.fileInputLabel ?? L10n.tr("文件")) + " (\(min(100, max(0, Int(((desktop.fileInputProgress ?? 0) * 100.0).rounded()))))%)") : nil), launcherState == .closed {
                        VStack {
                            Spacer()
                            Text(toast)
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundStyle(Color.white)
                                .lineLimit(2)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 8)
                                .background(StageGlassTokens.barFill, in: Capsule())
                                .overlay(Capsule().strokeBorder(StageGlassTokens.barBorder, lineWidth: 0.75))
                                .padding(.bottom, isLandscape ? 18 : 74)
                        }
                        .allowsHitTesting(false)
                        .transition(.opacity)
                    }

                    if launcherState == .quickPeek || isPullingBottomBar {
                        let livePullUp = max(0, -pullDragOffset)
                        let peekEstimate: CGFloat = 330
                        let interactiveProgress: CGFloat = launcherState == .quickPeek
                            ? 1.0
                            : min(1.32, livePullUp / 168.0)
                        let previewTranslateY: CGFloat = launcherState == .quickPeek
                            ? 0
                            : max(0, peekEstimate * (1.0 - min(1.0, livePullUp / 136.0)))
                        let detentBanner: String? = isPullingBottomBar ? {
                            switch pullDetentStage {
                            case 0: return L10n.tr("继续上拉 · 窗口与程序坞")
                            case 1: return L10n.tr("松手停在半屏 · 继续上拉展开全部应用")
                            default: return L10n.tr("松手展开 · 全部应用与搜索")
                            }
                        }() : nil

                        ZStack(alignment: .bottom) {
                            Color.black.opacity(0.36 * Double(min(1.0, interactiveProgress)))
                                .ignoresSafeArea()
                                .onTapGesture {
                                    withAnimation(.spring(response: 0.28, dampingFraction: 0.88)) {
                                        launcherState = .closed
                                    }
                                }
                            StageQuickPeekView(
                                desktop: desktop,
                                dockCustomState: dockCustomState,
                                detentHint: detentBanner,
                                isStrongDetent: pullDetentStage >= 2,
                                onSelectWindow: { win in
                                    OrbisHaptics.selectionChanged()
                                    withAnimation(.spring(response: 0.26, dampingFraction: 0.9)) { launcherState = .closed }
                                    desktop.focusStageWindow(win)
                                },
                                onSnapSecondaryWindow: { win in
                                    OrbisHaptics.commit()
                                    withAnimation(.spring(response: 0.26, dampingFraction: 0.9)) { launcherState = .closed }
                                    _ = desktop.snapSecondaryStageWindow(win)
                                },
                                onCloseWindow: { win in
                                    OrbisHaptics.selectionChanged()
                                    desktop.closeStageWindow(win)
                                },
                                onSelectApp: { app in
                                    OrbisHaptics.selectionChanged()
                                    withAnimation(.spring(response: 0.26, dampingFraction: 0.9)) { launcherState = .closed }
                                    desktop.openStageApp(app)
                                },
                                onToggleDockApp: { app in
                                    let result = StageDockStore.toggle(app: app, hostId: hostIdentityKey)
                                    dockCustomState = result.state
                                },
                                onStartEditDock: {
                                    openFullLauncherInDockEdit = true
                                    withAnimation(.spring(response: 0.30, dampingFraction: 0.86)) {
                                        launcherState = .full
                                    }
                                },
                                onExpandFull: {
                                    OrbisHaptics.commit()
                                    openFullLauncherInDockEdit = false
                                    withAnimation(.spring(response: 0.30, dampingFraction: 0.86)) {
                                        launcherState = .full
                                    }
                                },
                                onDismiss: {
                                    withAnimation(.spring(response: 0.26, dampingFraction: 0.9)) {
                                        launcherState = .closed
                                    }
                                }
                            )
                            .offset(y: previewTranslateY)
                            .scaleEffect(
                                pullDetentStage >= 2 && isPullingBottomBar ? 1.015 : 1.0,
                                anchor: .bottom
                            )
                            .transition(.move(edge: .bottom).combined(with: .opacity))
                        }
                        .allowsHitTesting(!isPullingBottomBar)
                        .zIndex(5)
                    }
                }
                .onAppear {
                    canvasBottomChromeInset = bottomChromeInset
                }
                .onChange(of: bottomChromeInset) { _, next in
                    canvasBottomChromeInset = next
                }
            }
            .ignoresSafeArea(.keyboard, edges: .bottom)
            .ignoresSafeArea(.container, edges: .horizontal)

            // Floating single-row modifier & arrow bar OUTSIDE `.ignoresSafeArea(.keyboard)`
            // so it rides flush above the iOS soft keyboard.
            if keyboardActive && desktop.controlEnabled && launcherState == .closed {
                VStack(spacing: 0) {
                    Spacer(minLength: 0)
                    if !composingPreview.isEmpty {
                        HStack {
                            Text(composingPreview)
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(Color.white)
                                .lineLimit(1)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 5)
                                .background(StageGlassTokens.barFill, in: Capsule())
                                .overlay(Capsule().strokeBorder(StageGlassTokens.barBorder, lineWidth: 0.6))
                            Spacer()
                        }
                        .padding(.horizontal, 10)
                        .padding(.bottom, 6)
                    }
                    stageModifierKeyBar
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .transition(.move(edge: .bottom).combined(with: .opacity))
                .zIndex(8)
            }

            // Full launcher overlay on top of Stage (never dismisses RemoteDesktopView)
            if launcherState == .full {
                StageLauncherView(
                    desktop: desktop,
                    dockCustomState: dockCustomState,
                    initialEditingDock: openFullLauncherInDockEdit,
                    onSelectWindow: { win in
                        OrbisHaptics.selectionChanged()
                        openFullLauncherInDockEdit = false
                        withAnimation(.easeOut(duration: 0.2)) { launcherState = .closed }
                        desktop.focusStageWindow(win)
                    },
                    onSnapSecondaryWindow: { win in
                        OrbisHaptics.commit()
                        openFullLauncherInDockEdit = false
                        withAnimation(.easeOut(duration: 0.2)) { launcherState = .closed }
                        _ = desktop.snapSecondaryStageWindow(win)
                    },
                    onCloseWindow: { win in
                        OrbisHaptics.selectionChanged()
                        desktop.closeStageWindow(win)
                    },
                    onNewWindow: { group in
                        OrbisHaptics.selectionChanged()
                        openFullLauncherInDockEdit = false
                        withAnimation(.easeOut(duration: 0.2)) { launcherState = .closed }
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
                        withAnimation(.spring(response: 0.26, dampingFraction: 0.9)) { launcherState = .closed }
                        desktop.openStageApp(app)
                    },
                    onToggleDockApp: { app in
                        let result = StageDockStore.toggle(app: app, hostId: hostIdentityKey)
                        dockCustomState = result.state
                    },
                    onResetDock: {
                        dockCustomState = StageDockStore.reset(hostId: hostIdentityKey)
                    },
                    onCollapseToQuickPeek: {
                        OrbisHaptics.selectionChanged()
                        openFullLauncherInDockEdit = false
                        withAnimation(.spring(response: 0.30, dampingFraction: 0.86)) { launcherState = .quickPeek }
                    },
                    onDismiss: {
                        openFullLauncherInDockEdit = false
                        withAnimation(.spring(response: 0.26, dampingFraction: 0.9)) { launcherState = .closed }
                    }
                )
                .transition(.move(edge: .bottom).combined(with: .opacity))
                .zIndex(12)
            }
        }
        .statusBarHidden(false)
        .preferredColorScheme(.dark)
        .sheet(isPresented: $moreSheetOpen) {
            StageMoreSheet(
                desktop: desktop,
                onSwitchToChat: {
                    moreSheetOpen = false
                    keyboardFocused = false
                    onSwitchToChat()
                },
                onDismiss: { moreSheetOpen = false },
                onDisconnect: {
                    moreSheetOpen = false
                    onDisconnect()
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $menuSheetOpen) {
            StageAppMenuSheet(
                desktop: desktop,
                onDismiss: { menuSheetOpen = false }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { note in
            updateKeyboardHeight(from: note, hiding: false)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { note in
            updateKeyboardHeight(from: note, hiding: true)
        }
        .onChange(of: isForegroundVisible) { _, visible in
            if !visible {
                keyboardFocused = false
                keyboardVisibleHeight = 0
                composingPreview = ""
                moreSheetOpen = false
                menuSheetOpen = false
                onVoicePressCancel()
            }
        }
        .onAppear {
            dockCustomState = StageDockStore.load(hostId: hostIdentityKey)
        }
        .onChange(of: hostIdentityKey) { _, nextHostId in
            dockCustomState = StageDockStore.load(hostId: nextHostId)
        }
        .onChange(of: launcherState) { _, next in
            if next != .closed {
                keyboardFocused = false
                desktop.requestStageLauncherList(includeThumbnails: true)
            } else {
                openFullLauncherInDockEdit = false
            }
        }
        .onChange(of: desktop.stageRequestedLauncherOpenToken) { _, _ in
            guard isForegroundVisible else { return }
            withAnimation(.spring(response: 0.28, dampingFraction: 0.88)) {
                launcherState = .full
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("stage-workspace-view")
    }

    // MARK: - Portrait Bottom Floating Glass Bar

    private var portraitBottomBar: some View {
        VStack(spacing: 5) {
            Capsule()
                .fill(Color.white.opacity(isPullingBottomBar ? 0.86 : 0.28))
                .frame(width: isPullingBottomBar ? 44 : 34, height: 4)
                .onTapGesture {
                    OrbisHaptics.selectionChanged()
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                        launcherState = .quickPeek
                    }
                }

            HStack(spacing: 8) {
                Button {
                    OrbisHaptics.selectionChanged()
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.88)) {
                        launcherState = .full
                    }
                } label: {
                    HStack(spacing: 8) {
                        StageAppIconBadge(
                            appId: desktop.currentStageAppId,
                            bundleId: desktop.currentStageBundleId,
                            appName: desktop.currentStageAppName,
                            iconPngBase64: desktop.stageSwitchingTarget?.iconPngBase64 ?? desktop.activeStageWindow?.iconPngBase64,
                            size: 22,
                            cornerRadius: 6
                        )
                        Text(desktop.currentStageDisplayTitle)
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(Color.white)
                            .lineLimit(1)
                        Image(systemName: "chevron.up")
                            .font(.system(size: 10.5, weight: .bold))
                            .foregroundStyle(Color.white.opacity(0.66))
                    }
                    .padding(.horizontal, 12)
                    .frame(height: 40)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.white.opacity(0.08), in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.tr("应用与窗口"))
                .accessibilityIdentifier("stage-app-pill")

                if desktop.hasStageSecondaryWindow {
                    stageCircleBarButton(
                        symbol: "rectangle.compress.vertical",
                        label: L10n.tr("退出分屏"),
                        active: true,
                        disabled: !desktop.controlEnabled
                    ) {
                        OrbisHaptics.commit()
                        _ = desktop.unsnapSecondaryStageWindow()
                    }
                }

                stageCircleBarButton(
                    symbol: "menubar.rectangle",
                    label: L10n.tr("应用菜单"),
                    active: menuSheetOpen,
                    disabled: !desktop.controlEnabled
                ) {
                    OrbisHaptics.selectionChanged()
                    keyboardFocused = false
                    desktop.requestStageMenuList()
                    menuSheetOpen = true
                }

                stageCircleBarButton(
                    symbol: "keyboard",
                    label: L10n.tr("键盘"),
                    active: keyboardActive,
                    disabled: !desktop.controlEnabled
                ) {
                    OrbisHaptics.selectionChanged()
                    keyboardFocused.toggle()
                }

                OrbisMenuButton(
                    accessibilityLabel: L10n.tr("输入图片或文件"),
                    items: fileInputMenuItems
                ) {
                    Image(systemName: "paperclip")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(Color.white.opacity((!desktop.controlEnabled || desktop.fileInputBusy) ? 0.34 : 0.92))
                        .frame(width: 36, height: 36)
                        .background(StageGlassTokens.keyFill, in: Circle())
                }
                .disabled(!desktop.controlEnabled || desktop.fileInputBusy)
                .accessibilityLabel(L10n.tr("输入图片或文件"))
                .accessibilityIdentifier("stage-bottom-file-input")

                stageVoiceHoldButton(anchor: .bottomDock, size: 36)
                    .accessibilityIdentifier("stage-bottom-voice")

                stageCircleBarButton(
                    symbol: "ellipsis",
                    label: L10n.tr("更多操作"),
                    active: moreSheetOpen
                ) {
                    OrbisHaptics.selectionChanged()
                    moreSheetOpen = true
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(StageGlassTokens.barFill, in: Capsule())
            .overlay(Capsule().strokeBorder(StageGlassTokens.barBorder, lineWidth: 0.75))
        }
        .opacity(isPullingBottomBar ? max(0.0, 1.0 - Double(-pullDragOffset) / 96.0) : 1.0)
        .offset(y: min(0, pullDragOffset * 0.22))
        .gesture(
            DragGesture(minimumDistance: 6)
                .onChanged { value in
                    let up = max(0, -value.translation.height)
                    if !isPullingBottomBar && up > 2 {
                        isPullingBottomBar = true
                        pullDetentStage = 0
                        keyboardFocused = false
                        _ = desktop.requestStageLauncherList(includeThumbnails: true)
                    }
                    pullDragOffset = min(0, value.translation.height)
                    let halfThreshold: CGFloat = 54
                    let fullThreshold: CGFloat = 172
                    let hyst: CGFloat = 12
                    let nextStage: Int
                    switch pullDetentStage {
                    case 0:
                        nextStage = up >= fullThreshold ? 2 : (up >= halfThreshold ? 1 : 0)
                    case 1:
                        nextStage = up >= fullThreshold ? 2 : (up < halfThreshold - hyst ? 0 : 1)
                    default:
                        nextStage = up < halfThreshold - hyst ? 0 : (up < fullThreshold - hyst * 1.4 ? 1 : 2)
                    }
                    if nextStage != pullDetentStage {
                        pullDetentStage = nextStage
                        if nextStage == 2 {
                            OrbisHaptics.commit()
                        } else {
                            OrbisHaptics.selectionChanged()
                        }
                    }
                }
                .onEnded { value in
                    let dy = max(0, -value.translation.height)
                    let predicted = max(0, -value.predictedEndTranslation.height)
                    let stageAtRelease = pullDetentStage
                    withAnimation(.spring(response: 0.30, dampingFraction: 0.86)) {
                        isPullingBottomBar = false
                        pullDragOffset = 0
                        pullDetentStage = 0
                        if stageAtRelease == 2 || (predicted >= 240 && dy >= 76) {
                            launcherState = .full
                        } else if stageAtRelease == 1 || (predicted >= 96 && dy >= 24) {
                            launcherState = .quickPeek
                        } else {
                            launcherState = .closed
                        }
                    }
                }
        )
    }

    private func stageCircleBarButton(
        symbol: String,
        label: String,
        active: Bool,
        disabled: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundStyle(Color.white.opacity(disabled ? 0.34 : 0.92))
                .frame(width: 36, height: 36)
                .background(active ? StageGlassTokens.keyActiveFill : StageGlassTokens.keyFill, in: Circle())
        }
        .buttonStyle(.plain)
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

    // MARK: - Landscape Compact Right Vertical Rail

    private var landscapeRightRailOverlay: some View {
        HStack {
            Spacer()
            if landscapeRailHidden {
                Button {
                    OrbisHaptics.selectionChanged()
                    withAnimation(.easeOut(duration: 0.2)) {
                        landscapeRailHidden = false
                    }
                } label: {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(Color.white.opacity(0.84))
                        .frame(width: 24, height: 52)
                        .background(StageGlassTokens.barFill, in: Capsule())
                        .overlay(Capsule().strokeBorder(StageGlassTokens.barBorder, lineWidth: 0.7))
                }
                .buttonStyle(.plain)
                .padding(.trailing, 4)
                .accessibilityLabel(L10n.tr("显示工具栏"))
            } else {
                VStack(spacing: 6) {
                    railButton(symbol: "square.grid.2x2", label: L10n.tr("应用与窗口")) {
                        withAnimation(.spring(response: 0.28, dampingFraction: 0.88)) {
                            launcherState = .full
                        }
                    }
                    railButton(symbol: "menubar.rectangle", label: L10n.tr("应用菜单"), active: menuSheetOpen, disabled: !desktop.controlEnabled) {
                        keyboardFocused = false
                        desktop.requestStageMenuList()
                        menuSheetOpen = true
                    }
                    railButton(symbol: "keyboard", label: L10n.tr("键盘"), disabled: !desktop.controlEnabled) {
                        keyboardFocused.toggle()
                    }
                    OrbisMenuButton(
                        accessibilityLabel: L10n.tr("输入图片或文件"),
                        items: fileInputMenuItems
                    ) {
                        Image(systemName: "paperclip")
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundStyle(Color.white.opacity((!desktop.controlEnabled || desktop.fileInputBusy) ? 0.34 : 0.90))
                            .frame(width: 36, height: 36)
                            .background(Color.clear, in: Circle())
                    }
                    .disabled(!desktop.controlEnabled || desktop.fileInputBusy)
                    .accessibilityLabel(L10n.tr("输入图片或文件"))
                    .accessibilityIdentifier("stage-rail-file-input")
                    stageVoiceHoldButton(anchor: .rightEdge, size: 36)
                        .accessibilityIdentifier("stage-rail-voice")
                    railButton(
                        symbol: desktop.pointerMode == .direct ? "hand.tap" : "rectangle.and.hand.point.up.left",
                        label: desktop.pointerMode == .direct ? L10n.tr("直点触控") : L10n.tr("玻璃触控板"),
                        active: desktop.pointerMode == .trackpad
                    ) {
                        desktop.setPointerMode(desktop.pointerMode == .direct ? .trackpad : .direct)
                    }
                    railButton(symbol: "doc.on.doc", label: L10n.tr("复制")) {
                        _ = desktop.readHostClipboard()
                    }
                    railButton(symbol: "doc.on.clipboard", label: L10n.tr("粘贴"), disabled: !desktop.controlEnabled) {
                        _ = desktop.writeHostClipboardFromSystem()
                    }
                    railButton(symbol: "chevron.right.to.line", label: L10n.tr("收起工具栏")) {
                        withAnimation(.easeOut(duration: 0.2)) {
                            landscapeRailHidden = true
                        }
                    }
                    railButton(symbol: "ellipsis", label: L10n.tr("更多操作")) {
                        moreSheetOpen = true
                    }
                }
                .padding(.vertical, 8)
                .padding(.horizontal, 6)
                .background(StageGlassTokens.barFill, in: Capsule())
                .overlay(Capsule().strokeBorder(StageGlassTokens.barBorder, lineWidth: 0.75))
                .padding(.trailing, 8)
            }
        }
    }

    private func railButton(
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
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(Color.white.opacity(disabled ? 0.34 : 0.92))
                .frame(width: 34, height: 34)
                .background(active ? StageGlassTokens.keyActiveFill : Color.clear, in: Circle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityLabel(label)
    }

    // MARK: - Single-Row Floating Modifier & Arrow Bar

    private var stageModifierKeyBar: some View {
        HStack(spacing: 4) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 5) {
                    stageKeycap(title: "Esc", accessibility: "Escape") {
                        desktop.sendKeyPress("Escape")
                    }
                    stageKeycap(title: "Tab", accessibility: "Tab") {
                        desktop.sendKeyPress("Tab")
                    }
                    stageModifierCap(.ctrl)
                    stageModifierCap(.alt)
                    stageModifierCap(.meta)
                    stageModifierCap(.shift)
                    stageKeycap(title: "←", accessibility: L10n.tr("左方向键")) {
                        desktop.sendKeyPress("ArrowLeft")
                    }
                    stageKeycap(title: "↓", accessibility: L10n.tr("下方向键")) {
                        desktop.sendKeyPress("ArrowDown")
                    }
                    stageKeycap(title: "↑", accessibility: L10n.tr("上方向键")) {
                        desktop.sendKeyPress("ArrowUp")
                    }
                    stageKeycap(title: "→", accessibility: L10n.tr("右方向键")) {
                        desktop.sendKeyPress("ArrowRight")
                    }
                }
                .padding(.horizontal, 6)
            }

            Button {
                OrbisHaptics.selectionChanged()
                keyboardFocused = false
            } label: {
                Image(systemName: "keyboard.chevron.compact.down")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Color.white.opacity(0.88))
                    .frame(width: 36, height: 32)
                    .background(StageGlassTokens.keyFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.tr("收起键盘"))
            .accessibilityIdentifier("stage-keyboard-dismiss")
            .padding(.trailing, 6)
        }
        .frame(height: 42)
        .background(StageGlassTokens.barFill)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(StageGlassTokens.barBorder)
                .frame(height: 0.5)
        }
    }

    private func stageKeycap(title: String, accessibility: String, action: @escaping () -> Void) -> some View {
        Button {
            OrbisHaptics.selectionChanged()
            action()
        } label: {
            Text(title)
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(Color.white.opacity(0.92))
                .padding(.horizontal, 10)
                .frame(minWidth: 34, minHeight: 32)
                .background(StageGlassTokens.keyFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(Color.white.opacity(0.14), lineWidth: 0.6)
                )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibility)
    }

    private func stageModifierCap(_ modifier: RemoteDesktopModifier) -> some View {
        let armed = desktop.stickyModifiers.isArmed(modifier)
        let locked = desktop.stickyModifiers.isLocked(modifier)
        let label = modifier.keycapLabel(platform: platform)
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)

        return ZStack(alignment: .bottom) {
            Text(label)
                .font(.system(size: 12, weight: armed ? .bold : .semibold))
                .foregroundStyle(armed ? Color.black : Color.white.opacity(0.92))
                .padding(.horizontal, 9)
                .frame(minWidth: 36, minHeight: 32)
                .background(armed ? Color.white : StageGlassTokens.keyFill, in: shape)
                .overlay(shape.strokeBorder(armed ? Color.white : Color.white.opacity(0.14), lineWidth: 0.6))
            if locked {
                Capsule()
                    .fill(Color.black.opacity(0.75))
                    .frame(width: 12, height: 2.5)
                    .padding(.bottom, 2)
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

    // MARK: - Overlays

    private func switchingOverlay(target: StageSwitchingTarget) -> some View {
        ZStack {
            StageGlassTokens.canvasBackground.opacity(0.78)
            VStack(spacing: 16) {
                StageAppIconBadge(
                    appId: target.appId,
                    bundleId: target.bundleId,
                    appName: target.appName,
                    iconPngBase64: target.iconPngBase64,
                    size: 72,
                    cornerRadius: 18
                )
                ProgressView()
                    .tint(Color.white.opacity(0.9))
                Text(L10n.tr("正在打开 {0}…", target.appName))
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(Color.white.opacity(0.86))
                    .lineLimit(1)
            }
            .padding(24)
        }
        .transition(.opacity)
    }

    private var connectingOverlay: some View {
        ZStack {
            StageGlassTokens.canvasBackground.opacity(0.82)
            VStack(spacing: 14) {
                if desktop.isStarting {
                    ProgressView()
                        .tint(Color.white.opacity(0.9))
                    Text(L10n.tr("正在切换…"))
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.76))
                } else if desktop.activeSessionId == nil {
                    Button {
                        OrbisHaptics.selectionChanged()
                        _ = desktop.startSession()
                    } label: {
                        Text(L10n.tr("重新连接"))
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(Color.black)
                            .padding(.horizontal, 18)
                            .padding(.vertical, 10)
                            .background(Color.white, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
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
            withAnimation(.easeOut(duration: 0.2)) {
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
        withAnimation(.easeOut(duration: 0.22)) {
            keyboardVisibleHeight = overlap
        }
    }
}

// MARK: - Lean Stage More Sheet

private struct StageMoreSheet: View {
    @ObservedObject var desktop: RemoteDesktopController
    let onSwitchToChat: () -> Void
    let onDismiss: () -> Void
    let onDisconnect: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            // 1. Display mode
            VStack(alignment: .leading, spacing: 8) {
                Text(L10n.tr("显示模式"))
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Color.white.opacity(0.6))
                HStack(spacing: 8) {
                    segmentButton(
                        title: L10n.tr("一窗一屏"),
                        selected: desktop.isStageModeActive
                    ) {
                        desktop.setStageMode(.stage)
                        onDismiss()
                    }
                    segmentButton(
                        title: L10n.tr("完整桌面"),
                        selected: !desktop.isStageModeActive
                    ) {
                        desktop.setStageMode(.desktop)
                        onDismiss()
                    }
                }
            }

            // 2. Pointer mode
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    segmentButton(
                        title: L10n.tr("直点触控"),
                        selected: desktop.pointerMode == .direct
                    ) {
                        desktop.setPointerMode(.direct)
                    }
                    segmentButton(
                        title: L10n.tr("玻璃触控板"),
                        selected: desktop.pointerMode == .trackpad
                    ) {
                        desktop.setPointerMode(.trackpad)
                    }
                }
            }

            // 3. Audio toggle
            HStack {
                Image(systemName: desktop.audioEnabled ? "speaker.wave.2.fill" : "speaker.slash.fill")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(Color.white.opacity(0.86))
                Text(desktop.audioEnabled ? L10n.tr("开启电脑声音") : L10n.tr("静音电脑声音"))
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(Color.white)
                Spacer()
                Toggle("", isOn: Binding(
                    get: { desktop.audioEnabled },
                    set: { desktop.setAudioEnabled($0) }
                ))
                .labelsHidden()
                .tint(Color.white.opacity(0.45))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))

            // 3b. Mac physical screen privacy black curtain toggle
            if desktop.isStageModeActive {
                HStack {
                    Image(systemName: desktop.stagePrivacyCover ? "eye.slash.fill" : "eye.slash")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.86))
                    Text(L10n.tr("物理屏隐私黑屏"))
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(Color.white)
                    Spacer()
                    Toggle("", isOn: Binding(
                        get: { desktop.stagePrivacyCover },
                        set: { desktop.setStagePrivacyCover($0) }
                    ))
                    .labelsHidden()
                    .tint(Color.white.opacity(0.45))
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .accessibilityIdentifier("stage-privacy-cover-toggle")
            }

            // 3c. Windows Vertical Snap Split exit button when active
            if desktop.hasStageSecondaryWindow {
                actionButton(symbol: "rectangle.compress.vertical", title: L10n.tr("退出分屏"), disabled: !desktop.controlEnabled) {
                    _ = desktop.unsnapSecondaryStageWindow()
                    onDismiss()
                }
            }

            // 4. Quality preset
            HStack(spacing: 8) {
                ForEach(RemoteDesktopQualityPreset.allCases, id: \.self) { preset in
                    segmentButton(
                        title: preset.localizedTitle,
                        selected: desktop.quality == preset
                    ) {
                        desktop.setQuality(preset)
                    }
                }
            }

            // 5. Clipboard
            HStack(spacing: 8) {
                actionButton(symbol: "doc.on.doc", title: L10n.tr("读取电脑剪贴板")) {
                    _ = desktop.readHostClipboard()
                    onDismiss()
                }
                actionButton(symbol: "doc.on.clipboard", title: L10n.tr("发送手机剪贴板"), disabled: !desktop.controlEnabled) {
                    _ = desktop.writeHostClipboardFromSystem()
                    onDismiss()
                }
            }

            // 5b. Switch to Chat
            actionButton(symbol: "bubble.left", title: L10n.tr("切到对话")) {
                onSwitchToChat()
            }

            // 6. Disconnect
            Button {
                OrbisHaptics.commit()
                onDisconnect()
            } label: {
                Text(L10n.tr("关闭会话"))
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(StageGlassTokens.danger)
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .background(StageGlassTokens.danger.opacity(0.14), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            .buttonStyle(.plain)
        }
        .padding(18)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(StageGlassTokens.sheetBackground.ignoresSafeArea())
        .preferredColorScheme(.dark)
    }

    private func segmentButton(title: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button {
            OrbisHaptics.selectionChanged()
            action()
        } label: {
            Text(title)
                .font(.system(size: 13.5, weight: selected ? .semibold : .medium))
                .foregroundStyle(selected ? Color.black : Color.white.opacity(0.86))
                .frame(maxWidth: .infinity, minHeight: 40)
                .background(
                    selected ? Color.white : Color.white.opacity(0.09),
                    in: RoundedRectangle(cornerRadius: 11, style: .continuous)
                )
        }
        .buttonStyle(.plain)
    }

    private func actionButton(symbol: String, title: String, disabled: Bool = false, action: @escaping () -> Void) -> some View {
        Button {
            OrbisHaptics.selectionChanged()
            action()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: symbol)
                    .font(.system(size: 13.5, weight: .semibold))
                Text(title)
                    .font(.system(size: 13.5, weight: .medium))
            }
            .foregroundStyle(Color.white.opacity(disabled ? 0.35 : 0.9))
            .frame(maxWidth: .infinity, minHeight: 40)
            .background(Color.white.opacity(0.09), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(disabled)
    }
}

// MARK: - Frosted Native macOS App Menu Sheet (ADR-0139 High-Feel AXMenuBar)

private struct StageAppMenuSheet: View {
    @ObservedObject var desktop: RemoteDesktopController
    let onDismiss: () -> Void

    @State private var searchQuery: String = ""
    @State private var selectedRootPath: [Int]? = nil
    @State private var drillPathStack: [(title: String, path: [Int])] = []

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

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            // Header: App icon + App name + Menu label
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
                    .font(.system(size: 15.5, weight: .semibold))
                    .foregroundStyle(Color.white)
                    .lineLimit(1)
                Text("· " + L10n.tr("应用菜单"))
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(Color.white.opacity(0.55))
                Spacer()
                if desktop.stageMenuLoading {
                    ProgressView()
                        .scaleEffect(0.8)
                        .tint(Color.white.opacity(0.75))
                }
            }

            // Search bar (supports Chinese, English, and Pinyin initials/full)
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(Color.white.opacity(0.5))
                TextField(L10n.tr("搜索菜单命令"), text: $searchQuery)
                    .font(.system(size: 14))
                    .foregroundStyle(Color.white)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .accessibilityIdentifier("stage-menu-search")
                if !searchQuery.isEmpty {
                    Button {
                        searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 14))
                            .foregroundStyle(Color.white.opacity(0.45))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .frame(height: 38)
            .background(Color.white.opacity(0.09), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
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
                        HStack(spacing: 6) {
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
                                        .font(.system(size: 13, weight: isSelected ? .semibold : .medium))
                                        .foregroundStyle(isSelected ? Color.black : Color.white.opacity(0.88))
                                        .padding(.horizontal, 12)
                                        .frame(height: 32)
                                        .background(
                                            isSelected ? Color.white : Color.white.opacity(0.09),
                                            in: Capsule()
                                        )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }

                // Breadcrumb back bar when drilled into a nested submenu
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
                                    .font(.system(size: 12.5, weight: .semibold))
                            }
                            .foregroundStyle(Color.white.opacity(0.85))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(Color.white.opacity(0.08), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        Spacer()
                    }
                }
            }

            // Menu items list
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    let items = displayedItems
                    if items.isEmpty && !desktop.stageMenuLoading {
                        Text(
                            searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                ? L10n.tr("当前应用暂无可用菜单")
                                : L10n.tr("未找到匹配的菜单项")
                        )
                        .font(.system(size: 13.5))
                        .foregroundStyle(Color.white.opacity(0.5))
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 32)
                    } else {
                        ForEach(items) { item in
                            if item.isSeparator {
                                Rectangle()
                                    .fill(Color.white.opacity(0.1))
                                    .frame(height: 0.7)
                                    .padding(.vertical, 5)
                                    .padding(.horizontal, 8)
                            } else {
                                menuRow(item)
                            }
                        }
                    }
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(StageGlassTokens.sheetBackground.ignoresSafeArea())
        .preferredColorScheme(.dark)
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

    private func menuRow(_ item: StageMenuItem) -> some View {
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
                    .foregroundStyle(Color.white)
                    .opacity(item.checked ? 1 : 0)
                    .frame(width: 14)

                VStack(alignment: .leading, spacing: 2) {
                    Text(item.title)
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(Color.white.opacity(item.enabled ? 0.94 : 0.35))
                        .lineLimit(1)
                    if let crumb = item.breadcrumb, !crumb.isEmpty,
                       !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text(crumb)
                            .font(.system(size: 11.5))
                            .foregroundStyle(Color.white.opacity(0.45))
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 8)

                if item.hasSubmenu {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(item.enabled ? 0.55 : 0.25))
                } else if let shortcut = item.shortcut, !shortcut.isEmpty {
                    Text(shortcut)
                        .font(.system(size: 12, weight: .medium, design: .rounded))
                        .foregroundStyle(Color.white.opacity(item.enabled ? 0.52 : 0.25))
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 9)
            .background(Color.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(!item.enabled)
    }
}

private struct StageVoiceHoldGestureView: View {
    let active: Bool
    let disabled: Bool
    let size: CGFloat
    let onPressStart: () -> Void
    let onPressDrag: (CGFloat, CGFloat) -> Void
    let onPressRelease: (CGFloat, CGFloat) -> Void
    let onPressCancel: () -> Void

    @State private var isPressing = false

    var body: some View {
        Image(systemName: "mic.fill")
            .font(.system(size: 14.5, weight: .semibold))
            .foregroundStyle(
                active
                    ? Color.white
                    : Color.white.opacity(disabled ? 0.34 : 0.92)
            )
            .frame(width: size, height: size)
            .background(
                active ? Color(red: 0.90, green: 0.28, blue: 0.30) : StageGlassTokens.keyFill,
                in: Circle()
            )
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
#endif
