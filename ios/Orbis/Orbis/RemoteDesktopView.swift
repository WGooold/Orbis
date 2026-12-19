#if canImport(UIKit)
import SwiftUI
import UIKit
import AVFoundation

struct RemoteDesktopView: View {
    @EnvironmentObject private var store: OrbisStore
    var body: some View {
        RemoteDesktopSessionContent(store: store, desktop: store.remoteDesktop, onBack: onBack)
    }
    let onBack: () -> Void
}

private struct RemoteDesktopSessionContent: View {
    @ObservedObject var store: OrbisStore
    @ObservedObject var desktop: RemoteDesktopController
    let onBack: () -> Void

    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @Environment(\.scenePhase) private var scenePhase

    @State private var zoomScale: CGFloat = 1.0
    @State private var resetZoomToken: Int = 0
    @State private var keyboardBarVisible = false
    @State private var unicodeTextDraft = ""
    @FocusState private var unicodeInputFocused: Bool

    private var connected: Bool { store.connection == .secured }
    private var platform: String { desktop.stateSnapshot?.platform ?? "darwin" }

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)

        VStack(spacing: 0) {
            headerBar(palette: palette)

            if let err = desktop.statusError, !err.isEmpty {
                statusNoticeBar(text: err, palette: palette)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
            }

            canvasArea(palette: palette)
                .padding(.horizontal, 12)
                .padding(.bottom, desktop.controlEnabled ? 8 : 12)

            if desktop.controlEnabled && connected && store.supportsRemoteDesktop {
                controlDock(palette: palette)
                    .padding(.horizontal, 12)
                    .padding(.bottom, 10)
            }
        }
        .background(palette.base.ignoresSafeArea())
        .accessibilityIdentifier("remote-desktop-view")
        .orbisTaskAfterArrival(id: "\(store.selectedHostId ?? "")|\(connected)|\(store.supportsRemoteDesktop)|\(scenePhase == .active)") {
            guard connected, store.supportsRemoteDesktop, scenePhase == .active else { return }
            desktop.readState()
            if desktop.activeSessionId == nil {
                _ = desktop.startSession()
            }
        }
        .onChange(of: scenePhase) { _, nextPhase in
            if nextPhase != .active {
                unicodeInputFocused = false
                keyboardBarVisible = false
                desktop.stopSession()
            }
        }
        .onDisappear {
            unicodeInputFocused = false
            desktop.stopSession()
        }
    }

    private func leavePage() {
        unicodeInputFocused = false
        desktop.stopSession()
        onBack()
    }

    // MARK: - Header

    @ViewBuilder
    private func headerBar(palette: OrbisPalette) -> some View {
        HStack(spacing: 8) {
            OrbisIconButton(symbol: "arrow.left", label: L10n.tr("返回"), action: leavePage)
                .accessibilityIdentifier("remote-desktop-back")

            if let displays = desktop.stateSnapshot?.displays, displays.count > 1 {
                displayMenuPill(displays: displays, palette: palette)
            }

            transportBadgePill(palette: palette)

            Spacer(minLength: 4)

            controlLatchPill(palette: palette)

            qualityMenuPill(palette: palette)
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 56)
    }

    @ViewBuilder
    private func displayMenuPill(displays: [RemoteDesktopDisplay], palette: OrbisPalette) -> some View {
        let currentIndex = displays.firstIndex(where: { $0.id == desktop.activeDisplay?.id }).map { $0 + 1 } ?? 1
        Menu {
            ForEach(Array(displays.enumerated()), id: \.element.id) { index, disp in
                Button {
                    OrbisHaptics.selectionChanged()
                    desktop.selectDisplay(disp.id)
                } label: {
                    let label = "\(index + 1) · \(disp.name) (\(disp.width)×\(disp.height))"
                    if disp.id == desktop.activeDisplay?.id {
                        Label(label, systemImage: "checkmark")
                    } else {
                        Text(label)
                    }
                }
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "display.2")
                    .font(.system(size: 13, weight: .semibold))
                Text("\(currentIndex)")
                    .font(.orbisCaption(.semibold))
            }
            .foregroundStyle(palette.text)
            .padding(.horizontal, 10)
            .frame(minHeight: 38)
            .neuSurface(inset: false, radius: 14)
        }
        .accessibilityLabel(L10n.tr("切换显示器"))
        .accessibilityIdentifier("remote-desktop-display-switcher")
    }

    @ViewBuilder
    private func transportBadgePill(palette: OrbisPalette) -> some View {
        let label = desktop.transportBadge(activePath: store.activePath)
        let isFastPath = desktop.udpDirectActive || desktop.stateSnapshot?.transportMode == .udpP2P || store.activePath == "lan"
        HStack(spacing: 5) {
            Circle()
                .fill(!connected ? palette.faint : (desktop.isStreaming ? (isFastPath ? palette.success : palette.accent) : palette.warning))
                .frame(width: 6, height: 6)
            Text(label)
                .font(.orbisCaption(.semibold, mono: true))
                .foregroundStyle(palette.secondary)
                .lineLimit(1)
        }
        .padding(.horizontal, 10)
        .frame(minHeight: 34)
        .neuSurface(inset: true, radius: 12, intensity: 0.4)
        .accessibilityIdentifier("remote-desktop-transport-pill")
    }

    @ViewBuilder
    private func controlLatchPill(palette: OrbisPalette) -> some View {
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
            .padding(.horizontal, 12)
            .frame(minHeight: 40)
        }
        .buttonStyle(NeuButtonStyle(selected: active, radius: 14))
        .disabled(!connected || !store.supportsRemoteDesktop || desktop.stateSnapshot?.policy.enabled == false)
        .accessibilityIdentifier("remote-desktop-control-latch")
    }

    @ViewBuilder
    private func qualityMenuPill(palette: OrbisPalette) -> some View {
        Menu {
            ForEach(RemoteDesktopQualityPreset.allCases, id: \.rawValue) { preset in
                Button {
                    OrbisHaptics.selectionChanged()
                    desktop.setQuality(preset)
                } label: {
                    if desktop.quality == preset {
                        Label(preset.localizedTitle, systemImage: "checkmark")
                    } else {
                        Text(preset.localizedTitle)
                    }
                }
            }
        } label: {
            Text(desktop.quality.localizedTitle)
                .font(.orbisLabel(.semibold))
                .foregroundStyle(palette.text)
                .lineLimit(1)
                .padding(.horizontal, 11)
                .frame(minHeight: 40)
                .neuSurface(inset: false, radius: 14)
        }
        .disabled(!connected || !store.supportsRemoteDesktop)
        .accessibilityLabel(L10n.tr("画质"))
        .accessibilityIdentifier("remote-desktop-quality-menu")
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
            if connected && store.supportsRemoteDesktop && desktop.activeSessionId == nil && desktop.stateSnapshot?.policy.enabled != false {
                Button(L10n.tr("重新连接")) {
                    _ = desktop.startSession()
                }
                .font(.orbisCaption(.semibold))
                .foregroundStyle(palette.accent)
                .frame(minHeight: 36)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .neuSurface(inset: true, radius: 14, intensity: 0.4)
    }

    // MARK: - Interactive Canvas

    @ViewBuilder
    private func canvasArea(palette: OrbisPalette) -> some View {
        ZStack {
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .fill(Color(hex: palette.dark ? 0x14171D : 0x1C212B))

            if !connected {
                OrbisEmptyState(symbol: "desktopcomputer", title: L10n.tr("电脑尚未连接"))
            } else if !store.supportsRemoteDesktop {
                OrbisEmptyState(symbol: "desktopcomputer.trianglebadge.exclamationmark", title: L10n.tr("电脑端暂不支持远程桌面"))
            } else if desktop.stateSnapshot?.policy.enabled == false {
                OrbisEmptyState(symbol: "lock.display", title: L10n.tr("电脑端未开启远程桌面"))
            } else {
                RemoteDesktopCanvasRepresentable(
                    desktop: desktop,
                    zoomScale: $zoomScale,
                    resetZoomToken: resetZoomToken
                )
                .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                .padding(2)

                if !desktop.hasReceivedFrame {
                    VStack(spacing: 12) {
                        if desktop.isStarting {
                            ProgressView()
                                .tint(.white.opacity(0.85))
                            Text(L10n.tr("正在连接远程桌面…"))
                                .font(.orbisLabel())
                                .foregroundStyle(.white.opacity(0.82))
                        } else if desktop.activeSessionId == nil {
                            OrbisTextButton(title: L10n.tr("重新连接"), symbol: "arrow.clockwise") {
                                _ = desktop.startSession()
                            }
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .strokeBorder(palette.outline.opacity(0.65), lineWidth: 1)
        }
        .overlay(alignment: .bottomTrailing) {
            canvasFloatingControls(palette: palette)
                .padding(10)
        }
        .orbisContentOwnsHorizontalDrag(true)
        .accessibilityIdentifier("remote-desktop-canvas")
    }

    @ViewBuilder
    private func canvasFloatingControls(palette: OrbisPalette) -> some View {
        HStack(spacing: 8) {
            if zoomScale > 1.02 {
                Button {
                    OrbisHaptics.selectionChanged()
                    resetZoomToken += 1
                } label: {
                    Text(String(format: "%.1fx", locale: Locale(identifier: "en_US_POSIX"), Double(zoomScale)))
                        .font(.orbisCaption(.semibold, mono: true))
                        .foregroundStyle(palette.accent)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 34)
                }
                .buttonStyle(NeuButtonStyle(selected: false, radius: 12))
                .accessibilityLabel(L10n.tr("重置缩放"))
                .accessibilityIdentifier("remote-desktop-zoom-reset")
            }

            if desktop.controlEnabled && connected && store.supportsRemoteDesktop {
                HStack(spacing: 4) {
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
                            .foregroundStyle(selected ? palette.accent : palette.secondary)
                            .padding(.horizontal, 10)
                            .frame(minHeight: 34)
                            .neuSurface(inset: selected, radius: 10, intensity: selected ? 0.5 : 0)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("remote-desktop-mode-\(mode.rawValue)")
                    }
                }
                .padding(3)
                .neuSurface(inset: false, radius: 13)
            }
        }
    }

    // MARK: - Compact Control Dock

    @ViewBuilder
    private func controlDock(palette: OrbisPalette) -> some View {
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
                        .frame(minHeight: 42)
                        .orbisField(focused: unicodeInputFocused, radius: 13)
                        .accessibilityIdentifier("remote-desktop-text-input")

                    Button {
                        submitUnicodeText()
                    } label: {
                        Text(L10n.tr("发送"))
                            .font(.orbisLabel(.semibold))
                            .foregroundStyle(unicodeTextDraft.isEmpty ? palette.faint : palette.accent)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 42)
                    }
                    .buttonStyle(NeuButtonStyle(radius: 13))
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
                        Text(L10n.tr("输入"))
                            .font(.orbisCaption(.semibold))
                    }
                    .foregroundStyle(keyboardBarVisible ? palette.accent : palette.text)
                    .padding(.horizontal, 11)
                    .frame(minHeight: 38)
                }
                .buttonStyle(NeuButtonStyle(selected: keyboardBarVisible, radius: 12))
                .accessibilityIdentifier("remote-desktop-keyboard-toggle")

                Button {
                    OrbisHaptics.selectionChanged()
                    _ = desktop.readHostClipboard()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.down.doc")
                            .font(.system(size: 13, weight: .semibold))
                        Text(L10n.tr("读剪贴板"))
                            .font(.orbisCaption(.semibold))
                    }
                    .foregroundStyle(palette.text)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 38)
                }
                .buttonStyle(NeuButtonStyle(radius: 12))
                .disabled(desktop.clipboardBusy)
                .accessibilityIdentifier("remote-desktop-clipboard-read")

                Button {
                    OrbisHaptics.selectionChanged()
                    _ = desktop.writeHostClipboardFromSystem()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.up.doc")
                            .font(.system(size: 13, weight: .semibold))
                        Text(L10n.tr("写剪贴板"))
                            .font(.orbisCaption(.semibold))
                    }
                    .foregroundStyle(palette.text)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 38)
                }
                .buttonStyle(NeuButtonStyle(radius: 12))
                .disabled(desktop.clipboardBusy)
                .accessibilityIdentifier("remote-desktop-clipboard-write")

                if let feedback = desktop.clipboardFeedback, !feedback.isEmpty {
                    Text(feedback)
                        .font(.orbisCaption())
                        .foregroundStyle(palette.accent)
                        .lineLimit(1)
                }

                Spacer(minLength: 0)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach([RemoteDesktopModifier.ctrl, .alt, .meta, .shift], id: \.rawValue) { mod in
                        let armed = desktop.stickyModifiers.isArmed(mod)
                        tactileKeyButton(
                            label: mod.keycapLabel(platform: platform),
                            selected: armed,
                            accent: armed,
                            palette: palette,
                            id: "remote-desktop-mod-\(mod.rawValue)"
                        ) {
                            OrbisHaptics.selectionChanged()
                            desktop.toggleModifier(mod)
                        }
                    }

                    keyStripDivider(palette: palette)

                    tactileKeyButton(label: "Esc", palette: palette, id: "remote-desktop-key-esc") {
                        desktop.sendKeyPress("Escape")
                    }
                    tactileKeyButton(label: "Tab", palette: palette, id: "remote-desktop-key-tab") {
                        desktop.sendKeyPress("Tab")
                    }
                    tactileKeyButton(label: "⌫", palette: palette, id: "remote-desktop-key-backspace") {
                        desktop.sendKeyPress("Backspace")
                    }
                    tactileKeyButton(label: "Enter", palette: palette, id: "remote-desktop-key-enter") {
                        desktop.sendKeyPress("Enter")
                    }

                    keyStripDivider(palette: palette)

                    tactileKeyButton(label: "←", palette: palette, id: "remote-desktop-key-left") {
                        desktop.sendKeyPress("ArrowLeft")
                    }
                    tactileKeyButton(label: "↑", palette: palette, id: "remote-desktop-key-up") {
                        desktop.sendKeyPress("ArrowUp")
                    }
                    tactileKeyButton(label: "↓", palette: palette, id: "remote-desktop-key-down") {
                        desktop.sendKeyPress("ArrowDown")
                    }
                    tactileKeyButton(label: "→", palette: palette, id: "remote-desktop-key-right") {
                        desktop.sendKeyPress("ArrowRight")
                    }

                    keyStripDivider(palette: palette)

                    tactileKeyButton(label: L10n.tr("复制"), palette: palette, id: "remote-desktop-shortcut-copy") {
                        desktop.sendShortcut("copy")
                    }
                    tactileKeyButton(label: L10n.tr("粘贴"), palette: palette, id: "remote-desktop-shortcut-paste") {
                        desktop.sendShortcut("paste")
                    }
                    tactileKeyButton(label: L10n.tr("全选"), palette: palette, id: "remote-desktop-shortcut-select-all") {
                        desktop.sendShortcut("select_all")
                    }
                    tactileKeyButton(label: L10n.tr("撤销"), palette: palette, id: "remote-desktop-shortcut-undo") {
                        desktop.sendShortcut("undo")
                    }
                    tactileKeyButton(label: L10n.tr("切窗口"), palette: palette, id: "remote-desktop-shortcut-switch-window") {
                        desktop.sendShortcut("switch_window")
                    }
                }
                .padding(.vertical, 2)
            }
        }
        .padding(10)
        .neuSurface(inset: false, radius: 18)
        .accessibilityIdentifier("remote-desktop-control-dock")
    }

    @ViewBuilder
    private func tactileKeyButton(
        label: String,
        selected: Bool = false,
        accent: Bool = false,
        palette: OrbisPalette,
        id: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Text(label)
                .font(.orbisCaption(.semibold, mono: label.count <= 5 && label.allSatisfy(\.isASCII)))
                .foregroundStyle(accent ? palette.accent : palette.text)
                .lineLimit(1)
                .padding(.horizontal, 11)
                .frame(minWidth: 38, minHeight: 38)
        }
        .buttonStyle(NeuButtonStyle(selected: selected, radius: 11))
        .accessibilityIdentifier(id)
    }

    @ViewBuilder
    private func keyStripDivider(palette: OrbisPalette) -> some View {
        RoundedRectangle(cornerRadius: 1)
            .fill(palette.outline.opacity(0.75))
            .frame(width: 1, height: 22)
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
