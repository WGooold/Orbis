#if canImport(UIKit)
import SwiftUI
import UIKit
import AVFoundation

struct RemoteDesktopView: View {
    @EnvironmentObject private var store: OrbisStore
    let onBack: () -> Void
    var previewMode: Bool = false
    var previewDesktop: RemoteDesktopController? = nil
    var initialImmersive: Bool = false
    var initialSettingsOpen: Bool = false
    var initialGesturesOpen: Bool = false
    var initialHudVisible: Bool = true
    var initialKeysVisible: Bool = false
    var initialZoomScale: CGFloat = 1.0

    var body: some View {
        RemoteDesktopSessionContent(
            store: store,
            desktop: previewDesktop ?? store.remoteDesktop,
            onBack: onBack,
            previewMode: previewMode,
            initialImmersive: initialImmersive,
            initialSettingsOpen: initialSettingsOpen,
            initialGesturesOpen: initialGesturesOpen,
            initialHudVisible: initialHudVisible,
            initialKeysVisible: initialKeysVisible,
            initialZoomScale: initialZoomScale
        )
    }
}

private struct RemoteDesktopSessionContent: View {
    @ObservedObject var store: OrbisStore
    @ObservedObject var desktop: RemoteDesktopController
    let onBack: () -> Void
    let previewMode: Bool

    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @Environment(\.orbisReduceMotion) private var reduced
    @OrbisVisualActive private var visualActive
    @Environment(\.scenePhase) private var scenePhase

    @State private var zoomScale: CGFloat
    @State private var resetZoomToken: Int = 0
    @State private var directKeyboardActive: Bool
    @State private var composingPreview = ""
    @State private var wheelModeLocked = false
    @State private var immersiveRequested: Bool
    @State private var hudVisible: Bool
    @State private var hudAutoHideTask: Task<Void, Never>?
    @State private var settingsSheetOpen: Bool
    @State private var gestureGuideVisible: Bool

    init(
        store: OrbisStore,
        desktop: RemoteDesktopController,
        onBack: @escaping () -> Void,
        previewMode: Bool = false,
        initialImmersive: Bool = false,
        initialSettingsOpen: Bool = false,
        initialGesturesOpen: Bool = false,
        initialHudVisible: Bool = true,
        initialKeysVisible: Bool = false,
        initialZoomScale: CGFloat = 1.0
    ) {
        self.store = store
        self.desktop = desktop
        self.onBack = onBack
        self.previewMode = previewMode
        _immersiveRequested = State(initialValue: initialImmersive)
        _settingsSheetOpen = State(initialValue: initialSettingsOpen)
        _gestureGuideVisible = State(initialValue: initialGesturesOpen)
        _hudVisible = State(initialValue: initialHudVisible)
        _directKeyboardActive = State(initialValue: initialKeysVisible)
        _zoomScale = State(initialValue: initialZoomScale)
    }

    private var motionAnimation: Animation? {
        (reduced || !visualActive) ? nil : .orbisFade
    }

    private var panelAnimation: Animation? {
        (reduced || !visualActive) ? nil : InteractionMotion.panel
    }

    private func darkHudPalette(for palette: OrbisPalette) -> OrbisPalette {
        OrbisPalette(.dark, appearance: palette.appearance)
    }

    private var connected: Bool { previewMode || store.connection == .secured }
    private var desktopSupported: Bool { previewMode || store.supportsRemoteDesktop }
    private var platform: String { desktop.stateSnapshot?.platform ?? "darwin" }
    private var hostTitle: String {
        if let displays = desktop.stateSnapshot?.displays, displays.count > 1, let active = desktop.activeDisplay {
            return active.name
        }
        return store.selectedHost?.hostName ?? desktop.activeDisplay?.name ?? L10n.tr("电脑")
    }

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let darkHud = darkHudPalette(for: palette)

        GeometryReader { geo in
            let isLandscape = geo.size.width > geo.size.height
            let isImmersive = isLandscape || immersiveRequested

            ZStack {
                RemoteDesktopDirectImeProxy(
                    isFocused: Binding(
                        get: { directKeyboardActive && desktop.controlEnabled && connected && desktopSupported },
                        set: { next in
                            directKeyboardActive = next
                            if !next { composingPreview = "" }
                        }
                    ),
                    onCommitText: { text in desktop.sendText(text) },
                    onBackspace: { desktop.sendKeyPress("Backspace") },
                    onPressKey: { key in desktop.sendKeyPress(key) },
                    onComposingChanged: { preview in composingPreview = preview }
                )
                .frame(width: 1, height: 1)
                .opacity(0.01)
                .allowsHitTesting(false)
                .accessibilityHidden(true)

                if isImmersive {
                    immersiveLayout(palette: palette, isLandscape: isLandscape)
                } else {
                    portraitLayout(palette: palette)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background((isImmersive ? darkHud.base : palette.base).ignoresSafeArea())
            .statusBarHidden(isImmersive)
            .onChange(of: isImmersive) { _, next in
                if next {
                    hudVisible = true
                    scheduleHudAutoHide()
                } else {
                    hudAutoHideTask?.cancel()
                    hudVisible = true
                }
            }
        }
        .accessibilityIdentifier("remote-desktop-view")
        .orbisBottomSheet(isPresented: $settingsSheetOpen) {
            settingsSheet(palette: palette)
                .orbisSheet([.medium, .large])
        }
        .orbisTaskAfterArrival(id: "\(previewMode)|\(store.selectedHostId ?? "")|\(connected)|\(desktopSupported)|\(scenePhase == .active)") {
            guard !previewMode else { return }
            guard connected, desktopSupported, scenePhase == .active else { return }
            desktop.readState()
            if desktop.activeSessionId == nil {
                _ = desktop.startSession()
            }
        }
        .onChange(of: scenePhase) { _, nextPhase in
            if nextPhase != .active {
                hudAutoHideTask?.cancel()
            }
            guard !previewMode else { return }
            if nextPhase != .active {
                directKeyboardActive = false
                composingPreview = ""
                wheelModeLocked = false
                desktop.stopSession()
            }
        }
        .onDisappear {
            hudAutoHideTask?.cancel()
            directKeyboardActive = false
            composingPreview = ""
            wheelModeLocked = false
            restoreOrientationPreference()
            if !previewMode {
                desktop.stopSession()
            }
        }
    }

    private func leavePage() {
        hudAutoHideTask?.cancel()
        directKeyboardActive = false
        composingPreview = ""
        wheelModeLocked = false
        restoreOrientationPreference()
        if !previewMode {
            desktop.stopSession()
        }
        onBack()
    }

    private func toggleImmersive(currentIsLandscape: Bool) {
        OrbisHaptics.selectionChanged()
        if immersiveRequested || currentIsLandscape {
            immersiveRequested = false
            requestOrientation(.portrait)
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(550))
                guard !immersiveRequested else { return }
                OrbisAppDelegate.orientationLock = .allButUpsideDown
                activeWindowScene()?.windows.first(where: \.isKeyWindow)?.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
            }
        } else {
            immersiveRequested = true
            hudVisible = true
            requestOrientation(.landscape)
            scheduleHudAutoHide()
        }
    }

    private func activeWindowScene() -> UIWindowScene? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first
    }

    private func requestOrientation(_ mask: UIInterfaceOrientationMask) {
        OrbisAppDelegate.orientationLock = mask
        guard let windowScene = activeWindowScene() else { return }
        let rootVC = windowScene.windows.first(where: \.isKeyWindow)?.rootViewController ?? windowScene.windows.first?.rootViewController
        rootVC?.setNeedsUpdateOfSupportedInterfaceOrientations()
        windowScene.requestGeometryUpdate(.iOS(interfaceOrientations: mask)) { _ in }
    }

    private func restoreOrientationPreference() {
        immersiveRequested = false
        requestOrientation(.allButUpsideDown)
    }

    private func scheduleHudAutoHide() {
        hudAutoHideTask?.cancel()
        guard !previewMode else { return }
        hudAutoHideTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(4.5))
            guard !Task.isCancelled, !directKeyboardActive, !settingsSheetOpen, !gestureGuideVisible else { return }
            withAnimation(motionAnimation) {
                hudVisible = false
            }
        }
    }

    private func revealHud() {
        withAnimation(panelAnimation) {
            hudVisible = true
        }
        scheduleHudAutoHide()
    }

    // MARK: - Portrait Workspace Layout

    @ViewBuilder
    private func portraitLayout(palette: OrbisPalette) -> some View {
        VStack(spacing: 0) {
            portraitHeaderBar(palette: palette)

            if let err = desktop.statusError, !err.isEmpty {
                statusNoticeBar(text: err, palette: palette)
                    .padding(.horizontal, 14)
                    .padding(.bottom, 8)
            }

            canvasArea(palette: palette, isImmersive: false)
                .padding(.horizontal, 12)
                .padding(.bottom, desktop.controlEnabled ? 8 : 12)

            if desktop.controlEnabled && connected && desktopSupported {
                portraitControlDock(palette: palette)
                    .padding(.horizontal, 12)
                    .padding(.bottom, 10)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
    }

    @ViewBuilder
    private func portraitHeaderBar(palette: OrbisPalette) -> some View {
        HStack(spacing: 8) {
            OrbisIconButton(symbol: "arrow.left", label: L10n.tr("返回"), action: leavePage)
                .accessibilityIdentifier("remote-desktop-back")

            // Unified Host / Display & Live Transport Pill
            let compactPath: String = {
                if desktop.udpDirectActive || desktop.stateSnapshot?.transportMode == .udpP2P { return "P2P" }
                if store.activePath == "lan" { return "LAN" }
                return "Relay"
            }()
            let isFastPath = desktop.udpDirectActive || desktop.stateSnapshot?.transportMode == .udpP2P || store.activePath == "lan"
            let dotTone = !connected ? palette.faint : (desktop.isStreaming ? (isFastPath ? palette.success : palette.accent) : palette.warning)

            Button {
                OrbisHaptics.selectionChanged()
                settingsSheetOpen = true
            } label: {
                HStack(spacing: 5) {
                    OrbisStatusDot(tone: dotTone, working: desktop.isStarting && !desktop.isStreaming, hollow: !connected)

                    Text(hostTitle)
                        .font(.orbisLabel(.semibold))
                        .foregroundStyle(palette.text)
                        .lineLimit(1)
                        .layoutPriority(1)

                    Text(compactPath)
                        .font(.orbisCaption(.semibold, mono: true))
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                        .fixedSize()
                        .padding(.horizontal, 5)
                        .padding(.vertical, 2)
                        .background(palette.base.opacity(0.65), in: Capsule())

                    Image(systemName: "chevron.down")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.secondary)
                }
                .padding(.horizontal, 8)
                .frame(minHeight: 44)
                .frame(maxWidth: .infinity, alignment: .leading)
                .neuSurface(inset: false, radius: 14)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(L10n.tr("远程桌面设置")) \(hostTitle) \(compactPath)")
            .accessibilityIdentifier("remote-desktop-transport-pill")

            controlModePill(palette: palette)

            OrbisIconButton(
                symbol: "arrow.up.left.and.arrow.down.right",
                label: L10n.tr("全屏"),
                action: { toggleImmersive(currentIsLandscape: false) }
            )
            .accessibilityIdentifier("remote-desktop-fullscreen-toggle")
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 56)
    }

    // MARK: - Landscape / Fullscreen Immersive Layout

    @ViewBuilder
    private func immersiveLayout(palette: OrbisPalette, isLandscape: Bool) -> some View {
        let darkHud = darkHudPalette(for: palette)
        ZStack {
            canvasArea(palette: palette, isImmersive: true)
                .ignoresSafeArea()

            // Top floating translucent HUD capsule or minimal grabber handle
            VStack(spacing: 0) {
                if hudVisible {
                    immersiveTopHud(palette: palette, isLandscape: isLandscape)
                        .padding(.top, isLandscape ? 10 : 54)
                        .padding(.horizontal, 16)
                        .transition(.move(edge: .top).combined(with: .opacity))
                } else {
                    Button(action: revealHud) {
                        HStack(spacing: 6) {
                            OrbisStatusDot(
                                tone: desktop.isStreaming ? darkHud.success : darkHud.warning,
                                working: desktop.isStarting && !desktop.isStreaming,
                                hollow: !connected
                            )
                            Capsule()
                                .fill(darkHud.text.opacity(0.65))
                                .frame(width: 28, height: 3.5)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 7)
                        .background(darkHud.base.opacity(0.86), in: Capsule())
                        .overlay(Capsule().strokeBorder(darkHud.outline.opacity(0.8), lineWidth: 0.75))
                        .frame(minWidth: 64, minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.top, isLandscape ? 4 : 44)
                    .accessibilityLabel(L10n.tr("显示工具栏"))
                    .accessibilityIdentifier("remote-desktop-hud-reveal")
                    .transition(.opacity)
                }

                Spacer(minLength: 0)

                if desktop.controlEnabled && directKeyboardActive {
                    immersiveBottomKeyOverlay(palette: palette)
                        .padding(.horizontal, 16)
                        .padding(.bottom, isLandscape ? 10 : 20)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
        }
    }

    @ViewBuilder
    private func immersiveTopHud(palette: OrbisPalette, isLandscape: Bool) -> some View {
        let darkHud = darkHudPalette(for: palette)
        let badge = desktop.transportBadge(activePath: store.activePath).replacingOccurrences(of: " · ", with: " ")
        let isFastPath = desktop.udpDirectActive || desktop.stateSnapshot?.transportMode == .udpP2P || store.activePath == "lan"
        let dotTone = desktop.isStreaming ? (isFastPath ? darkHud.success : darkHud.accent) : darkHud.warning

        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                hudIconButton(symbol: "arrow.left", label: L10n.tr("返回"), darkHud: darkHud, id: "remote-desktop-back") {
                    leavePage()
                }

                Button {
                    OrbisHaptics.selectionChanged()
                    settingsSheetOpen = true
                } label: {
                    HStack(spacing: 6) {
                        OrbisStatusDot(tone: dotTone, working: desktop.isStarting && !desktop.isStreaming, hollow: !connected)
                        Text(badge)
                            .font(.orbisCaption(.semibold, mono: true))
                            .foregroundStyle(darkHud.text)
                        Image(systemName: "slider.horizontal.3")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(darkHud.secondary)
                    }
                    .padding(.horizontal, 10)
                    .frame(height: 36)
                    .background(darkHud.lift.opacity(0.72), in: Capsule())
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(L10n.tr("远程桌面设置")) \(badge)")
                .accessibilityIdentifier("remote-desktop-hud-settings")

                Button {
                    OrbisHaptics.selectionChanged()
                    if desktop.controlEnabled {
                        directKeyboardActive = false
                        composingPreview = ""
                        wheelModeLocked = false
                    }
                    desktop.toggleControlMode()
                    scheduleHudAutoHide()
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: desktop.controlEnabled ? "hand.point.up.left.fill" : "eye")
                            .font(.system(size: 12, weight: .semibold))
                        Text(desktop.controlEnabled ? L10n.tr("操控") : L10n.tr("仅查看"))
                            .font(.orbisCaption(.semibold))
                    }
                    .foregroundStyle(desktop.controlEnabled ? darkHud.onAccent : darkHud.text.opacity(0.88))
                    .padding(.horizontal, 11)
                    .frame(height: 36)
                    .background(desktop.controlEnabled ? darkHud.accent : darkHud.lift.opacity(0.72), in: Capsule())
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.tr("操控"))
                .accessibilityValue(desktop.controlEnabled ? L10n.tr("操控") : L10n.tr("仅查看"))
                .accessibilityAddTraits(desktop.controlEnabled ? [.isToggle, .isSelected] : [.isToggle])
                .accessibilityIdentifier("remote-desktop-control-latch")

                if desktop.controlEnabled {
                    hudIconButton(
                        symbol: desktop.pointerMode == .trackpad ? "rectangle.and.hand.point.up.left" : "hand.tap",
                        label: desktop.pointerMode.localizedTitle,
                        active: false,
                        darkHud: darkHud,
                        id: "remote-desktop-hud-pointer"
                    ) {
                        OrbisHaptics.selectionChanged()
                        wheelModeLocked = false
                        desktop.setPointerMode(desktop.pointerMode == .trackpad ? .direct : .trackpad)
                        scheduleHudAutoHide()
                    }

                    hudIconButton(
                        symbol: "arrow.up.and.down.and.arrow.left.and.right",
                        label: L10n.tr("拖拽"),
                        active: desktop.dragLocked,
                        darkHud: darkHud,
                        id: "remote-desktop-hud-drag"
                    ) {
                        OrbisHaptics.selectionChanged()
                        wheelModeLocked = false
                        desktop.toggleDragLock()
                        scheduleHudAutoHide()
                    }

                    hudIconButton(
                        symbol: "arrow.up.arrow.down",
                        label: L10n.tr("滚轮"),
                        active: wheelModeLocked,
                        darkHud: darkHud,
                        id: "remote-desktop-hud-wheel"
                    ) {
                        OrbisHaptics.selectionChanged()
                        if !wheelModeLocked && desktop.dragLocked {
                            desktop.setDragLocked(false)
                        }
                        wheelModeLocked.toggle()
                        scheduleHudAutoHide()
                    }

                    hudIconButton(
                        symbol: "computermouse",
                        label: L10n.tr("右键"),
                        darkHud: darkHud,
                        id: "remote-desktop-hud-right-click"
                    ) {
                        OrbisHaptics.selectionChanged()
                        desktop.sendTrackpadClick(button: "right")
                        scheduleHudAutoHide()
                    }

                    hudIconButton(
                        symbol: directKeyboardActive ? "keyboard.chevron.compact.down" : "keyboard",
                        label: L10n.tr("键盘"),
                        active: directKeyboardActive,
                        darkHud: darkHud,
                        id: "remote-desktop-hud-keyboard"
                    ) {
                        OrbisHaptics.selectionChanged()
                        directKeyboardActive.toggle()
                        if !directKeyboardActive {
                            composingPreview = ""
                        }
                    }

                    hudIconButton(
                        symbol: gestureGuideVisible ? "xmark" : "questionmark",
                        label: L10n.tr("手势说明"),
                        active: gestureGuideVisible,
                        darkHud: darkHud,
                        id: "remote-desktop-hud-gestures"
                    ) {
                        OrbisHaptics.selectionChanged()
                        withAnimation(motionAnimation) {
                            gestureGuideVisible.toggle()
                        }
                    }
                }

                hudIconButton(
                    symbol: "arrow.down.right.and.arrow.up.left",
                    label: L10n.tr("退出全屏"),
                    darkHud: darkHud,
                    id: "remote-desktop-fullscreen-exit"
                ) {
                    toggleImmersive(currentIsLandscape: isLandscape)
                }

                hudIconButton(
                    symbol: "chevron.up",
                    label: L10n.tr("收起工具栏"),
                    darkHud: darkHud,
                    id: "remote-desktop-hud-hide"
                ) {
                    hudAutoHideTask?.cancel()
                    withAnimation(motionAnimation) {
                        hudVisible = false
                    }
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
        }
        .background(darkHud.base.opacity(0.9), in: Capsule())
        .overlay(Capsule().strokeBorder(darkHud.outline.opacity(0.85), lineWidth: 0.75))
        .shadow(color: .black.opacity(0.35), radius: 14, y: 6)
        .frame(maxWidth: 680)
    }

    @ViewBuilder
    private func hudIconButton(
        symbol: String,
        label: String,
        active: Bool = false,
        darkHud: OrbisPalette,
        id: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(active ? darkHud.onAccent : darkHud.text.opacity(0.9))
                .frame(width: 36, height: 36)
                .background(active ? darkHud.accent : darkHud.lift.opacity(0.72), in: Circle())
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityIdentifier(id)
    }

    @ViewBuilder
    private func immersiveBottomKeyOverlay(palette: OrbisPalette) -> some View {
        let darkHud = darkHudPalette(for: palette)
        keycapScrollStrip(palette: palette, darkGlass: true)
            .padding(10)
            .background(darkHud.base.opacity(0.92), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(darkHud.outline.opacity(0.85), lineWidth: 0.75))
            .shadow(color: .black.opacity(0.4), radius: 14, y: 6)
    }

    // MARK: - Shared Controls & Settings Sheet

    @ViewBuilder
    private func controlModePill(palette: OrbisPalette) -> some View {
        let active = desktop.controlEnabled
        Button {
            OrbisHaptics.selectionChanged()
            if active {
                directKeyboardActive = false
                composingPreview = ""
                wheelModeLocked = false
            }
            desktop.toggleControlMode()
        } label: {
            HStack(spacing: 5) {
                Image(systemName: active ? "hand.point.up.left.fill" : "eye")
                    .font(.system(size: 13, weight: .semibold))
                Text(active ? L10n.tr("操控") : L10n.tr("仅查看"))
                    .font(.orbisLabel(.semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(active ? palette.accent : palette.secondary)
            .padding(.horizontal, 11)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(NeuButtonStyle(selected: active, radius: 14))
        .disabled(!connected || !desktopSupported || desktop.stateSnapshot?.policy.enabled == false)
        .accessibilityLabel(L10n.tr("操控"))
        .accessibilityValue(active ? L10n.tr("操控") : L10n.tr("仅查看"))
        .accessibilityAddTraits(active ? [.isToggle, .isSelected] : [.isToggle])
        .accessibilityIdentifier("remote-desktop-control-latch")
    }

    @ViewBuilder
    private func settingsSheet(palette: OrbisPalette) -> some View {
        VStack(spacing: 0) {
            OrbisPageHeader(title: L10n.tr("远程桌面设置"), closes: true, back: { settingsSheetOpen = false }) {
                EmptyView()
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let displays = desktop.stateSnapshot?.displays, !displays.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            Text(L10n.tr("选择显示器"))
                                .font(.orbisCaption(.semibold))
                                .foregroundStyle(palette.secondary)

                            ForEach(Array(displays.enumerated()), id: \.element.id) { index, disp in
                                let selected = disp.id == desktop.activeDisplay?.id
                                Button {
                                    OrbisHaptics.selectionChanged()
                                    desktop.selectDisplay(disp.id)
                                } label: {
                                    HStack(spacing: 10) {
                                        Text("\(index + 1)")
                                            .font(.orbisCaption(.semibold, mono: true))
                                            .foregroundStyle(selected ? palette.onAccent : palette.secondary)
                                            .frame(width: 24, height: 24)
                                            .background(selected ? palette.accent : palette.base.opacity(0.75), in: Circle())
                                        VStack(alignment: .leading, spacing: 3) {
                                            Text(disp.name)
                                                .font(.orbisLabel(.semibold))
                                                .foregroundStyle(palette.text)
                                            HStack(spacing: 6) {
                                                Text("\(disp.width)×\(disp.height)")
                                                    .font(.orbisCaption(mono: true))
                                                    .foregroundStyle(palette.secondary)
                                                if disp.isPrimary {
                                                    Text(L10n.tr("主屏幕"))
                                                        .font(.orbisCaption(.semibold))
                                                        .foregroundStyle(palette.accent)
                                                        .padding(.horizontal, 6)
                                                        .padding(.vertical, 1)
                                                        .background(palette.accent.opacity(0.14), in: Capsule())
                                                }
                                            }
                                        }
                                        Spacer()
                                        if selected {
                                            Image(systemName: "checkmark.circle.fill")
                                                .foregroundStyle(palette.accent)
                                        }
                                    }
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 12)
                                    .frame(minHeight: 56)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(NeuButtonStyle(selected: selected, radius: 14))
                                .accessibilityAddTraits(selected ? .isSelected : [])
                                .accessibilityIdentifier("remote-desktop-display-\(disp.id)")
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 10) {
                        Text(L10n.tr("画质档位"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.secondary)

                        HStack(spacing: 8) {
                            ForEach(RemoteDesktopQualityPreset.allCases, id: \.rawValue) { preset in
                                let selected = desktop.quality == preset
                                Button {
                                    OrbisHaptics.selectionChanged()
                                    desktop.setQuality(preset)
                                } label: {
                                    Text(preset.localizedTitle)
                                        .font(.orbisLabel(.semibold))
                                        .foregroundStyle(selected ? palette.accent : palette.text)
                                        .frame(maxWidth: .infinity, minHeight: 44)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(NeuButtonStyle(selected: selected, radius: 13))
                                .accessibilityAddTraits(selected ? .isSelected : [])
                                .accessibilityIdentifier("remote-desktop-quality-\(preset.rawValue)")
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 10) {
                        Text(L10n.tr("传输方式"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.secondary)

                        HStack {
                            Text(desktop.transportBadge(activePath: store.activePath).replacingOccurrences(of: " · ", with: " "))
                                .font(.orbisLabel(.semibold, mono: true))
                                .foregroundStyle(palette.text)
                            Spacer()
                            Button {
                                OrbisHaptics.selectionChanged()
                                settingsSheetOpen = false
                                _ = desktop.startSession()
                            } label: {
                                Text(L10n.tr("重新连接"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(palette.accent)
                                    .padding(.horizontal, 12)
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(NeuButtonStyle(radius: 10))
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .neuSurface(inset: true, radius: 14, intensity: 0.4)
                    }
                }
                .padding(16)
            }
        }
        .background(palette.base.ignoresSafeArea())
    }

    @ViewBuilder
    private func statusNoticeBar(text: String, palette: OrbisPalette) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.circle")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(palette.warning)
            Text(text)
                .font(.orbisCaption())
                .foregroundStyle(palette.text)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
            if connected && desktopSupported && desktop.activeSessionId == nil && desktop.stateSnapshot?.policy.enabled != false {
                Button(L10n.tr("重新连接")) {
                    _ = desktop.startSession()
                }
                .font(.orbisCaption(.semibold))
                .foregroundStyle(palette.accent)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .neuSurface(inset: true, radius: 14, intensity: 0.4)
    }

    // MARK: - Interactive Canvas

    @ViewBuilder
    private func canvasArea(palette: OrbisPalette, isImmersive: Bool) -> some View {
        let cornerRadius: CGFloat = isImmersive ? 0 : 20
        let darkHud = darkHudPalette(for: palette)
        let isBlockedEmpty = !connected || !desktopSupported || desktop.stateSnapshot?.policy.enabled == false

        ZStack {
            if isBlockedEmpty && !isImmersive {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(palette.base)
                    .neuSurface(inset: true, radius: cornerRadius, intensity: 0.45)
            } else {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(darkHud.base)
            }

            if !connected {
                OrbisEmptyState(symbol: "desktopcomputer", title: L10n.tr("电脑尚未连接"))
            } else if !desktopSupported {
                OrbisEmptyState(symbol: "desktopcomputer.trianglebadge.exclamationmark", title: L10n.tr("电脑端暂不支持远程桌面"))
            } else if desktop.stateSnapshot?.policy.enabled == false {
                OrbisEmptyState(symbol: "lock.display", title: L10n.tr("电脑端未开启远程桌面"))
            } else {
                RemoteDesktopCanvasRepresentable(
                    desktop: desktop,
                    isMacHost: platform == "darwin",
                    wheelModeLocked: wheelModeLocked,
                    zoomScale: $zoomScale,
                    resetZoomToken: resetZoomToken
                )
                .clipShape(RoundedRectangle(cornerRadius: max(0, cornerRadius - 2), style: .continuous))
                .padding(isImmersive ? 0 : 2)

                if !desktop.hasReceivedFrame {
                    VStack(spacing: 14) {
                        if desktop.isStarting {
                            ProgressView()
                                .tint(darkHud.text.opacity(0.88))
                                .scaleEffect(1.08)
                            VStack(spacing: 4) {
                                Text(hostTitle)
                                    .font(.orbisLabel(.semibold))
                                    .foregroundStyle(darkHud.text)
                                Text(L10n.tr("正在连接远程桌面…"))
                                    .font(.orbisCaption())
                                    .foregroundStyle(darkHud.secondary)
                            }
                        } else if desktop.activeSessionId == nil {
                            OrbisTextButton(title: L10n.tr("重新连接"), symbol: "arrow.clockwise") {
                                _ = desktop.startSession()
                            }
                        }
                    }
                    .padding(.horizontal, 24)
                    .padding(.vertical, 20)
                    .background(darkHud.lift.opacity(0.65), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(darkHud.outline.opacity(0.75), lineWidth: 0.75))
                }
            }

            if gestureGuideVisible {
                gestureGuideOverlay(darkHud: darkHud)
                    .padding(14)
                    .transition(.opacity.combined(with: .scale(scale: 0.96)))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        .overlay {
            if !isImmersive && !isBlockedEmpty {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .strokeBorder(palette.outline.opacity(0.6), lineWidth: 1)
            }
        }
        .overlay(alignment: .bottomLeading) {
            if zoomScale > 1.02 {
                let zoomText = String(format: "%.1fx", locale: Locale(identifier: "en_US_POSIX"), Double(zoomScale))
                Button {
                    OrbisHaptics.selectionChanged()
                    resetZoomToken += 1
                } label: {
                    Text(zoomText)
                        .font(.orbisCaption(.semibold, mono: true))
                        .foregroundStyle(darkHud.text)
                        .padding(.horizontal, 11)
                        .frame(minHeight: 32)
                        .background(darkHud.base.opacity(0.86), in: Capsule())
                        .overlay(Capsule().strokeBorder(darkHud.outline.opacity(0.85), lineWidth: 0.75))
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(8)
                .accessibilityLabel("\(L10n.tr("重置缩放")) \(zoomText)")
                .accessibilityIdentifier("remote-desktop-zoom-reset")
            }
        }
        .overlay(alignment: .top) {
            let modeHint: String? = {
                if !composingPreview.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    return composingPreview
                }
                if desktop.dragLocked {
                    return L10n.tr("拖拽锁定中 · 滑动拖拽 / 轻点释放")
                }
                if wheelModeLocked {
                    return L10n.tr("单指滚轮中 · 单指上下滑动滚动")
                }
                return nil
            }()
            if let modeHint {
                Text(modeHint)
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(darkHud.text)
                    .lineLimit(1)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 5)
                    .background(darkHud.base.opacity(0.88), in: Capsule())
                    .overlay(Capsule().strokeBorder(darkHud.outline.opacity(0.85), lineWidth: 0.75))
                    .padding(.top, isImmersive ? 54 : 10)
                    .allowsHitTesting(false)
                    .accessibilityIdentifier("remote-desktop-mode-pill")
            }
        }
        .overlay(alignment: .bottomTrailing) {
            if !isImmersive && desktop.controlEnabled && connected && desktopSupported {
                canvasFloatingControls(palette: palette)
                    .padding(8)
            }
        }
        .orbisContentOwnsHorizontalDrag(true)
        .accessibilityIdentifier("remote-desktop-canvas")
    }

    @ViewBuilder
    private func canvasFloatingControls(palette: OrbisPalette) -> some View {
        let darkHud = darkHudPalette(for: palette)
        Button {
            OrbisHaptics.selectionChanged()
            withAnimation(motionAnimation) {
                gestureGuideVisible.toggle()
            }
        } label: {
            Image(systemName: gestureGuideVisible ? "xmark" : "questionmark")
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(darkHud.text)
                .frame(width: 36, height: 36)
                .background(darkHud.base.opacity(0.88), in: Circle())
                .overlay(Circle().strokeBorder(darkHud.outline.opacity(0.85), lineWidth: 0.75))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(L10n.tr("手势说明"))
        .accessibilityAddTraits(gestureGuideVisible ? .isSelected : [])
        .accessibilityIdentifier("remote-desktop-gesture-guide-toggle")
    }

    @ViewBuilder
    private func gestureGuideOverlay(darkHud: OrbisPalette) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(L10n.tr("手势说明"))
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(darkHud.text)
                Spacer()
                Button {
                    withAnimation(motionAnimation) { gestureGuideVisible = false }
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 18, weight: .semibold))
                        .foregroundStyle(darkHud.secondary)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.tr("关闭"))
                .accessibilityIdentifier("remote-desktop-gesture-guide-close")
            }
            gestureGuideRow(symbol: "hand.draw", text: L10n.tr("单指滑动移动光标，轻点左键"), darkHud: darkHud)
            gestureGuideRow(symbol: "hand.tap", text: L10n.tr("按住滑动、双击滑动或点「拖拽」可拖拽窗口/框选"), darkHud: darkHud)
            gestureGuideRow(symbol: "arrow.up.and.down", text: L10n.tr("双指滑动或点「滚轮」单指惯性滚动，捏合缩放"), darkHud: darkHud)
            gestureGuideRow(symbol: "computermouse", text: L10n.tr("双指轻点或原地长按抬起触发右键"), darkHud: darkHud)
        }
        .padding(14)
        .frame(maxWidth: 320, alignment: .leading)
        .background(darkHud.base.opacity(0.94), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(darkHud.outline.opacity(0.85), lineWidth: 0.75))
        .shadow(color: .black.opacity(0.4), radius: 16, y: 6)
        .accessibilityIdentifier("remote-desktop-gesture-guide")
    }

    @ViewBuilder
    private func gestureGuideRow(symbol: String, text: String, darkHud: OrbisPalette) -> some View {
        HStack(spacing: 8) {
            Image(systemName: symbol)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(darkHud.secondary)
                .frame(width: 18)
            Text(text)
                .font(.orbisCaption())
                .foregroundStyle(darkHud.text.opacity(0.92))
        }
    }

    // MARK: - Portrait Control Dock

    @ViewBuilder
    private func portraitControlDock(palette: OrbisPalette) -> some View {
        VStack(spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(RemoteDesktopPointerMode.allCases, id: \.rawValue) { mode in
                        let selected = desktop.pointerMode == mode
                        Button {
                            guard !selected else { return }
                            OrbisHaptics.selectionChanged()
                            wheelModeLocked = false
                            desktop.setPointerMode(mode)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: mode == .trackpad ? "rectangle.and.hand.point.up.left" : "hand.tap")
                                    .font(.system(size: 12, weight: .semibold))
                                Text(mode.localizedTitle)
                                    .font(.orbisCaption(.semibold))
                            }
                            .foregroundStyle(selected ? palette.accent : palette.secondary)
                            .padding(.horizontal, 11)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(NeuButtonStyle(selected: selected, radius: 10))
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .accessibilityIdentifier("remote-desktop-mode-\(mode.rawValue)")
                    }

                    keyStripDivider(palette: palette, darkGlass: false)

                    Button {
                        OrbisHaptics.selectionChanged()
                        wheelModeLocked = false
                        desktop.toggleDragLock()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.up.and.down.and.arrow.left.and.right")
                                .font(.system(size: 13, weight: .semibold))
                            Text(L10n.tr("拖拽"))
                                .font(.orbisCaption(.semibold))
                        }
                        .foregroundStyle(desktop.dragLocked ? palette.accent : palette.text)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(NeuButtonStyle(selected: desktop.dragLocked, radius: 10))
                    .accessibilityAddTraits(desktop.dragLocked ? .isSelected : [])
                    .accessibilityIdentifier("remote-desktop-drag-lock")

                    Button {
                        OrbisHaptics.selectionChanged()
                        if !wheelModeLocked && desktop.dragLocked {
                            desktop.setDragLocked(false)
                        }
                        wheelModeLocked.toggle()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.up.arrow.down")
                                .font(.system(size: 13, weight: .semibold))
                            Text(L10n.tr("滚轮"))
                                .font(.orbisCaption(.semibold))
                        }
                        .foregroundStyle(wheelModeLocked ? palette.accent : palette.text)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(NeuButtonStyle(selected: wheelModeLocked, radius: 10))
                    .accessibilityAddTraits(wheelModeLocked ? .isSelected : [])
                    .accessibilityIdentifier("remote-desktop-wheel-mode")

                    Button {
                        OrbisHaptics.selectionChanged()
                        desktop.sendTrackpadClick(button: "right")
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "computermouse")
                                .font(.system(size: 13, weight: .semibold))
                            Text(L10n.tr("右键"))
                                .font(.orbisCaption(.semibold))
                        }
                        .foregroundStyle(palette.text)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(NeuButtonStyle(radius: 10))
                    .accessibilityIdentifier("remote-desktop-right-click")

                    Button {
                        OrbisHaptics.selectionChanged()
                        directKeyboardActive.toggle()
                        if !directKeyboardActive {
                            composingPreview = ""
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: directKeyboardActive ? "keyboard.chevron.compact.down" : "keyboard")
                                .font(.system(size: 14, weight: .semibold))
                            Text(L10n.tr("键盘"))
                                .font(.orbisCaption(.semibold))
                        }
                        .foregroundStyle(directKeyboardActive ? palette.accent : palette.text)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(NeuButtonStyle(selected: directKeyboardActive, radius: 10))
                    .accessibilityAddTraits(directKeyboardActive ? .isSelected : [])
                    .accessibilityIdentifier("remote-desktop-keyboard-toggle")

                    OrbisMenuButton(
                        accessibilityLabel: L10n.tr("剪贴板"),
                        items: {
                            [
                                OrbisMenuItem(title: L10n.tr("读取电脑剪贴板"), symbol: "arrow.down.doc") {
                                    OrbisHaptics.selectionChanged()
                                    _ = desktop.readHostClipboard()
                                },
                                OrbisMenuItem(title: L10n.tr("发送手机剪贴板"), symbol: "arrow.up.doc") {
                                    OrbisHaptics.selectionChanged()
                                    _ = desktop.writeHostClipboardFromSystem()
                                }
                            ]
                        }
                    ) {
                        HStack(spacing: 4) {
                            Image(systemName: "doc.on.clipboard")
                                .font(.system(size: 13, weight: .semibold))
                            Text(L10n.tr("剪贴板"))
                                .font(.orbisCaption(.semibold))
                        }
                        .foregroundStyle(palette.text)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .disabled(desktop.clipboardBusy)
                    .accessibilityIdentifier("remote-desktop-clipboard-menu")

                    if let feedback = desktop.clipboardFeedback, !feedback.isEmpty {
                        Text(feedback)
                            .font(.orbisCaption())
                            .foregroundStyle(palette.accent)
                            .lineLimit(1)
                            .padding(.horizontal, 6)
                    }

                    Button {
                        toggleImmersive(currentIsLandscape: false)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "rectangle.landscape.rotate")
                                .font(.system(size: 13, weight: .semibold))
                            Text(L10n.tr("横屏"))
                                .font(.orbisCaption(.semibold))
                        }
                        .foregroundStyle(palette.secondary)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(NeuButtonStyle(radius: 10))
                    .accessibilityIdentifier("remote-desktop-landscape-button")
                }
                .padding(.vertical, 2)
            }

            keycapScrollStrip(palette: palette, darkGlass: false)
        }
        .padding(10)
        .neuSurface(inset: false, radius: 18)
        .accessibilityIdentifier("remote-desktop-control-dock")
    }

    @ViewBuilder
    private func keycapScrollStrip(palette: OrbisPalette, darkGlass: Bool) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach([RemoteDesktopModifier.ctrl, .alt, .meta, .shift], id: \.rawValue) { mod in
                    let armed = desktop.stickyModifiers.isArmed(mod)
                    tactileKeyButton(
                        label: mod.keycapLabel(platform: platform),
                        selected: armed,
                        accent: armed,
                        palette: palette,
                        darkGlass: darkGlass,
                        id: "remote-desktop-mod-\(mod.rawValue)"
                    ) {
                        OrbisHaptics.selectionChanged()
                        desktop.toggleModifier(mod)
                    }
                }

                keyStripDivider(palette: palette, darkGlass: darkGlass)

                tactileKeyButton(label: "Esc", palette: palette, darkGlass: darkGlass, id: "remote-desktop-key-esc") {
                    desktop.sendKeyPress("Escape")
                }
                tactileKeyButton(label: "Tab", palette: palette, darkGlass: darkGlass, id: "remote-desktop-key-tab") {
                    desktop.sendKeyPress("Tab")
                }
                tactileKeyButton(label: "⌫", accessibilityLabel: L10n.tr("退格"), palette: palette, darkGlass: darkGlass, id: "remote-desktop-key-backspace") {
                    desktop.sendKeyPress("Backspace")
                }
                tactileKeyButton(label: "Enter", palette: palette, darkGlass: darkGlass, id: "remote-desktop-key-enter") {
                    desktop.sendKeyPress("Enter")
                }

                keyStripDivider(palette: palette, darkGlass: darkGlass)

                tactileKeyButton(label: "←", accessibilityLabel: "Arrow Left", palette: palette, darkGlass: darkGlass, id: "remote-desktop-key-left") {
                    desktop.sendKeyPress("ArrowLeft")
                }
                tactileKeyButton(label: "↑", accessibilityLabel: "Arrow Up", palette: palette, darkGlass: darkGlass, id: "remote-desktop-key-up") {
                    desktop.sendKeyPress("ArrowUp")
                }
                tactileKeyButton(label: "↓", accessibilityLabel: "Arrow Down", palette: palette, darkGlass: darkGlass, id: "remote-desktop-key-down") {
                    desktop.sendKeyPress("ArrowDown")
                }
                tactileKeyButton(label: "→", accessibilityLabel: "Arrow Right", palette: palette, darkGlass: darkGlass, id: "remote-desktop-key-right") {
                    desktop.sendKeyPress("ArrowRight")
                }

                keyStripDivider(palette: palette, darkGlass: darkGlass)

                tactileKeyButton(label: L10n.tr("复制"), palette: palette, darkGlass: darkGlass, id: "remote-desktop-shortcut-copy") {
                    desktop.sendShortcut("copy")
                }
                tactileKeyButton(label: L10n.tr("粘贴"), palette: palette, darkGlass: darkGlass, id: "remote-desktop-shortcut-paste") {
                    desktop.sendShortcut("paste")
                }
                tactileKeyButton(label: L10n.tr("全选"), palette: palette, darkGlass: darkGlass, id: "remote-desktop-shortcut-select-all") {
                    desktop.sendShortcut("select_all")
                }
                tactileKeyButton(label: L10n.tr("撤销"), palette: palette, darkGlass: darkGlass, id: "remote-desktop-shortcut-undo") {
                    desktop.sendShortcut("undo")
                }
                tactileKeyButton(label: L10n.tr("切窗口"), palette: palette, darkGlass: darkGlass, id: "remote-desktop-shortcut-switch-window") {
                    desktop.sendShortcut("switch_window")
                }
            }
            .padding(.vertical, 2)
        }
    }

    @ViewBuilder
    private func tactileKeyButton(
        label: String,
        accessibilityLabel: String? = nil,
        selected: Bool = false,
        accent: Bool = false,
        palette: OrbisPalette,
        darkGlass: Bool,
        id: String,
        action: @escaping () -> Void
    ) -> some View {
        if darkGlass {
            let darkHud = darkHudPalette(for: palette)
            Button(action: action) {
                Text(label)
                    .font(.orbisCaption(.semibold, mono: label.count <= 5 && label.allSatisfy(\.isASCII)))
                    .foregroundStyle(selected ? darkHud.onAccent : darkHud.text)
                    .lineLimit(1)
                    .padding(.horizontal, 11)
                    .frame(minWidth: 44, minHeight: 44)
                    .background(selected ? darkHud.accent : darkHud.lift.opacity(0.76), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(accessibilityLabel ?? label)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityIdentifier(id)
        } else {
            Button(action: action) {
                Text(label)
                    .font(.orbisCaption(.semibold, mono: label.count <= 5 && label.allSatisfy(\.isASCII)))
                    .foregroundStyle(accent ? palette.accent : palette.text)
                    .lineLimit(1)
                    .padding(.horizontal, 11)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(NeuButtonStyle(selected: selected, radius: 8))
            .accessibilityLabel(accessibilityLabel ?? label)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityIdentifier(id)
        }
    }

    @ViewBuilder
    private func keyStripDivider(palette: OrbisPalette, darkGlass: Bool) -> some View {
        let darkHud = darkHudPalette(for: palette)
        RoundedRectangle(cornerRadius: 1)
            .fill(darkGlass ? darkHud.outline.opacity(0.75) : palette.outline.opacity(0.75))
            .frame(width: 1, height: 20)
            .padding(.horizontal, 2)
            .accessibilityHidden(true)
    }
}

// MARK: - Direct-to-Screen Soft Keyboard & CJK IME Proxy

private final class RemoteDesktopDirectUITextField: UITextField {
    var onEmptyBackspace: (() -> Void)?

    override var hasText: Bool { true }

    override func deleteBackward() {
        if markedTextRange == nil && (text ?? "").isEmpty {
            onEmptyBackspace?()
        } else {
            super.deleteBackward()
        }
    }
}

private struct RemoteDesktopDirectImeProxy: UIViewRepresentable {
    @Binding var isFocused: Bool
    let onCommitText: (String) -> Void
    let onBackspace: () -> Void
    let onPressKey: (String) -> Void
    let onComposingChanged: (String) -> Void

    final class Coordinator: NSObject, UITextFieldDelegate {
        var parent: RemoteDesktopDirectImeProxy
        var suppressDidEnd = false

        init(parent: RemoteDesktopDirectImeProxy) {
            self.parent = parent
        }

        @objc func editingChanged(_ field: RemoteDesktopDirectUITextField) {
            if let markedRange = field.markedTextRange {
                let marked = field.text(in: markedRange) ?? ""
                parent.onComposingChanged(marked)
                return
            }
            parent.onComposingChanged("")
            if let committed = field.text, !committed.isEmpty {
                field.text = ""
                parent.onCommitText(committed)
            }
        }

        func textFieldShouldReturn(_ textField: UITextField) -> Bool {
            if textField.markedTextRange == nil {
                if let committed = textField.text, !committed.isEmpty {
                    textField.text = ""
                    parent.onCommitText(committed)
                }
                parent.onComposingChanged("")
                parent.onPressKey("Enter")
            }
            return false
        }

        func textFieldDidBeginEditing(_ textField: UITextField) {
            if !parent.isFocused {
                DispatchQueue.main.async {
                    self.parent.isFocused = true
                }
            }
        }

        func textFieldDidEndEditing(_ textField: UITextField) {
            parent.onComposingChanged("")
            guard !suppressDidEnd else { return }
            if parent.isFocused {
                DispatchQueue.main.async {
                    self.parent.isFocused = false
                }
            }
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> RemoteDesktopDirectUITextField {
        let field = RemoteDesktopDirectUITextField(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
        field.autocorrectionType = .no
        field.autocapitalizationType = .none
        field.spellCheckingType = .no
        field.smartQuotesType = .no
        field.smartDashesType = .no
        field.smartInsertDeleteType = .no
        field.returnKeyType = .default
        field.tintColor = .clear
        field.textColor = .clear
        field.backgroundColor = .clear
        field.delegate = context.coordinator
        field.addTarget(context.coordinator, action: #selector(Coordinator.editingChanged(_:)), for: .editingChanged)
        field.onEmptyBackspace = {
            context.coordinator.parent.onBackspace()
        }
        return field
    }

    func updateUIView(_ uiView: RemoteDesktopDirectUITextField, context: Context) {
        context.coordinator.parent = self
        uiView.onEmptyBackspace = {
            context.coordinator.parent.onBackspace()
        }
        if isFocused && !uiView.isFirstResponder {
            DispatchQueue.main.async {
                if self.isFocused && uiView.window != nil && !uiView.isFirstResponder {
                    _ = uiView.becomeFirstResponder()
                }
            }
        } else if !isFocused && uiView.isFirstResponder {
            context.coordinator.suppressDidEnd = true
            uiView.resignFirstResponder()
            context.coordinator.suppressDidEnd = false
        }
    }
}

// MARK: - UIKit Video + Multi-Touch Gesture Canvas

private struct RemoteDesktopCanvasRepresentable: UIViewRepresentable {
    @ObservedObject var desktop: RemoteDesktopController
    let isMacHost: Bool
    let wheelModeLocked: Bool
    @Binding var zoomScale: CGFloat
    let resetZoomToken: Int

    func makeUIView(context: Context) -> RemoteDesktopCanvasUIView {
        let view = RemoteDesktopCanvasUIView()
        view.bind(controller: desktop, onZoomChanged: { nextZoom in
            if abs(zoomScale - nextZoom) > 0.01 {
                DispatchQueue.main.async {
                    zoomScale = nextZoom
                }
            }
        })
        return view
    }

    func updateUIView(_ uiView: RemoteDesktopCanvasUIView, context: Context) {
        uiView.syncState(
            controller: desktop,
            controlEnabled: desktop.controlEnabled,
            isMacHost: isMacHost,
            dragLocked: desktop.dragLocked,
            wheelModeLocked: wheelModeLocked,
            pointerMode: desktop.pointerMode,
            cursorNormX: desktop.localCursorNormX,
            cursorNormY: desktop.localCursorNormY,
            cursorShape: desktop.cursorState?.shape,
            cursorVisible: desktop.cursorState?.visible ?? true,
            videoSize: desktop.frameSize,
            resetZoomToken: resetZoomToken
        )
    }

    static func dismantleUIView(_ uiView: RemoteDesktopCanvasUIView, coordinator: ()) {
        uiView.unbind()
    }
}

private final class RemoteDesktopCanvasUIView: UIView, UIGestureRecognizerDelegate {
    private let contentContainer = UIView()
    private let imageLayer = CALayer()
    private let videoLayer = AVSampleBufferDisplayLayer()
    private let cursorView = RemoteDesktopCursorOverlayUIView()

    private weak var controller: RemoteDesktopController?
    private var onZoomChanged: ((CGFloat) -> Void)?

    private var controlEnabled = false
    private var isMacHost = true
    private var dragLocked = false
    private var wheelModeLocked = false
    private var pointerMode: RemoteDesktopPointerMode = .trackpad
    private var videoSize: CGSize = CGSize(width: 1920, height: 1080)
    private var cursorNormX: Double = 500
    private var cursorNormY: Double = 500
    private var cursorVisible = true
    private var appliedResetToken: Int = 0

    private var scale: CGFloat = 1.0
    private var translation: CGPoint = .zero
    private var pinchAnchorInContent: CGPoint = .zero
    private var isPinching = false

    private var lastPanPoint: CGPoint = .zero
    private var lastTwoFingerPoint: CGPoint = .zero
    private var lastSingleTapTime: TimeInterval = 0
    private var lastSingleTapLocation: CGPoint = .zero
    private var isDragging = false
    private var dragMode: RemoteDesktopPointerMode?

    private var longPressStartTime: TimeInterval = 0
    private var longPressStartPoint: CGPoint = .zero
    private var longPressLastPoint: CGPoint = .zero
    private var longPressDragging = false

    private var pendingScrollX: Double = 0
    private var pendingScrollY: Double = 0
    private var scrollFlingTask: Task<Void, Never>?

    override init(frame: CGRect) {
        super.init(frame: frame)
        clipsToBounds = true
        isMultipleTouchEnabled = true
        backgroundColor = .clear

        contentContainer.backgroundColor = .clear
        addSubview(contentContainer)

        imageLayer.contentsGravity = .resize
        imageLayer.magnificationFilter = .trilinear
        imageLayer.minificationFilter = .trilinear
        contentContainer.layer.addSublayer(imageLayer)

        videoLayer.videoGravity = .resize
        videoLayer.backgroundColor = UIColor.clear.cgColor
        videoLayer.isHidden = true
        contentContainer.layer.addSublayer(videoLayer)

        cursorView.isUserInteractionEnabled = false
        contentContainer.addSubview(cursorView)

        installGestures()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func bind(controller: RemoteDesktopController, onZoomChanged: @escaping (CGFloat) -> Void) {
        self.controller = controller
        self.onZoomChanged = onZoomChanged

        if let existingImage = controller.latestFrameImage {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            imageLayer.contents = existingImage
            CATransaction.commit()
        }
        if controller.frameSize.width > 0 && controller.frameSize.height > 0 {
            videoSize = controller.frameSize
        }

        controller.onFrameRendered = { [weak self] decoded in
            guard let self else { return }
            self.renderDecodedFrame(decoded)
        }
    }

    func unbind() {
        scrollFlingTask?.cancel()
        scrollFlingTask = nil
        controller?.onFrameRendered = nil
        controller = nil
        onZoomChanged = nil
        videoLayer.flushAndRemoveImage()
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        scrollFlingTask?.cancel()
        scrollFlingTask = nil
        super.touchesBegan(touches, with: event)
    }

    func syncState(
        controller: RemoteDesktopController,
        controlEnabled: Bool,
        isMacHost: Bool,
        dragLocked: Bool,
        wheelModeLocked: Bool,
        pointerMode: RemoteDesktopPointerMode,
        cursorNormX: Double,
        cursorNormY: Double,
        cursorShape: RemoteDesktopCursorShape?,
        cursorVisible: Bool,
        videoSize: CGSize,
        resetZoomToken: Int
    ) {
        if self.controller !== controller {
            bind(controller: controller, onZoomChanged: onZoomChanged ?? { _ in })
        }
        self.controlEnabled = controlEnabled
        self.isMacHost = isMacHost
        self.dragLocked = dragLocked
        self.wheelModeLocked = wheelModeLocked
        self.pointerMode = pointerMode
        self.cursorNormX = cursorNormX
        self.cursorNormY = cursorNormY
        self.cursorVisible = cursorVisible

        if videoSize.width > 0 && videoSize.height > 0 && self.videoSize != videoSize {
            self.videoSize = videoSize
            setNeedsLayout()
        }

        if resetZoomToken != appliedResetToken {
            appliedResetToken = resetZoomToken
            resetZoom(animated: true)
        }

        cursorView.shape = cursorShape ?? .arrow
        cursorView.dragging = dragLocked || isDragging || longPressDragging
        updateCursorOverlayPosition()
    }

    private func renderDecodedFrame(_ decoded: RemoteDesktopVideoDecoder.DecodedDesktopFrame) {
        let nextSize = CGSize(width: decoded.width, height: decoded.height)
        if nextSize.width > 0 && nextSize.height > 0 && videoSize != nextSize {
            videoSize = nextSize
            setNeedsLayout()
            layoutIfNeeded()
        }

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if decoded.codec == .h264, let sampleBuffer = decoded.displaySampleBuffer {
            imageLayer.contents = nil
            if videoLayer.status == .failed {
                videoLayer.flush()
            }
            if videoLayer.isReadyForMoreMediaData {
                videoLayer.enqueue(sampleBuffer)
                videoLayer.isHidden = false
            }
        } else {
            imageLayer.contents = decoded.cgImage
            if !videoLayer.isHidden {
                videoLayer.flushAndRemoveImage()
                videoLayer.isHidden = true
            }
        }
        CATransaction.commit()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        contentContainer.bounds = bounds
        contentContainer.center = CGPoint(x: bounds.midX, y: bounds.midY)
        let fitted = RemoteDesktopInputGeometry.fittedVideoRect(containerSize: bounds.size, videoSize: videoSize)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        imageLayer.frame = fitted
        videoLayer.frame = fitted
        CATransaction.commit()
        clampTranslation()
        applyViewportTransform()
        updateCursorOverlayPosition()
    }

    private var fittedRect: CGRect {
        RemoteDesktopInputGeometry.fittedVideoRect(containerSize: bounds.size, videoSize: videoSize)
    }

    private func updateCursorOverlayPosition() {
        let showCursor = controlEnabled && pointerMode == .trackpad && cursorVisible && bounds.width > 0 && bounds.height > 0
        cursorView.isHidden = !showCursor
        guard showCursor else { return }
        let rect = fittedRect
        guard rect.width > 0, rect.height > 0 else { return }
        let x = rect.minX + CGFloat(cursorNormX / 1000.0) * rect.width
        let y = rect.minY + CGFloat(cursorNormY / 1000.0) * rect.height
        let invScale = 1.0 / max(1.0, scale)
        cursorView.transform = .identity
        cursorView.frame = CGRect(x: x - 12, y: y - 12, width: 28, height: 28)
        cursorView.transform = CGAffineTransform(scaleX: invScale, y: invScale)
    }

    // MARK: - Zoom & Transform Math

    private func resetZoom(animated: Bool) {
        scale = 1.0
        translation = .zero
        let apply = {
            self.applyViewportTransform()
            self.updateCursorOverlayPosition()
        }
        if animated {
            UIView.animate(withDuration: 0.22, delay: 0, options: [.curveEaseOut, .beginFromCurrentState], animations: apply)
        } else {
            apply()
        }
        onZoomChanged?(1.0)
    }

    private func clampTranslation() {
        guard scale > 1.001 else {
            translation = .zero
            return
        }
        let maxOffsetX = max(0, (bounds.width * (scale - 1.0)) * 0.5)
        let maxOffsetY = max(0, (bounds.height * (scale - 1.0)) * 0.5)
        translation.x = min(maxOffsetX, max(-maxOffsetX, translation.x))
        translation.y = min(maxOffsetY, max(-maxOffsetY, translation.y))
    }

    private func applyViewportTransform() {
        let transform = CGAffineTransform(translationX: translation.x, y: translation.y)
            .scaledBy(x: scale, y: scale)
        contentContainer.transform = transform
    }

    private func viewPointToContentPoint(_ pointInSelf: CGPoint) -> CGPoint {
        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        let dx = (pointInSelf.x - center.x - translation.x) / max(1.0, scale)
        let dy = (pointInSelf.y - center.y - translation.y) / max(1.0, scale)
        return CGPoint(x: center.x + dx, y: center.y + dy)
    }

    // MARK: - Gestures

    private func installGestures() {
        let pinch = UIPinchGestureRecognizer(target: self, action: #selector(handlePinch(_:)))
        pinch.delegate = self
        addGestureRecognizer(pinch)

        let oneFingerPan = UIPanGestureRecognizer(target: self, action: #selector(handleOneFingerPan(_:)))
        oneFingerPan.minimumNumberOfTouches = 1
        oneFingerPan.maximumNumberOfTouches = 1
        oneFingerPan.delegate = self
        addGestureRecognizer(oneFingerPan)

        let twoFingerPan = UIPanGestureRecognizer(target: self, action: #selector(handleTwoFingerPan(_:)))
        twoFingerPan.minimumNumberOfTouches = 2
        twoFingerPan.maximumNumberOfTouches = 2
        twoFingerPan.delegate = self
        addGestureRecognizer(twoFingerPan)

        let singleTap = UITapGestureRecognizer(target: self, action: #selector(handleSingleTap(_:)))
        singleTap.numberOfTouchesRequired = 1
        singleTap.numberOfTapsRequired = 1
        addGestureRecognizer(singleTap)

        let twoFingerTap = UITapGestureRecognizer(target: self, action: #selector(handleTwoFingerTap(_:)))
        twoFingerTap.numberOfTouchesRequired = 2
        twoFingerTap.numberOfTapsRequired = 1
        addGestureRecognizer(twoFingerTap)

        let longPress = UILongPressGestureRecognizer(target: self, action: #selector(handleLongPress(_:)))
        longPress.minimumPressDuration = 0.26
        longPress.allowableMovement = 8
        longPress.numberOfTouchesRequired = 1
        addGestureRecognizer(longPress)
    }

    private var wheelGainY: Double {
        (isMacHost ? 36.0 : 120.0) / 18.0
    }

    private var wheelGainX: Double {
        (isMacHost ? 36.0 : -120.0) / 18.0
    }

    private func emitAccumulatedScroll(dxPts: CGFloat, dyPts: CGFloat, flushRemainder: Bool = false) {
        guard controlEnabled else { return }
        pendingScrollX += Double(dxPts) * wheelGainX
        pendingScrollY += Double(dyPts) * wheelGainY
        let sendX = Int(pendingScrollX.rounded())
        let sendY = Int(pendingScrollY.rounded())
        if sendX != 0 || sendY != 0 {
            pendingScrollX -= Double(sendX)
            pendingScrollY -= Double(sendY)
            controller?.sendTrackpadScroll(deltaX: Double(sendX), deltaY: Double(sendY))
        } else if flushRemainder {
            pendingScrollX = 0
            pendingScrollY = 0
        }
    }

    private func startScrollInertia(velocityPtsPerSec: CGPoint) {
        scrollFlingTask?.cancel()
        let speed = hypot(velocityPtsPerSec.x, velocityPtsPerSec.y)
        guard controlEnabled, speed >= 240 else { return }
        let gainX = wheelGainX
        let gainY = wheelGainY
        scrollFlingTask = Task { @MainActor [weak self] in
            var vx = Double(velocityPtsPerSec.x) * 0.016
            var vy = Double(velocityPtsPerSec.y) * 0.016
            var remX = 0.0
            var remY = 0.0
            while !Task.isCancelled, let self, self.controlEnabled, hypot(vx, vy) >= 0.9 {
                try? await Task.sleep(for: .milliseconds(16))
                guard !Task.isCancelled else { break }
                remX += vx * gainX
                remY += vy * gainY
                let sx = Int(remX.rounded())
                let sy = Int(remY.rounded())
                if sx != 0 || sy != 0 {
                    remX -= Double(sx)
                    remY -= Double(sy)
                    self.controller?.sendTrackpadScroll(deltaX: Double(sx), deltaY: Double(sy))
                }
                vx *= 0.88
                vy *= 0.88
            }
        }
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        if gestureRecognizer is UIPinchGestureRecognizer && otherGestureRecognizer is UIPanGestureRecognizer {
            return (otherGestureRecognizer as? UIPanGestureRecognizer)?.minimumNumberOfTouches == 2
        }
        if otherGestureRecognizer is UIPinchGestureRecognizer && gestureRecognizer is UIPanGestureRecognizer {
            return (gestureRecognizer as? UIPanGestureRecognizer)?.minimumNumberOfTouches == 2
        }
        return false
    }

    @objc private func handlePinch(_ recognizer: UIPinchGestureRecognizer) {
        switch recognizer.state {
        case .began:
            isPinching = true
            let centroid = recognizer.location(in: self)
            pinchAnchorInContent = viewPointToContentPoint(centroid)
        case .changed:
            let nextScale = min(5.0, max(1.0, scale * recognizer.scale))
            recognizer.scale = 1.0
            let centroid = recognizer.location(in: self)
            let center = CGPoint(x: bounds.midX, y: bounds.midY)
            scale = nextScale
            translation = CGPoint(
                x: centroid.x - center.x - (pinchAnchorInContent.x - center.x) * scale,
                y: centroid.y - center.y - (pinchAnchorInContent.y - center.y) * scale
            )
            clampTranslation()
            applyViewportTransform()
            updateCursorOverlayPosition()
            onZoomChanged?(scale)
        case .ended, .cancelled, .failed:
            isPinching = false
            if scale < 1.01 {
                resetZoom(animated: true)
            }
        default:
            break
        }
    }

    @objc private func handleOneFingerPan(_ recognizer: UIPanGestureRecognizer) {
        let loc = recognizer.location(in: self)
        if wheelModeLocked && controlEnabled {
            switch recognizer.state {
            case .began:
                scrollFlingTask?.cancel()
                pendingScrollX = 0
                pendingScrollY = 0
                lastPanPoint = loc
            case .changed:
                let dx = loc.x - lastPanPoint.x
                let dy = loc.y - lastPanPoint.y
                lastPanPoint = loc
                emitAccumulatedScroll(dxPts: dx, dyPts: dy)
            case .ended:
                emitAccumulatedScroll(dxPts: 0, dyPts: 0, flushRemainder: true)
                startScrollInertia(velocityPtsPerSec: recognizer.velocity(in: self))
            case .cancelled, .failed:
                pendingScrollX = 0
                pendingScrollY = 0
            default:
                break
            }
            return
        }

        switch recognizer.state {
        case .began:
            lastPanPoint = loc
            if controlEnabled && !dragLocked {
                switch pointerMode {
                case .trackpad:
                    let now = ProcessInfo.processInfo.systemUptime
                    let dist = hypot(loc.x - lastSingleTapLocation.x, loc.y - lastSingleTapLocation.y)
                    if (now - lastSingleTapTime) <= 0.38 && dist <= 36 {
                        isDragging = true
                        dragMode = .trackpad
                        lastSingleTapTime = 0
                        cursorView.dragging = true
                        controller?.sendMouseDragEvent(action: "down", button: "left")
                    }
                case .direct:
                    if scale <= 1.02 {
                        let contentPoint = viewPointToContentPoint(loc)
                        if let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) {
                            isDragging = true
                            dragMode = .direct
                            cursorView.dragging = true
                            controller?.sendMouseDragEvent(action: "down", button: "left", normX: norm.normX, normY: norm.normY)
                        }
                    }
                }
            }
        case .changed:
            let dx = loc.x - lastPanPoint.x
            let dy = loc.y - lastPanPoint.y
            lastPanPoint = loc

            if controlEnabled && pointerMode == .direct && (isDragging || dragLocked) {
                let contentPoint = viewPointToContentPoint(loc)
                if let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) {
                    controller?.sendMouseDragEvent(action: "move", button: "left", normX: norm.normX, normY: norm.normY)
                }
            } else if controlEnabled && pointerMode == .trackpad {
                let adjustedDelta = CGSize(width: dx / max(1.0, scale), height: dy / max(1.0, scale))
                controller?.sendTrackpadMove(viewDelta: adjustedDelta, videoRectSize: fittedRect.size)
                if let ctrl = controller {
                    cursorNormX = ctrl.localCursorNormX
                    cursorNormY = ctrl.localCursorNormY
                    updateCursorOverlayPosition()
                }
            } else if scale > 1.01 {
                translation.x += dx
                translation.y += dy
                clampTranslation()
                applyViewportTransform()
            }
        case .ended, .cancelled, .failed:
            if isDragging {
                let mode = dragMode
                isDragging = false
                dragMode = nil
                cursorView.dragging = dragLocked
                if mode == .direct {
                    let contentPoint = viewPointToContentPoint(loc)
                    if let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) {
                        controller?.sendMouseDragEvent(action: "up", button: "left", normX: norm.normX, normY: norm.normY)
                    } else {
                        controller?.sendMouseDragEvent(action: "up", button: "left")
                    }
                } else {
                    controller?.sendMouseDragEvent(action: "up", button: "left")
                }
            }
        default:
            break
        }
    }

    @objc private func handleTwoFingerPan(_ recognizer: UIPanGestureRecognizer) {
        let loc = recognizer.location(in: self)
        switch recognizer.state {
        case .began:
            scrollFlingTask?.cancel()
            pendingScrollX = 0
            pendingScrollY = 0
            lastTwoFingerPoint = loc
        case .changed:
            let dx = loc.x - lastTwoFingerPoint.x
            let dy = loc.y - lastTwoFingerPoint.y
            lastTwoFingerPoint = loc
            guard !isPinching else { return }
            if controlEnabled {
                emitAccumulatedScroll(dxPts: dx, dyPts: dy)
            } else if scale > 1.01 {
                translation.x += dx
                translation.y += dy
                clampTranslation()
                applyViewportTransform()
            }
        case .ended:
            guard !isPinching, controlEnabled else { return }
            emitAccumulatedScroll(dxPts: 0, dyPts: 0, flushRemainder: true)
            startScrollInertia(velocityPtsPerSec: recognizer.velocity(in: self))
        case .cancelled, .failed:
            pendingScrollX = 0
            pendingScrollY = 0
        default:
            break
        }
    }

    @objc private func handleSingleTap(_ recognizer: UITapGestureRecognizer) {
        guard recognizer.state == .ended, controlEnabled else { return }
        if dragLocked {
            OrbisHaptics.selectionChanged()
            lastSingleTapTime = 0
            controller?.setDragLocked(false)
            return
        }
        let loc = recognizer.location(in: self)
        let now = ProcessInfo.processInfo.systemUptime
        let dist = hypot(loc.x - lastSingleTapLocation.x, loc.y - lastSingleTapLocation.y)
        let isDouble = (now - lastSingleTapTime) <= 0.34 && dist <= 32
        lastSingleTapTime = isDouble ? 0 : now
        lastSingleTapLocation = loc

        switch pointerMode {
        case .trackpad:
            controller?.sendTrackpadClick(button: "left", doubleClick: isDouble)
        case .direct:
            let contentPoint = viewPointToContentPoint(loc)
            guard let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) else { return }
            controller?.sendDirectTap(normX: norm.normX, normY: norm.normY, button: "left", doubleClick: isDouble)
        }
    }

    @objc private func handleTwoFingerTap(_ recognizer: UITapGestureRecognizer) {
        guard recognizer.state == .ended, controlEnabled else { return }
        OrbisHaptics.selectionChanged()
        switch pointerMode {
        case .trackpad:
            controller?.sendTrackpadClick(button: "right")
        case .direct:
            let contentPoint = viewPointToContentPoint(recognizer.location(in: self))
            guard let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) else { return }
            controller?.sendDirectTap(normX: norm.normX, normY: norm.normY, button: "right")
        }
    }

    @objc private func handleLongPress(_ recognizer: UILongPressGestureRecognizer) {
        guard controlEnabled, !wheelModeLocked else { return }
        let loc = recognizer.location(in: self)
        switch recognizer.state {
        case .began:
            longPressStartTime = ProcessInfo.processInfo.systemUptime
            longPressStartPoint = loc
            longPressLastPoint = loc
            longPressDragging = false
            OrbisHaptics.selectionChanged()
        case .changed:
            let totalMove = hypot(loc.x - longPressStartPoint.x, loc.y - longPressStartPoint.y)
            if !longPressDragging && totalMove >= 4.5 {
                longPressDragging = true
                cursorView.dragging = true
                if !dragLocked {
                    switch pointerMode {
                    case .trackpad:
                        controller?.sendMouseDragEvent(action: "down", button: "left")
                    case .direct:
                        let contentPoint = viewPointToContentPoint(longPressStartPoint)
                        if let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) {
                            controller?.sendMouseDragEvent(action: "down", button: "left", normX: norm.normX, normY: norm.normY)
                        }
                    }
                }
            }
            if longPressDragging {
                let dx = loc.x - longPressLastPoint.x
                let dy = loc.y - longPressLastPoint.y
                longPressLastPoint = loc
                switch pointerMode {
                case .trackpad:
                    let adjustedDelta = CGSize(width: dx / max(1.0, scale), height: dy / max(1.0, scale))
                    controller?.sendTrackpadMove(viewDelta: adjustedDelta, videoRectSize: fittedRect.size)
                    if let ctrl = controller {
                        cursorNormX = ctrl.localCursorNormX
                        cursorNormY = ctrl.localCursorNormY
                        updateCursorOverlayPosition()
                    }
                case .direct:
                    let contentPoint = viewPointToContentPoint(loc)
                    if let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) {
                        controller?.sendMouseDragEvent(action: "move", button: "left", normX: norm.normX, normY: norm.normY)
                    }
                }
            }
        case .ended, .cancelled, .failed:
            if longPressDragging {
                longPressDragging = false
                cursorView.dragging = dragLocked
                if !dragLocked {
                    if pointerMode == .direct {
                        let contentPoint = viewPointToContentPoint(loc)
                        if let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) {
                            controller?.sendMouseDragEvent(action: "up", button: "left", normX: norm.normX, normY: norm.normY)
                        } else {
                            controller?.sendMouseDragEvent(action: "up", button: "left")
                        }
                    } else {
                        controller?.sendMouseDragEvent(action: "up", button: "left")
                    }
                }
            } else if recognizer.state == .ended {
                let heldSeconds = ProcessInfo.processInfo.systemUptime - longPressStartTime
                let button = heldSeconds >= 0.48 ? "right" : "left"
                if button == "right" {
                    OrbisHaptics.commit()
                }
                switch pointerMode {
                case .trackpad:
                    controller?.sendTrackpadClick(button: button)
                case .direct:
                    let contentPoint = viewPointToContentPoint(loc)
                    guard let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) else { return }
                    controller?.sendDirectTap(normX: norm.normX, normY: norm.normY, button: button)
                }
            }
        default:
            break
        }
    }
}

// MARK: - Crisp Local Vector Cursor Overlay

private final class RemoteDesktopCursorOverlayUIView: UIView {
    var shape: RemoteDesktopCursorShape = .arrow {
        didSet {
            if oldValue != shape {
                setNeedsDisplay()
            }
        }
    }

    var dragging: Bool = false {
        didSet {
            if oldValue != dragging {
                setNeedsDisplay()
            }
        }
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
        contentMode = .redraw
        layer.shadowColor = UIColor.black.cgColor
        layer.shadowOpacity = 0.42
        layer.shadowRadius = 2.0
        layer.shadowOffset = CGSize(width: 0, height: 1)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func draw(_ rect: CGRect) {
        guard let ctx = UIGraphicsGetCurrentContext() else { return }
        let hotspot = CGPoint(x: 12, y: 12)
        if dragging {
            let dragRing = UIBezierPath(ovalIn: CGRect(x: hotspot.x - 9, y: hotspot.y - 8, width: 22, height: 22))
            UIColor(red: 0.23, green: 0.51, blue: 0.96, alpha: 0.34).setFill()
            dragRing.fill()
            UIColor(red: 0.38, green: 0.65, blue: 0.98, alpha: 0.85).setStroke()
            dragRing.lineWidth = 1.4
            dragRing.stroke()
        }

        switch shape {
        case .ibeam:
            let path = UIBezierPath()
            path.move(to: CGPoint(x: hotspot.x - 3.5, y: hotspot.y - 7))
            path.addLine(to: CGPoint(x: hotspot.x + 3.5, y: hotspot.y - 7))
            path.move(to: CGPoint(x: hotspot.x, y: hotspot.y - 7))
            path.addLine(to: CGPoint(x: hotspot.x, y: hotspot.y + 7))
            path.move(to: CGPoint(x: hotspot.x - 3.5, y: hotspot.y + 7))
            path.addLine(to: CGPoint(x: hotspot.x + 3.5, y: hotspot.y + 7))
            ctx.setLineCap(.round)
            UIColor.white.setStroke()
            path.lineWidth = 3.2
            path.stroke()
            UIColor(white: 0.08, alpha: 1).setStroke()
            path.lineWidth = 1.6
            path.stroke()

        case .crosshair:
            let path = UIBezierPath()
            path.move(to: CGPoint(x: hotspot.x - 7, y: hotspot.y))
            path.addLine(to: CGPoint(x: hotspot.x + 7, y: hotspot.y))
            path.move(to: CGPoint(x: hotspot.x, y: hotspot.y - 7))
            path.addLine(to: CGPoint(x: hotspot.x, y: hotspot.y + 7))
            UIColor.white.setStroke()
            path.lineWidth = 3.0
            path.stroke()
            UIColor(white: 0.08, alpha: 1).setStroke()
            path.lineWidth = 1.4
            path.stroke()

        case .resizeEW:
            let path = UIBezierPath()
            path.move(to: CGPoint(x: hotspot.x - 7, y: hotspot.y))
            path.addLine(to: CGPoint(x: hotspot.x + 7, y: hotspot.y))
            path.move(to: CGPoint(x: hotspot.x - 4, y: hotspot.y - 3))
            path.addLine(to: CGPoint(x: hotspot.x - 7, y: hotspot.y))
            path.addLine(to: CGPoint(x: hotspot.x - 4, y: hotspot.y + 3))
            path.move(to: CGPoint(x: hotspot.x + 4, y: hotspot.y - 3))
            path.addLine(to: CGPoint(x: hotspot.x + 7, y: hotspot.y))
            path.addLine(to: CGPoint(x: hotspot.x + 4, y: hotspot.y + 3))
            UIColor.white.setStroke()
            path.lineWidth = 3.0
            path.stroke()
            UIColor(white: 0.08, alpha: 1).setStroke()
            path.lineWidth = 1.5
            path.stroke()

        case .resizeNS:
            let path = UIBezierPath()
            path.move(to: CGPoint(x: hotspot.x, y: hotspot.y - 7))
            path.addLine(to: CGPoint(x: hotspot.x, y: hotspot.y + 7))
            path.move(to: CGPoint(x: hotspot.x - 3, y: hotspot.y - 4))
            path.addLine(to: CGPoint(x: hotspot.x, y: hotspot.y - 7))
            path.addLine(to: CGPoint(x: hotspot.x + 3, y: hotspot.y - 4))
            path.move(to: CGPoint(x: hotspot.x - 3, y: hotspot.y + 4))
            path.addLine(to: CGPoint(x: hotspot.x, y: hotspot.y + 7))
            path.addLine(to: CGPoint(x: hotspot.x + 3, y: hotspot.y + 4))
            UIColor.white.setStroke()
            path.lineWidth = 3.0
            path.stroke()
            UIColor(white: 0.08, alpha: 1).setStroke()
            path.lineWidth = 1.5
            path.stroke()

        case .pointing:
            let ring = UIBezierPath(ovalIn: CGRect(x: hotspot.x - 5, y: hotspot.y - 5, width: 10, height: 10))
            UIColor(white: 0.08, alpha: 0.88).setFill()
            ring.fill()
            UIColor.white.setStroke()
            ring.lineWidth = 2.0
            ring.stroke()

        case .arrow, .busy:
            let arrow = UIBezierPath()
            arrow.move(to: hotspot)
            arrow.addLine(to: CGPoint(x: hotspot.x, y: hotspot.y + 13.5))
            arrow.addLine(to: CGPoint(x: hotspot.x + 3.4, y: hotspot.y + 10.2))
            arrow.addLine(to: CGPoint(x: hotspot.x + 5.8, y: hotspot.y + 15.2))
            arrow.addLine(to: CGPoint(x: hotspot.x + 7.9, y: hotspot.y + 14.2))
            arrow.addLine(to: CGPoint(x: hotspot.x + 5.5, y: hotspot.y + 9.2))
            arrow.addLine(to: CGPoint(x: hotspot.x + 9.8, y: hotspot.y + 9.2))
            arrow.close()

            UIColor(white: 0.08, alpha: 0.96).setFill()
            arrow.fill()
            UIColor.white.setStroke()
            arrow.lineJoinStyle = .round
            arrow.lineWidth = 1.5
            arrow.stroke()
        }
    }
}
#endif
