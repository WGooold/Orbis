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
    @State private var keyboardBarVisible: Bool
    @State private var fullscreenKeysVisible: Bool
    @State private var unicodeTextDraft = ""
    @State private var immersiveRequested: Bool
    @State private var hudVisible: Bool
    @State private var hudAutoHideTask: Task<Void, Never>?
    @State private var settingsSheetOpen: Bool
    @State private var gestureGuideVisible: Bool
    @FocusState private var unicodeInputFocused: Bool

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
        _keyboardBarVisible = State(initialValue: initialKeysVisible)
        _fullscreenKeysVisible = State(initialValue: initialKeysVisible)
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
                    fullscreenKeysVisible = false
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
                unicodeInputFocused = false
                keyboardBarVisible = false
                desktop.stopSession()
            }
        }
        .onDisappear {
            hudAutoHideTask?.cancel()
            unicodeInputFocused = false
            restoreOrientationPreference()
            if !previewMode {
                desktop.stopSession()
            }
        }
    }

    private func leavePage() {
        hudAutoHideTask?.cancel()
        unicodeInputFocused = false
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
        } else {
            immersiveRequested = true
            hudVisible = true
            requestOrientation(.landscapeRight)
            scheduleHudAutoHide()
        }
    }

    private func requestOrientation(_ mask: UIInterfaceOrientationMask) {
        guard let windowScene = UIApplication.shared.connectedScenes.first as? UIWindowScene else { return }
        windowScene.requestGeometryUpdate(.iOS(interfaceOrientations: mask)) { _ in }
    }

    private func restoreOrientationPreference() {
        requestOrientation(.allButUpsideDown)
    }

    private func scheduleHudAutoHide() {
        hudAutoHideTask?.cancel()
        guard !previewMode else { return }
        hudAutoHideTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(4.5))
            guard !Task.isCancelled, !keyboardBarVisible, !fullscreenKeysVisible, !settingsSheetOpen, !gestureGuideVisible else { return }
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

                if desktop.controlEnabled && (keyboardBarVisible || fullscreenKeysVisible) {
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
                        unicodeInputFocused = false
                        keyboardBarVisible = false
                        fullscreenKeysVisible = false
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
                        desktop.setPointerMode(desktop.pointerMode == .trackpad ? .direct : .trackpad)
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
                        symbol: "keyboard",
                        label: L10n.tr("键盘"),
                        active: keyboardBarVisible || fullscreenKeysVisible,
                        darkHud: darkHud,
                        id: "remote-desktop-hud-keyboard"
                    ) {
                        OrbisHaptics.selectionChanged()
                        if keyboardBarVisible || fullscreenKeysVisible {
                            keyboardBarVisible = false
                            fullscreenKeysVisible = false
                            unicodeInputFocused = false
                        } else {
                            fullscreenKeysVisible = true
                            keyboardBarVisible = true
                            unicodeInputFocused = true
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
        VStack(spacing: 8) {
            if keyboardBarVisible {
                HStack(spacing: 8) {
                    TextField(
                        "",
                        text: $unicodeTextDraft,
                        prompt: Text(L10n.tr("输入文字发送到电脑…")).foregroundColor(darkHud.secondary)
                    )
                        .font(.orbisBody())
                        .foregroundStyle(darkHud.text)
                        .tint(darkHud.accent)
                        .focused($unicodeInputFocused)
                        .submitLabel(.send)
                        .onSubmit { submitUnicodeText() }
                        .padding(.horizontal, 12)
                        .frame(minHeight: 44)
                        .background(darkHud.lift.opacity(0.78), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .environment(\.colorScheme, .dark)
                        .accessibilityIdentifier("remote-desktop-text-input")

                    Button(L10n.tr("发送")) { submitUnicodeText() }
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(unicodeTextDraft.isEmpty ? darkHud.faint : darkHud.onAccent)
                        .padding(.horizontal, 14)
                        .frame(minHeight: 44)
                        .background(unicodeTextDraft.isEmpty ? darkHud.lift.opacity(0.78) : darkHud.accent, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .disabled(unicodeTextDraft.isEmpty)
                        .accessibilityIdentifier("remote-desktop-text-send")
                }
            }

            keycapScrollStrip(palette: palette, darkGlass: true)
        }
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
                unicodeInputFocused = false
                keyboardBarVisible = false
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
        HStack(spacing: 4) {
            HStack(spacing: 2) {
                ForEach(RemoteDesktopPointerMode.allCases, id: \.rawValue) { mode in
                    let selected = desktop.pointerMode == mode
                    Button {
                        guard !selected else { return }
                        OrbisHaptics.selectionChanged()
                        desktop.setPointerMode(mode)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: mode == .trackpad ? "rectangle.and.hand.point.up.left" : "hand.tap")
                                .font(.system(size: 12, weight: .semibold))
                            Text(mode.localizedTitle)
                                .font(.orbisCaption(.semibold))
                        }
                        .foregroundStyle(selected ? darkHud.onAccent : darkHud.secondary)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 32)
                        .background(selected ? darkHud.accent : Color.clear, in: Capsule())
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .accessibilityIdentifier("remote-desktop-mode-\(mode.rawValue)")
                }
            }
            .padding(.horizontal, 4)
            .frame(height: 38)
            .background(darkHud.base.opacity(0.88), in: Capsule())
            .overlay(Capsule().strokeBorder(darkHud.outline.opacity(0.85), lineWidth: 0.75))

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
            gestureGuideRow(symbol: "hand.tap", text: L10n.tr("双击拖动可拖拽窗口或选中文本"), darkHud: darkHud)
            gestureGuideRow(symbol: "arrow.up.and.down", text: L10n.tr("双指滑动滚轮，捏合缩放画面"), darkHud: darkHud)
            gestureGuideRow(symbol: "computermouse", text: L10n.tr("双指轻点或长按触发右键"), darkHud: darkHud)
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
            if keyboardBarVisible {
                HStack(spacing: 8) {
                    TextField(L10n.tr("输入文字发送到电脑…"), text: $unicodeTextDraft)
                        .font(.orbisBody())
                        .foregroundStyle(palette.text)
                        .focused($unicodeInputFocused)
                        .submitLabel(.send)
                        .onSubmit { submitUnicodeText() }
                        .padding(.horizontal, 12)
                        .frame(minHeight: 44)
                        .orbisField(focused: unicodeInputFocused, radius: 10)
                        .accessibilityIdentifier("remote-desktop-text-input")

                    Button {
                        submitUnicodeText()
                    } label: {
                        Text(L10n.tr("发送"))
                            .font(.orbisLabel(.semibold))
                            .foregroundStyle(unicodeTextDraft.isEmpty ? palette.faint : palette.accent)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(NeuButtonStyle(radius: 10))
                    .disabled(unicodeTextDraft.isEmpty)
                    .accessibilityIdentifier("remote-desktop-text-send")
                }
            }

            HStack(spacing: 8) {
                Button {
                    OrbisHaptics.selectionChanged()
                    keyboardBarVisible.toggle()
                    unicodeInputFocused = keyboardBarVisible
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: keyboardBarVisible ? "keyboard.chevron.compact.down" : "keyboard")
                            .font(.system(size: 14, weight: .semibold))
                        Text(L10n.tr("键盘"))
                            .font(.orbisCaption(.semibold))
                    }
                    .foregroundStyle(keyboardBarVisible ? palette.accent : palette.text)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(NeuButtonStyle(selected: keyboardBarVisible, radius: 8))
                .accessibilityAddTraits(keyboardBarVisible ? .isSelected : [])
                .accessibilityIdentifier("remote-desktop-keyboard-toggle")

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
                .buttonStyle(NeuButtonStyle(radius: 8))
                .accessibilityIdentifier("remote-desktop-right-click")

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

                Spacer(minLength: 0)

                if let feedback = desktop.clipboardFeedback, !feedback.isEmpty {
                    Text(feedback)
                        .font(.orbisCaption())
                        .foregroundStyle(palette.accent)
                        .lineLimit(1)
                } else {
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
                    .buttonStyle(NeuButtonStyle(radius: 8))
                    .accessibilityIdentifier("remote-desktop-landscape-button")
                }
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

    private func submitUnicodeText() {
        guard !unicodeTextDraft.isEmpty else { return }
        let payload = unicodeTextDraft
        unicodeTextDraft = ""
        desktop.sendText(payload)
    }
}

// MARK: - UIKit Video + Multi-Touch Gesture Canvas

private struct RemoteDesktopCanvasRepresentable: UIViewRepresentable {
    @ObservedObject var desktop: RemoteDesktopController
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
        controller?.onFrameRendered = nil
        controller = nil
        onZoomChanged = nil
        videoLayer.flushAndRemoveImage()
    }

    func syncState(
        controller: RemoteDesktopController,
        controlEnabled: Bool,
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
        longPress.minimumPressDuration = 0.42
        longPress.numberOfTouchesRequired = 1
        addGestureRecognizer(longPress)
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
        switch recognizer.state {
        case .began:
            lastPanPoint = loc
            if controlEnabled {
                switch pointerMode {
                case .trackpad:
                    let now = ProcessInfo.processInfo.systemUptime
                    let dist = hypot(loc.x - lastSingleTapLocation.x, loc.y - lastSingleTapLocation.y)
                    if (now - lastSingleTapTime) <= 0.30 && dist <= 28 {
                        isDragging = true
                        dragMode = .trackpad
                        lastSingleTapTime = 0
                        controller?.sendMouseDragEvent(action: "down", button: "left")
                    }
                case .direct:
                    let contentPoint = viewPointToContentPoint(loc)
                    if let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) {
                        isDragging = true
                        dragMode = .direct
                        controller?.sendMouseDragEvent(action: "down", button: "left", normX: norm.normX, normY: norm.normY)
                    }
                }
            }
        case .changed:
            let dx = loc.x - lastPanPoint.x
            let dy = loc.y - lastPanPoint.y
            lastPanPoint = loc

            if isDragging, dragMode == .direct, controlEnabled {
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
                    if isDragging && dragMode == .trackpad {
                        controller?.sendMouseDragEvent(action: "move", button: "left", normX: ctrl.localCursorNormX, normY: ctrl.localCursorNormY)
                    }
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
            lastTwoFingerPoint = loc
        case .changed:
            let dx = loc.x - lastTwoFingerPoint.x
            let dy = loc.y - lastTwoFingerPoint.y
            lastTwoFingerPoint = loc
            guard !isPinching else { return }
            if controlEnabled {
                controller?.sendTrackpadScroll(deltaX: Double(dx) * 2.2, deltaY: Double(dy) * 2.2)
            } else if scale > 1.01 {
                translation.x += dx
                translation.y += dy
                clampTranslation()
                applyViewportTransform()
            }
        default:
            break
        }
    }

    @objc private func handleSingleTap(_ recognizer: UITapGestureRecognizer) {
        guard recognizer.state == .ended, controlEnabled else { return }
        let loc = recognizer.location(in: self)
        let now = ProcessInfo.processInfo.systemUptime
        let dist = hypot(loc.x - lastSingleTapLocation.x, loc.y - lastSingleTapLocation.y)
        let isDouble = (now - lastSingleTapTime) <= 0.27 && dist <= 22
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
        guard recognizer.state == .began, controlEnabled else { return }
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
