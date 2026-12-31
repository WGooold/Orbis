#if canImport(UIKit)
import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass
import AVFoundation
import PhotosUI
import UniformTypeIdentifiers

private struct RemoteDesktopPickedPhotoFile: Transferable {
    let directory: URL
    let fileURL: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { received in
            let directory = FileManager.default.temporaryDirectory
                .appendingPathComponent("orbis-rd-photo-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let rawName = received.file.lastPathComponent
            let fileName = rawName.isEmpty ? "photo.png" : rawName
            let destination = directory.appendingPathComponent(fileName)
            do {
                try FileManager.default.copyItem(at: received.file, to: destination)
                return RemoteDesktopPickedPhotoFile(directory: directory, fileURL: destination)
            } catch {
                try? FileManager.default.removeItem(at: directory)
                throw error
            }
        }
    }
}

private enum RemoteDesktopGlassTokens {
    static let stageBackground = Color(hex: 0x0D1016)
    static let hudGlassFill = Color(red: 16.0 / 255.0, green: 20.0 / 255.0, blue: 28.0 / 255.0).opacity(0.91)
    static let hudDockFill = Color(red: 16.0 / 255.0, green: 20.0 / 255.0, blue: 28.0 / 255.0).opacity(0.93)
    static let hudGuideFill = Color(red: 16.0 / 255.0, green: 20.0 / 255.0, blue: 28.0 / 255.0).opacity(0.95)
    static let hudGlassBorder = Color.white.opacity(0.16)
    static let hudDivider = Color.white.opacity(0.15)
    static let hudButtonFill = Color.white.opacity(0.11)
    static let hudButtonActiveFill = Color.white.opacity(0.24)
    static let hudOnDark = Color.white
    static let hudOnDarkMuted = Color.white.opacity(0.80)
    static let hudDanger = Color(hex: 0xEF4444)
}

/// Plain-styled OrbisOverlay menu trigger for dark-glass HUD & keyboard surfaces so
/// `NeuButtonStyle` never paints an opaque light-theme neumorphic white block inside glass chrome.
private struct RemoteDesktopPlainMenuButton<Label: View>: View {
    @EnvironmentObject private var overlay: OrbisOverlay
    @State private var anchor = OrbisAnchor()
    let accessibilityLabel: String
    let items: () -> [OrbisMenuItem]
    @ViewBuilder let label: Label

    var body: some View {
        Button {
            overlay.showMenu(items(), from: anchor.frame)
        } label: {
            label
        }
        .buttonStyle(.plain)
        .orbisAnchor(anchor)
        .accessibilityLabel(accessibilityLabel)
    }
}

private func computeIosFittedDesktopRect(
    viewportWidth: CGFloat,
    viewportHeight: CGFloat,
    contentWidth: CGFloat,
    contentHeight: CGFloat
) -> CGRect {
    let vw = max(1, viewportWidth)
    let vh = max(1, viewportHeight)
    let cw = max(1, contentWidth)
    let ch = max(1, contentHeight)
    let viewAspect = vw / vh
    let contentAspect = cw / ch
    if contentAspect >= viewAspect {
        let w = vw
        let h = max(1, vw / contentAspect)
        return CGRect(x: 0, y: (vh - h) / 2.0, width: w, height: h)
    } else {
        let h = vh
        let w = max(1, vh * contentAspect)
        return CGRect(x: (vw - w) / 2.0, y: 0, width: w, height: h)
    }
}

struct RemoteDesktopView: View {
    @EnvironmentObject private var store: OrbisStore
    let onBack: () -> Void
    var onSwitchToChat: (() -> Void)? = nil
    var isStageForegroundVisible: Bool = true
    var miniWindowOpen: Binding<Bool>? = nil
    var miniWindowContent: (() -> AnyView)? = nil
    var previewMode: Bool = false
    var previewDesktop: RemoteDesktopController? = nil
    var initialImmersive: Bool = true
    var initialSettingsOpen: Bool = false
    var initialGesturesOpen: Bool = false
    var initialHudVisible: Bool = false
    var initialKeysVisible: Bool = false
    var initialShortcutsVisible: Bool = false
    var initialSymbolLayer: Bool = false
    var initialZoomScale: CGFloat = 1.0

    var body: some View {
        RemoteDesktopSessionContent(
            store: store,
            desktop: previewDesktop ?? store.remoteDesktop,
            onBack: onBack,
            onSwitchToChat: onSwitchToChat,
            isStageForegroundVisible: isStageForegroundVisible,
            miniWindowOpen: miniWindowOpen,
            miniWindowContent: miniWindowContent,
            previewMode: previewMode,
            initialImmersive: initialImmersive,
            initialSettingsOpen: initialSettingsOpen,
            initialGesturesOpen: initialGesturesOpen,
            initialHudVisible: initialHudVisible,
            initialKeysVisible: initialKeysVisible,
            initialShortcutsVisible: initialShortcutsVisible,
            initialSymbolLayer: initialSymbolLayer,
            initialZoomScale: initialZoomScale
        )
    }
}

private enum RemoteDesktopInputPanel: String, Equatable {
    case none
    case pcKeyboard
    case shortcuts
    case systemIme
}

private struct RemoteDesktopSessionContent: View {
    @ObservedObject var store: OrbisStore
    @ObservedObject var desktop: RemoteDesktopController
    let onBack: () -> Void
    let onSwitchToChat: (() -> Void)?
    let isStageForegroundVisible: Bool
    let miniWindowOpen: Binding<Bool>?
    let miniWindowContent: (() -> AnyView)?
    let previewMode: Bool

    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @Environment(\.orbisReduceMotion) private var reduced
    @OrbisVisualActive private var visualActive
    @Environment(\.scenePhase) private var scenePhase

    @State private var zoomScale: CGFloat
    @State private var resetZoomToken: Int = 0
    @State private var inputPanel: RemoteDesktopInputPanel
    @State private var directKeyboardActive: Bool
    @State private var quickTextMode = false
    @State private var quickTextDraft = ""
    @FocusState private var quickTextFocused: Bool
    @State private var symbolLayerActive = false
    @State private var composingPreview = ""
    @State private var wheelModeLocked = false
    @State private var immersiveRequested: Bool
    @State private var hudVisible: Bool
    @State private var hudAutoHideTask: Task<Void, Never>?
    @State private var settingsSheetOpen: Bool
    @State private var gestureGuideVisible: Bool
    @State private var transientModeToast: String? = nil
    @State private var toastTask: Task<Void, Never>?
    @State private var miniWindowSuspendedForPortrait = false
    @State private var miniEdgeDockSide: Int = 0
    @State private var miniEdgePillYRatio: CGFloat = 0.45
    @State private var miniWindowHorizontalSide: Int = 1
    @State private var hudRailSide: Int = {
        let saved = UserDefaults.standard.integer(forKey: "orbis.rd.railSide")
        return saved == 0 ? 1 : saved
    }()
    @State private var hudRailYRatio: Double = {
        guard UserDefaults.standard.object(forKey: "orbis.rd.railYRatio") != nil else { return 0.50 }
        return UserDefaults.standard.double(forKey: "orbis.rd.railYRatio")
    }()
    @State private var hudRailInteractionTick: Int = 0
    @State private var hudRailDimmed: Bool = false
    @State private var photoPickerOpen = false
    @State private var cameraPickerOpen = false
    @State private var barcodeScannerOpen = false
    @State private var signaturePadOpen = false
    @State private var screenQrMultiSelect: ScreenQrMultiSelectPresentation? = nil
    @State private var screenQrResult: ScreenQrResultSheetPresentation? = nil
    @State private var screenQrScanning = false
    @State private var pickedPhotoItems: [PhotosPickerItem] = []
    @State private var fileImporterOpen = false
    @State private var pendingFilePasteMode = "auto"
    @StateObject private var sharedWorkspaceState = SharedWorkspacePresentationState()
    @State private var voiceController = RemoteDesktopVoiceController()
    @State private var voiceUndoReceipt: RemoteDesktopVoiceUndoReceipt? = nil
    @State private var voiceReceiptTask: Task<Void, Never>? = nil
    @State private var voiceTappedWhileHandsFree = false
    @State private var voiceHoldBarOpen = false
    @State private var voiceHoldFromThumbPad = false
    @State private var voiceHoldSide: Int = {
        let saved = UserDefaults.standard.integer(forKey: "orbis.rd.voiceHoldSide")
        return saved < 0 ? -1 : 1
    }()
    @State private var voiceHoldBottomOffset: CGFloat = {
        guard UserDefaults.standard.object(forKey: "orbis.rd.voiceHoldBottomOffset") != nil else { return 14 }
        return min(220, max(0, CGFloat(UserDefaults.standard.double(forKey: "orbis.rd.voiceHoldBottomOffset"))))
    }()
    @State private var handsFreeBackspaceEditingLiveBuffer = false
    @State private var miniEditBarOpen = false
    @State private var miniEditBarOffset: CGSize = .zero
    @State private var keyboardLongPressFiredInCurrentTouch = false
    @State private var suppressKeyboardTap = false
    @State private var lastKeyboardLongPressReleaseAt: Date = .distantPast

    private var isPadDevice: Bool {
        if UIDevice.current.userInterfaceIdiom == .pad {
            return true
        }
        // Unfolded dual-display phones (e.g. iPhone Duo inner screen 951x669pt) report `.phone` idiom
        // while presenting a tablet-class regular canvas or Split View multitasking scene.
        let activeScene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first(where: { $0.activationState == .foregroundActive })
            ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        if let winBounds = activeScene?.windows.first(where: \.isKeyWindow)?.bounds
            ?? activeScene?.screen.bounds {
            if min(winBounds.width, winBounds.height) >= 560 {
                return true
            }
            if let screenBounds = activeScene?.screen.bounds,
               abs(winBounds.width - screenBounds.width) > 8 || abs(winBounds.height - screenBounds.height) > 8 {
                return true
            }
        }
        return false
    }
    private var hasMiniWindow: Bool { miniWindowOpen != nil && miniWindowContent != nil }
    private var isMiniWindowOpen: Bool { miniWindowOpen?.wrappedValue == true }

    private func dismissSystemKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    private func toggleMiniWindow() {
        guard hasMiniWindow, immersiveRequested else { return }
        OrbisHaptics.selectionChanged()
        miniWindowSuspendedForPortrait = false
        let next = !isMiniWindowOpen
        if next {
            miniEdgeDockSide = 0
            if inputPanel != .none || directKeyboardActive || quickTextFocused {
                selectInputPanel(.none)
            }
        } else {
            dismissSystemKeyboard()
        }
        miniWindowOpen?.wrappedValue = next
    }

    private func showTransientToast(_ message: String) {
        toastTask?.cancel()
        withAnimation(motionAnimation) {
            transientModeToast = message
        }
        toastTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_600_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(motionAnimation) {
                transientModeToast = nil
            }
        }
    }

    init(
        store: OrbisStore,
        desktop: RemoteDesktopController,
        onBack: @escaping () -> Void,
        onSwitchToChat: (() -> Void)? = nil,
        isStageForegroundVisible: Bool = true,
        miniWindowOpen: Binding<Bool>? = nil,
        miniWindowContent: (() -> AnyView)? = nil,
        previewMode: Bool = false,
        initialImmersive: Bool = false,
        initialSettingsOpen: Bool = false,
        initialGesturesOpen: Bool = false,
        initialHudVisible: Bool = true,
        initialKeysVisible: Bool = false,
        initialShortcutsVisible: Bool = false,
        initialSymbolLayer: Bool = false,
        initialZoomScale: CGFloat = 1.0
    ) {
        self.store = store
        self.desktop = desktop
        self.onBack = onBack
        self.onSwitchToChat = onSwitchToChat
        self.isStageForegroundVisible = isStageForegroundVisible
        self.miniWindowOpen = miniWindowOpen
        self.miniWindowContent = miniWindowContent
        self.previewMode = previewMode
        _immersiveRequested = State(initialValue: initialImmersive)
        _settingsSheetOpen = State(initialValue: initialSettingsOpen)
        _gestureGuideVisible = State(initialValue: initialGesturesOpen)
        _hudVisible = State(initialValue: initialHudVisible)
        _inputPanel = State(initialValue: initialShortcutsVisible ? .shortcuts : (initialKeysVisible ? .pcKeyboard : .none))
        _directKeyboardActive = State(initialValue: false)
        _symbolLayerActive = State(initialValue: initialSymbolLayer)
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
    private var supportsSharedWorkspace: Bool {
        !previewMode && connected && store.activeConnection.supportsSharedWorkspace
    }
    private var isConnectingOrNegotiating: Bool {
        guard !previewMode else { return false }
        if store.connection == .connecting || store.connection == .online {
            return true
        }
        if store.connection == .secured && !store.desktopCapabilitiesConfirmed && store.lastConfirmedRemoteDesktop != false {
            return true
        }
        return false
    }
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
        let activePanel: RemoteDesktopInputPanel = (inputPanel == .none && (directKeyboardActive || quickTextFocused)) ? .systemIme : inputPanel
        let stageActive = desktop.isStageModeActive && !previewMode

        ZStack {
            if stageActive {
                StageWorkspaceView(
                    store: store,
                    desktop: desktop,
                    isForegroundVisible: isStageForegroundVisible,
                    fileInputMenuItems: { fileInputMenuItems() },
                    supportsSharedWorkspace: supportsSharedWorkspace,
                    sharedWorkspaceOpen: sharedWorkspaceState.isOpen,
                    onOpenSharedWorkspace: { sharedWorkspaceState.openHalf() },
                    onOpenBarcodeScanner: {
                        if desktop.cameraEnabled {
                            desktop.setCameraEnabled(false)
                        }
                        barcodeScannerOpen = true
                    },
                    onOpenSignaturePad: {
                        signaturePadOpen = true
                    },
                    onScanScreenQr: {
                        triggerScreenQrScan()
                    },
                    voiceActive: voiceController.isActive,
                    voiceLiveText: voiceController.liveDisplayText,
                    voiceHoldCancelArmed: voiceController.isActive && voiceController.holdIntent == .cancel,
                    voiceFinalizing: voiceController.isActive && voiceController.isFinishing,
                    onVoicePressStart: { anchor in handleStageVoicePressStart(anchor: anchor) },
                    onVoicePressDrag: { dx, dy, anchor in handleStageVoicePressDrag(dx: dx, dy: dy, anchor: anchor) },
                    onVoicePressRelease: { dx, dy, anchor in handleStageVoicePressRelease(dx: dx, dy: dy, anchor: anchor) },
                    onVoicePressCancel: { handleStageVoicePressCancel() },
                    onVoiceToggleHandsFree: { handleVoiceAccessibilityActivate() },
                    onSwitchToChat: onSwitchToChat ?? leavePage,
                    onDisconnect: leavePage
                )
            } else {
                legacyDesktopBody(palette: palette, darkHud: darkHud, activePanel: activePanel)
            }

            if stageActive, let toast = transientModeToast, !toast.isEmpty {
                VStack {
                    Text(toast)
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.text)
                        .lineLimit(1)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 7)
                        .stageFrostedCapsule(palette: palette, shadowScale: 0.65)
                        .padding(.top, 12)
                    Spacer()
                }
                .allowsHitTesting(false)
                .zIndex(85)
            }

            if let multiSelect = screenQrMultiSelect {
                ScreenQrMultiSelectOverlay(
                    presentation: multiSelect,
                    onSelect: { picked in
                        screenQrMultiSelect = nil
                        screenQrResult = ScreenQrResultSheetPresentation(
                            selectedItem: picked,
                            fallbackPaddedImage: nil,
                            viewportImage: multiSelect.viewportImage,
                            allItems: multiSelect.items
                        )
                    },
                    onDismiss: {
                        screenQrMultiSelect = nil
                    }
                )
            }
        }
        .onAppear {
            if !previewMode {
                desktop.setScreenMounted(true)
            }
            if !desktop.prefersStageOrientation && isStageForegroundVisible && immersiveRequested && !previewMode && !isPadDevice {
                requestOrientation(.landscape)
            } else if desktop.prefersStageOrientation && isStageForegroundVisible && !previewMode {
                requestOrientation(orbisDefaultAdaptiveOrientationMask())
            }
        }
        .onChange(of: desktop.isStageModeActive) { _, nextStage in
            if nextStage || desktop.prefersStageOrientation {
                requestOrientation(orbisDefaultAdaptiveOrientationMask())
            } else if isStageForegroundVisible && immersiveRequested && !previewMode && !isPadDevice {
                requestOrientation(.landscape)
            }
        }
        .onChange(of: desktop.prefersStageOrientation) { _, nextPrefersStage in
            if nextPrefersStage {
                requestOrientation(orbisDefaultAdaptiveOrientationMask())
            } else if isStageForegroundVisible && immersiveRequested && !previewMode && !isPadDevice {
                requestOrientation(.landscape)
            }
        }
        .onChange(of: isStageForegroundVisible) { _, visible in
            if !visible {
                dismissSystemKeyboard()
                requestOrientation(orbisDefaultAdaptiveOrientationMask())
            } else if desktop.prefersStageOrientation && !previewMode {
                requestOrientation(orbisDefaultAdaptiveOrientationMask())
            } else if !desktop.prefersStageOrientation && immersiveRequested && !previewMode && !isPadDevice {
                requestOrientation(.landscape)
            }
        }
        .onChange(of: immersiveRequested) { _, nextImmersive in
            if !nextImmersive {
                miniEdgeDockSide = 0
                if isMiniWindowOpen {
                    dismissSystemKeyboard()
                    miniWindowSuspendedForPortrait = true
                    miniWindowOpen?.wrappedValue = false
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("remote-desktop-view")
        .orbisBottomSheet(isPresented: $settingsSheetOpen) {
            settingsSheet(palette: palette)
                .orbisSheet([.medium, .large])
        }
        .orbisBottomSheet(isPresented: $sharedWorkspaceState.isOpen) {
            if supportsSharedWorkspace {
                SharedWorkspaceSheetView(
                    connection: store.activeConnection,
                    agentKind: nil,
                    agentTitleOverride: desktop.isStageModeActive ? desktop.currentStageDisplayTitle : hostTitle,
                    runtimeStatus: "idle",
                    sessionCwd: store.activeConnection.botSnapshot?.projectDirs.first ?? "",
                    sessionCwds: store.activeConnection.botSnapshot?.projectDirs ?? [],
                    activeStageDocumentPath: desktop.isStageModeActive ? desktop.currentStageDocumentPath : nil,
                    isStageContext: true,
                    fullScreen: $sharedWorkspaceState.fullScreen,
                    isDockedSplit: false,
                    onQuickAsk: nil,
                    onInsertReference: nil,
                    onClose: { sharedWorkspaceState.isOpen = false }
                )
                .orbisSheet([.medium, .large])
            }
        }
        .onChange(of: supportsSharedWorkspace) { _, ready in
            if !ready && sharedWorkspaceState.isOpen {
                sharedWorkspaceState.isOpen = false
            }
        }
        .photosPicker(
            isPresented: $photoPickerOpen,
            selection: $pickedPhotoItems,
            maxSelectionCount: 16,
            matching: .images
        )
        .onChange(of: pickedPhotoItems) { _, items in
            guard !items.isEmpty else { return }
            let capturedMode = pendingFilePasteMode
            pickedPhotoItems = []
            handlePickedPhotos(items, pasteMode: capturedMode)
        }
        .fileImporter(
            isPresented: $fileImporterOpen,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { result in
            let capturedMode = pendingFilePasteMode
            switch result {
            case .success(let urls):
                handleImportedFileURLs(urls, pasteMode: capturedMode)
            case .failure:
                break
            }
        }
        .fullScreenCover(isPresented: $cameraPickerOpen) {
            RemoteDesktopCameraPicker(
                onCapture: { image in
                    cameraPickerOpen = false
                    handleCapturedCameraImage(image)
                },
                onCancel: {
                    cameraPickerOpen = false
                }
            )
            .ignoresSafeArea()
        }
        .sheet(isPresented: $barcodeScannerOpen) {
            PhoneBarcodeScannerSheet(
                onTypeToCursor: { scanned in
                    desktop.sendText(scanned)
                    showTransientToast(L10n.tr("已输入扫码结果到电脑"))
                },
                onCopyToComputerClipboard: { scanned in
                    _ = desktop.writeHostClipboard(scanned)
                    showTransientToast(L10n.tr("已写入电脑剪贴板"))
                },
                onDismiss: { barcodeScannerOpen = false }
            )
            .presentationDetents([.large])
        }
        .sheet(isPresented: $signaturePadOpen) {
            PhoneSignaturePadSheet(
                onSendSignaturePng: { pngData in
                    handleCapturedSignaturePng(pngData)
                },
                onDismiss: { signaturePadOpen = false }
            )
            .presentationDetents([.medium, .large])
        }
        .sheet(item: $screenQrResult) { presentation in
            ScreenQrResultSheet(
                presentation: presentation,
                onReselect: presentation.allItems.count > 1 ? {
                    let viewportImg = presentation.viewportImage
                    let items = presentation.allItems
                    screenQrResult = nil
                    screenQrMultiSelect = ScreenQrMultiSelectPresentation(
                        viewportImage: viewportImg,
                        items: items
                    )
                } : nil,
                onFeedback: { msg in
                    showTransientToast(msg)
                },
                onDismiss: {
                    screenQrResult = nil
                }
            )
            .presentationDetents([.medium, .large])
        }
        .orbisTaskAfterArrival(id: "\(previewMode)|\(store.selectedHostId ?? "")|\(connected)|\(desktopSupported)|\(scenePhase == .active)|\(isStageForegroundVisible)|\(desktop.lastStageViewport != nil)") {
            guard !previewMode else { return }
            if scenePhase == .active {
                store.activateForeground()
                desktop.resumeFromBackground()
                desktop.setScreenMounted(isStageForegroundVisible)
            }
            guard connected, desktopSupported, scenePhase == .active, isStageForegroundVisible else { return }
            desktop.readState()
            if desktop.activeSessionId == nil && desktop.endedReason == nil {
                let needsMeasuredStageViewport = desktop.supportsDesktopStage && desktop.desiredStageMode == .stage
                if !needsMeasuredStageViewport || desktop.lastStageViewport != nil {
                    _ = desktop.startSession()
                }
            } else if desktop.desiredControlEnabled && !desktop.controlEnabled {
                desktop.setControlEnabled(true)
            }
        }
        .onChange(of: scenePhase) { _, nextPhase in
            if nextPhase != .active {
                hudAutoHideTask?.cancel()
            }
            if nextPhase == .active {
                if !previewMode {
                    store.activateForeground()
                    desktop.resumeFromBackground()
                }
                if !desktop.prefersStageOrientation, isStageForegroundVisible, immersiveRequested, !previewMode, !isPadDevice {
                    requestOrientation(.landscape)
                    DispatchQueue.main.async {
                        if !desktop.prefersStageOrientation && isStageForegroundVisible && immersiveRequested && !previewMode && !isPadDevice {
                            requestOrientation(.landscape)
                        }
                    }
                }
            }
            guard !previewMode else { return }
            if nextPhase == .background {
                cancelVoiceSessionAndReceipt()
                miniEditBarOpen = false
                inputPanel = .none
                directKeyboardActive = false
                quickTextFocused = false
                composingPreview = ""
                wheelModeLocked = false
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in
            guard !previewMode else { return }
            desktop.enterBackgroundGrace()
        }
        .onChange(of: desktop.controlEnabled) { _, next in
            if !next {
                cancelVoiceSessionAndReceipt()
                miniEditBarOpen = false
                inputPanel = .none
                directKeyboardActive = false
                quickTextFocused = false
                composingPreview = ""
                wheelModeLocked = false
            }
        }
        .onChange(of: voiceController.errorMessage) { _, err in
            guard let err, !err.isEmpty else { return }
            showTransientToast(L10n.tr(err))
            voiceController.clearError()
        }
        .onDisappear {
            hudAutoHideTask?.cancel()
            voiceReceiptTask?.cancel()
            voiceController.cancel()
            desktop.setVoiceCaptureDucking(false)
            miniEditBarOpen = false
            inputPanel = .none
            directKeyboardActive = false
            quickTextFocused = false
            composingPreview = ""
            wheelModeLocked = false
            restoreOrientationPreference()
            if !previewMode {
                desktop.exitScreen()
            }
        }
    }

    @ViewBuilder
    private func legacyDesktopBody(palette: OrbisPalette, darkHud: OrbisPalette, activePanel: RemoteDesktopInputPanel) -> some View {
        ZStack {
            GeometryReader { geo in
                let isLandscape = geo.size.width > geo.size.height
                let isImmersive = immersiveRequested

                ZStack {
                    RemoteDesktopDirectImeProxy(
                        isFocused: Binding(
                            get: { !isMiniWindowOpen && directKeyboardActive && !quickTextMode && desktop.controlEnabled && connected && desktopSupported },
                            set: { next in
                                directKeyboardActive = next
                                if next {
                                    inputPanel = .systemIme
                                } else {
                                    composingPreview = ""
                                    if inputPanel == .systemIme && !quickTextMode {
                                        inputPanel = .none
                                    }
                                }
                            }
                        ),
                        shouldInterceptCommandModifiers: {
                            desktop.stickyModifiers.hasNonShiftArmed
                        },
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
                        immersiveLayout(palette: palette, isLandscape: isLandscape, containerSize: geo.size, safeAreaInsets: geo.safeAreaInsets)
                    } else {
                        portraitLayout(palette: palette)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background((isImmersive ? RemoteDesktopGlassTokens.stageBackground : palette.base).ignoresSafeArea())
                .statusBarHidden(isImmersive)
                .onChange(of: isImmersive) { _, next in
                    if !next {
                        hudAutoHideTask?.cancel()
                        hudVisible = false
                    }
                }
                .task(id: "\(isImmersive)|\(hudRailInteractionTick)|\(hudVisible)|\(activePanel.rawValue)") {
                    if isImmersive && !hudVisible && activePanel == .none {
                        hudRailDimmed = false
                        try? await Task.sleep(for: .milliseconds(3500))
                        guard !Task.isCancelled else { return }
                        hudRailDimmed = true
                    } else {
                        hudRailDimmed = false
                    }
                }
            }
            .ignoresSafeArea(.keyboard, edges: .bottom)

            // Floating bottom input tray placed OUTSIDE `.ignoresSafeArea(.keyboard)` so it rides
            // cleanly right on top of the iOS soft keyboard while the desktop stage behind never squishes.
            GeometryReader { _ in
                let isImmersive = immersiveRequested
                if isImmersive && !isMiniWindowOpen && desktop.controlEnabled && activePanel != .none && connected && desktopSupported {
                    VStack(spacing: 0) {
                        Spacer(minLength: 0)
                        immersiveBottomInputTray(palette: palette, activePanel: activePanel, compact: true)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 3)
                            .transition(.move(edge: .bottom).combined(with: .opacity))
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }

            if immersiveRequested, isMiniWindowOpen, let miniWindowContent {
                OrbisIosFloatingMiniWindow(
                    palette: palette,
                    isPad: isPadDevice,
                    onHorizontalSideChanged: { side in
                        if miniWindowHorizontalSide != side {
                            miniWindowHorizontalSide = side
                        }
                    },
                    onClose: {
                        dismissSystemKeyboard()
                        miniWindowSuspendedForPortrait = false
                        miniEdgeDockSide = 0
                        miniWindowOpen?.wrappedValue = false
                    },
                    onDockToEdge: { side, ratioY in
                        dismissSystemKeyboard()
                        miniWindowSuspendedForPortrait = false
                        miniEdgeDockSide = side
                        miniEdgePillYRatio = ratioY
                        miniWindowOpen?.wrappedValue = false
                    },
                    onExpandFullScreen: {
                        dismissSystemKeyboard()
                        miniWindowSuspendedForPortrait = false
                        miniEdgeDockSide = 0
                        miniWindowOpen?.wrappedValue = false
                        leavePage()
                    },
                    content: miniWindowContent
                )
            } else if immersiveRequested, hasMiniWindow, miniEdgeDockSide != 0 {
                OrbisIosMiniWindowEdgeCapsule(
                    palette: palette,
                    dockSide: miniEdgeDockSide,
                    yRatio: miniEdgePillYRatio,
                    onYRatioChange: { miniEdgePillYRatio = min(0.88, max(0.10, $0)) },
                    onRestore: {
                        OrbisHaptics.selectionChanged()
                        miniEdgeDockSide = 0
                        miniWindowOpen?.wrappedValue = true
                    }
                )
            }
        }
    }

    private func selectInputPanel(_ target: RemoteDesktopInputPanel) {
        guard desktop.controlEnabled || target == .none else { return }
        if target != .none {
            miniEditBarOpen = false
            OrbisHaptics.selectionChanged()
            if !settingsSheetOpen && !gestureGuideVisible && !previewMode {
                hudAutoHideTask?.cancel()
                withAnimation(motionAnimation) {
                    hudVisible = false
                }
            }
        }
        if target == .systemIme {
            inputPanel = .systemIme
            if quickTextMode {
                directKeyboardActive = false
                quickTextFocused = true
            } else {
                quickTextFocused = false
                directKeyboardActive = true
            }
        } else {
            // Update panel state before dismissing IME so delayed blur callbacks
            // never wipe out pcKeyboard / shortcuts.
            inputPanel = target
            quickTextFocused = false
            directKeyboardActive = false
            composingPreview = ""
        }
    }

    private func toggleQuickTextMode() {
        guard desktop.controlEnabled else { return }
        OrbisHaptics.selectionChanged()
        quickTextMode.toggle()
        inputPanel = .systemIme
        if quickTextMode {
            composingPreview = ""
            directKeyboardActive = false
            quickTextFocused = true
        } else {
            quickTextFocused = false
            directKeyboardActive = true
        }
    }

    private func sendQuickTextDraft(pressEnter: Bool) {
        guard desktop.controlEnabled else { return }
        let text = quickTextDraft
        guard !text.isEmpty || pressEnter else { return }
        OrbisHaptics.selectionChanged()
        if !text.isEmpty {
            desktop.sendText(text)
            quickTextDraft = ""
        }
        if pressEnter {
            desktop.sendKeyPress("Enter")
        }
    }

    private func toggleKeyboardPanel() {
        guard desktop.controlEnabled else { return }
        if inputPanel == .pcKeyboard || inputPanel == .systemIme || directKeyboardActive {
            selectInputPanel(.none)
        } else {
            // Default to phone IME first for faster typing.
            selectInputPanel(.systemIme)
        }
    }

    private func toggleShortcutsPanel() {
        guard desktop.controlEnabled else { return }
        if inputPanel == .shortcuts {
            selectInputPanel(.none)
        } else {
            selectInputPanel(.shortcuts)
        }
    }

    private func leavePage() {
        hudAutoHideTask?.cancel()
        cancelVoiceSessionAndReceipt()
        miniEditBarOpen = false
        inputPanel = .none
        directKeyboardActive = false
        quickTextFocused = false
        composingPreview = ""
        wheelModeLocked = false
        restoreOrientationPreference()
        if !previewMode {
            desktop.exitScreen()
        }
        onBack()
    }

    private func toggleImmersive(currentIsLandscape: Bool) {
        OrbisHaptics.selectionChanged()
        if immersiveRequested {
            miniEdgeDockSide = 0
            if isMiniWindowOpen {
                dismissSystemKeyboard()
                miniWindowSuspendedForPortrait = true
                miniWindowOpen?.wrappedValue = false
            }
            immersiveRequested = false
            if isPadDevice {
                requestOrientation(orbisDefaultAdaptiveOrientationMask())
            } else {
                requestOrientation(.portrait)
            }
        } else {
            immersiveRequested = true
            hudVisible = false
            if !isPadDevice {
                requestOrientation(.landscape)
            }
            if miniWindowSuspendedForPortrait {
                miniWindowSuspendedForPortrait = false
                miniWindowOpen?.wrappedValue = true
            }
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
        requestOrientation(orbisDefaultAdaptiveOrientationMask())
    }

    private func scheduleHudAutoHide() {
        hudAutoHideTask?.cancel()
        guard !previewMode else { return }
        hudAutoHideTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(6.0))
            guard !Task.isCancelled,
                  inputPanel == .none,
                  !directKeyboardActive,
                  !voiceController.isActive,
                  !settingsSheetOpen,
                  !sharedWorkspaceState.isOpen,
                  !gestureGuideVisible else { return }
            withAnimation(motionAnimation) {
                hudVisible = false
            }
        }
    }

    private func cancelVoiceSessionAndReceipt() {
        voiceReceiptTask?.cancel()
        voiceReceiptTask = nil
        voiceUndoReceipt = nil
        voiceTappedWhileHandsFree = false
        voiceController.cancel()
        desktop.setVoiceCaptureDucking(false)
    }

    private func armVoiceUndoReceipt(_ receipt: RemoteDesktopVoiceUndoReceipt?) {
        voiceReceiptTask?.cancel()
        if (voiceUndoReceipt == nil) != (receipt == nil) {
            withAnimation(motionAnimation) {
                voiceUndoReceipt = receipt
            }
        } else {
            voiceUndoReceipt = receipt
        }
        guard receipt != nil else { return }
        voiceReceiptTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(3600))
            guard !Task.isCancelled else { return }
            withAnimation(motionAnimation) {
                voiceUndoReceipt = nil
            }
        }
    }

    private func openQuickTextWithDraft(_ incoming: String, replaceExisting: Bool) {
        guard desktop.controlEnabled else { return }
        miniEditBarOpen = false
        if replaceExisting || quickTextDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            quickTextDraft = incoming
        } else {
            let sep = (quickTextDraft.hasSuffix("\n") || quickTextDraft.hasSuffix(" ")) ? "" : " "
            quickTextDraft += sep + incoming
        }
        composingPreview = ""
        directKeyboardActive = false
        quickTextMode = true
        inputPanel = .systemIme
        quickTextFocused = true
    }

    private func handleVoiceCommit(text: String, intent: RemoteDesktopVoiceCommitIntent) {
        guard desktop.controlEnabled, !text.isEmpty else { return }
        switch intent {
        case .inject:
            OrbisHaptics.selectionChanged()
            desktop.sendText(text)
            armVoiceUndoReceipt(nil)
        case .injectAndEnter:
            OrbisHaptics.commit()
            desktop.sendText(text)
            desktop.sendKeyPress("Enter")
            armVoiceUndoReceipt(nil)
        case .stageInQuickText:
            OrbisHaptics.selectionChanged()
            armVoiceUndoReceipt(nil)
            openQuickTextWithDraft(text, replaceExisting: false)
        case .cancel:
            break
        }
    }

    private func setVoiceHoldSide(_ next: Int) {
        let normalized = next < 0 ? -1 : 1
        if voiceHoldSide != normalized {
            voiceHoldSide = normalized
            UserDefaults.standard.set(normalized, forKey: "orbis.rd.voiceHoldSide")
        }
    }

    private func setVoiceHoldBottomOffset(_ next: CGFloat) {
        let clamped = min(220, max(0, next))
        voiceHoldBottomOffset = clamped
        UserDefaults.standard.set(Double(clamped), forKey: "orbis.rd.voiceHoldBottomOffset")
    }

    private func handleThumbPadPressStart() {
        guard desktop.controlEnabled, connected, desktopSupported, !voiceController.isActive else { return }
        voiceHoldFromThumbPad = true
        voiceTappedWhileHandsFree = false
        armVoiceUndoReceipt(nil)
        OrbisHaptics.selectionChanged()
        store.refreshVoiceWorkspaceContext()
        let hints = ([store.selectedHost?.hostName ?? ""] + store.runtimes.map(\.cwd)).filter { !$0.isEmpty }
        voiceController.start(
            mode: .hold,
            contextualHints: hints,
            workspaceContext: store.voiceWorkspaceContext(),
            onAudioDuckingChanged: { [weak desktop] active in
                desktop?.setVoiceCaptureDucking(active)
            },
            onCommit: { text, intent in
                handleVoiceCommit(text: text, intent: intent)
            }
        )
    }

    private func handleThumbPadPressDrag(dx: CGFloat, dy: CGFloat) {
        if voiceController.updateHoldBarDrag(dx: dx, dy: dy, dockSide: voiceHoldSide) {
            OrbisHaptics.selectionChanged()
        }
    }

    private func handleThumbPadPressRelease() {
        guard voiceController.isActive, voiceController.captureMode == .hold else { return }
        voiceController.finish(intent: voiceController.holdIntent)
    }

    private func handleVoicePressStart(anchor: RemoteDesktopVoiceAnchor) {
        guard desktop.controlEnabled, connected, desktopSupported else { return }
        voiceHoldFromThumbPad = false
        if voiceController.isActive {
            voiceTappedWhileHandsFree = (voiceController.captureMode == .handsFree && voiceController.isListening)
            return
        }
        voiceTappedWhileHandsFree = false
        armVoiceUndoReceipt(nil)
        OrbisHaptics.selectionChanged()
        store.refreshVoiceWorkspaceContext()
        if !RemoteDesktopVoiceController.hasImmediatePermissions {
            if anchor == .leftEdge { setVoiceHoldSide(-1) }
            else if anchor == .rightEdge { setVoiceHoldSide(1) }
            voiceHoldBarOpen = true
            VoiceInputController.prewarmPermissionsIfNeeded()
            return
        }
        let hints = ([store.selectedHost?.hostName ?? ""] + store.runtimes.map(\.cwd)).filter { !$0.isEmpty }
        voiceController.start(
            mode: .hold,
            contextualHints: hints,
            workspaceContext: store.voiceWorkspaceContext(),
            onAudioDuckingChanged: { [weak desktop] active in
                desktop?.setVoiceCaptureDucking(active)
            },
            onCommit: { text, intent in
                handleVoiceCommit(text: text, intent: intent)
            }
        )
    }

    private func handleVoicePressDrag(dx: CGFloat, dy: CGFloat, anchor: RemoteDesktopVoiceAnchor) {
        guard !voiceTappedWhileHandsFree else { return }
        if voiceController.updateHoldDrag(dx: dx, dy: dy, anchor: anchor) {
            OrbisHaptics.selectionChanged()
        }
    }

    private func handleVoicePressRelease(elapsedMs: Int, maxDistPt: CGFloat, dx: CGFloat, dy: CGFloat, anchor: RemoteDesktopVoiceAnchor) {
        if voiceTappedWhileHandsFree {
            voiceTappedWhileHandsFree = false
            if maxDistPt < 24 {
                OrbisHaptics.selectionChanged()
                voiceController.finish(intent: .inject)
            }
            return
        }
        guard voiceController.isActive, voiceController.captureMode == .hold else { return }
        if shouldPromoteRemoteDesktopVoiceTapToHandsFree(elapsedMs: elapsedMs, maxDistPt: Double(maxDistPt)) &&
            voiceController.liveDisplayText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            voiceController.cancel()
            let nextOpen = !voiceHoldBarOpen
            if nextOpen {
                if anchor == .leftEdge { setVoiceHoldSide(-1) }
                else if anchor == .rightEdge { setVoiceHoldSide(1) }
                if immersiveRequested && hudRailYRatio > 0.64 {
                    hudRailYRatio = 0.42
                    UserDefaults.standard.set(0.42, forKey: "orbis.rd.railYRatio")
                }
            }
            withAnimation(motionAnimation) {
                voiceHoldBarOpen = nextOpen
            }
        } else {
            let resolved = resolveRemoteDesktopVoiceHoldIntent(dx: Double(dx), dy: Double(dy), anchor: anchor)
            voiceController.finish(intent: resolved)
        }
    }

    private func handleVoicePressCancel() {
        voiceTappedWhileHandsFree = false
        if voiceController.isActive && voiceController.captureMode == .hold {
            voiceController.cancel()
        }
    }

    private func handleStageVoicePressStart(anchor: RemoteDesktopVoiceAnchor) {
        guard desktop.controlEnabled, connected, desktopSupported, !voiceController.isActive else { return }
        voiceHoldFromThumbPad = false
        voiceTappedWhileHandsFree = false
        armVoiceUndoReceipt(nil)
        OrbisHaptics.selectionChanged()
        store.refreshVoiceWorkspaceContext()
        if !RemoteDesktopVoiceController.hasImmediatePermissions {
            VoiceInputController.prewarmPermissionsIfNeeded()
            return
        }
        voiceController.start(
            mode: .hold,
            workspaceContext: store.voiceWorkspaceContext(),
            onAudioDuckingChanged: { [weak desktop] active in
                desktop?.setVoiceCaptureDucking(active)
            },
            onCommit: { text, intent in
                handleVoiceCommit(text: text, intent: intent)
            }
        )
    }

    private func handleStageVoicePressDrag(dx: CGFloat, dy: CGFloat, anchor: RemoteDesktopVoiceAnchor) {
        if voiceController.updateHoldDrag(dx: dx, dy: dy, anchor: anchor) {
            OrbisHaptics.selectionChanged()
        }
    }

    private func handleStageVoicePressRelease(dx: CGFloat, dy: CGFloat, anchor: RemoteDesktopVoiceAnchor) {
        guard voiceController.isActive, voiceController.captureMode == .hold else { return }
        let resolved = resolveRemoteDesktopVoiceHoldIntent(dx: Double(dx), dy: Double(dy), anchor: anchor)
        voiceController.finish(intent: resolved)
    }

    private func handleStageVoicePressCancel() {
        if voiceController.isActive && voiceController.captureMode == .hold {
            voiceController.cancel()
        }
        desktop.setVoiceCaptureDucking(false)
    }

    private func handleVoiceAccessibilityActivate() {
        guard desktop.controlEnabled, connected, desktopSupported else { return }
        OrbisHaptics.selectionChanged()
        if voiceController.isListening {
            voiceController.finish(intent: .inject)
        } else if !voiceController.isActive {
            armVoiceUndoReceipt(nil)
            store.refreshVoiceWorkspaceContext()
            let hints = ([store.selectedHost?.hostName ?? ""] + store.runtimes.map(\.cwd)).filter { !$0.isEmpty }
            voiceController.start(
                mode: .handsFree,
                contextualHints: hints,
                workspaceContext: store.voiceWorkspaceContext(),
                onAudioDuckingChanged: { [weak desktop] active in
                    desktop?.setVoiceCaptureDucking(active)
                },
                onCommit: { text, intent in
                    handleVoiceCommit(text: text, intent: intent)
                }
            )
        }
    }

    private func toggleMiniEditBar() {
        guard desktop.controlEnabled, connected, desktopSupported else { return }
        OrbisHaptics.commit()
        let nextOpen = !miniEditBarOpen
        if nextOpen && (inputPanel != .none || directKeyboardActive || quickTextFocused) {
            selectInputPanel(.none)
        }
        withAnimation(motionAnimation) {
            miniEditBarOpen = nextOpen
        }
    }

    private func performKeyboardShortTap(_ action: () -> Void) {
        if suppressKeyboardTap || Date().timeIntervalSince(lastKeyboardLongPressReleaseAt) <= 0.20 {
            suppressKeyboardTap = false
            return
        }
        action()
    }

    private var keyboardLongPressGesture: some Gesture {
        LongPressGesture(minimumDuration: 0.38)
            .sequenced(before: DragGesture(minimumDistance: 0))
            .onChanged { value in
                if case .second(true, _) = value, !keyboardLongPressFiredInCurrentTouch {
                    keyboardLongPressFiredInCurrentTouch = true
                    suppressKeyboardTap = true
                    toggleMiniEditBar()
                }
            }
            .onEnded { _ in
                if keyboardLongPressFiredInCurrentTouch {
                    keyboardLongPressFiredInCurrentTouch = false
                    lastKeyboardLongPressReleaseAt = Date()
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(150))
                        suppressKeyboardTap = false
                    }
                }
            }
    }

    private func handleHandsFreeBackspaceStart() {
        handsFreeBackspaceEditingLiveBuffer = !voiceController.liveDisplayText.isEmpty
    }

    private func handleHandsFreeBackspaceStep() {
        guard desktop.controlEnabled else { return }
        OrbisHaptics.selectionChanged()
        if handsFreeBackspaceEditingLiveBuffer {
            _ = voiceController.backspaceLiveTranscript()
        } else {
            desktop.sendKeyPress("Backspace")
        }
    }

    private func handleReceiptBackspaceStep() {
        guard desktop.controlEnabled else { return }
        OrbisHaptics.selectionChanged()
        desktop.sendKeyPress("Backspace")
        if let updated = voiceUndoReceipt?.applyingManualBackspace() {
            armVoiceUndoReceipt(updated)
        }
    }

    private func handleReceiptBackspaceRelease() {
        if let current = voiceUndoReceipt {
            armVoiceUndoReceipt(current)
        }
    }

    @ViewBuilder
    private func floatingEditingOverlays(
        palette: OrbisPalette,
        activePanel: RemoteDesktopInputPanel,
        isImmersive: Bool
    ) -> some View {
        let darkHud = darkHudPalette(for: palette)
        let showVoice = voiceController.isActive || voiceUndoReceipt != nil
        let showHoldPad = voiceHoldBarOpen
        let showMiniBar = miniEditBarOpen && activePanel == .none
        if desktop.controlEnabled && connected && desktopSupported && (showVoice || showHoldPad || showMiniBar) {
            ZStack {
                if showVoice {
                    RemoteDesktopVoiceCapsuleView(
                        palette: palette,
                        darkHud: darkHud,
                        isActive: voiceController.isActive,
                        isFinishing: voiceController.isFinishing,
                        captureMode: voiceController.captureMode,
                        holdIntent: voiceController.holdIntent,
                        audioLevel: voiceController.audioLevel,
                        language: voiceController.language,
                        liveText: voiceController.liveDisplayText,
                        receipt: voiceUndoReceipt,
                        fromThumbPad: voiceHoldFromThumbPad,
                        thumbPadSide: voiceHoldSide,
                        onCycleLanguage: {
                            OrbisHaptics.selectionChanged()
                            _ = voiceController.cycleLanguage()
                        },
                        onHandsFreeCommit: { intent in
                            OrbisHaptics.selectionChanged()
                            voiceController.finish(intent: intent)
                        },
                        onHandsFreeBackspaceStart: {
                            handleHandsFreeBackspaceStart()
                        },
                        onHandsFreeBackspaceStep: {
                            handleHandsFreeBackspaceStep()
                        },
                        onUndoReceipt: { receipt in
                            OrbisHaptics.selectionChanged()
                            armVoiceUndoReceipt(nil)
                            if receipt.canBackspaceUndo {
                                desktop.sendRepeatedKeyPress("Backspace", count: receipt.backspaceCount)
                            }
                            openQuickTextWithDraft(receipt.text, replaceExisting: true)
                        },
                        onAppendEnter: {
                            OrbisHaptics.selectionChanged()
                            armVoiceUndoReceipt(nil)
                            desktop.sendKeyPress("Enter")
                        },
                        onCopyReceiptToHost: { receipt in
                            OrbisHaptics.selectionChanged()
                            armVoiceUndoReceipt(nil)
                            if desktop.writeHostClipboard(receipt.text) {
                                showTransientToast(L10n.tr("已发送到电脑剪贴板"))
                            }
                        },
                        onReceiptBackspaceStep: {
                            handleReceiptBackspaceStep()
                        },
                        onReceiptBackspaceRelease: {
                            handleReceiptBackspaceRelease()
                        },
                        onDismissReceipt: {
                            armVoiceUndoReceipt(nil)
                        }
                    )
                    .padding(.horizontal, 16)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
                    .transition(.opacity)
                }

                if showHoldPad {
                    RemoteDesktopThumbHoldPadView(
                        isListening: voiceController.isListening,
                        isFinishing: voiceController.isFinishing,
                        holdIntent: voiceController.holdIntent,
                        audioLevel: voiceController.audioLevel,
                        language: voiceController.language,
                        dockSide: voiceHoldSide,
                        bottomOffset: voiceHoldBottomOffset,
                        onBottomOffsetChange: { setVoiceHoldBottomOffset($0) },
                        onFlipSide: {
                            OrbisHaptics.selectionChanged()
                            withAnimation(motionAnimation) {
                                setVoiceHoldSide(-voiceHoldSide)
                            }
                        },
                        onCycleLanguage: {
                            OrbisHaptics.selectionChanged()
                            _ = voiceController.cycleLanguage()
                        },
                        onClose: {
                            OrbisHaptics.selectionChanged()
                            voiceController.cancel()
                            withAnimation(motionAnimation) {
                                voiceHoldBarOpen = false
                            }
                        },
                        onPressStart: { handleThumbPadPressStart() },
                        onPressDrag: { dx, dy in handleThumbPadPressDrag(dx: dx, dy: dy) },
                        onPressRelease: { handleThumbPadPressRelease() },
                        onPressCancel: { handleVoicePressCancel() },
                        onAccessibilityActivate: { handleVoiceAccessibilityActivate() }
                    )
                    .padding(.horizontal, isImmersive ? 10 : 4)
                    .padding(.bottom, isImmersive ? (activePanel == .none ? 12 : 62) : 8)
                    .frame(
                        maxWidth: .infinity,
                        maxHeight: .infinity,
                        alignment: voiceHoldSide < 0 ? .bottomLeading : .bottomTrailing
                    )
                    .transition(.move(edge: voiceHoldSide < 0 ? .leading : .trailing).combined(with: .opacity))
                }

                if showMiniBar {
                    RemoteDesktopMiniEditBarView(
                        palette: palette,
                        darkHud: darkHud,
                        offset: $miniEditBarOffset,
                        maxHorizontalOffset: isImmersive ? 280 : 140,
                        maxUpwardOffset: 250,
                        onStepKey: { key in
                            OrbisHaptics.selectionChanged()
                            desktop.sendKeyPress(key)
                        },
                        onClose: {
                            OrbisHaptics.selectionChanged()
                            withAnimation(motionAnimation) {
                                miniEditBarOpen = false
                            }
                        }
                    )
                    .padding(.horizontal, 12)
                    .padding(.bottom, isImmersive ? 12 : 8)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                }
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

            let activePortraitPanel: RemoteDesktopInputPanel = (inputPanel == .none && directKeyboardActive) ? .systemIme : inputPanel
            ZStack {
                canvasArea(palette: palette, isImmersive: false)
                floatingEditingOverlays(palette: palette, activePanel: activePortraitPanel, isImmersive: false)
            }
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
            let compactPath = desktop.routeLabel(activePath: store.activePath)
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

            if !desktop.controlEnabled {
                controlModePill(palette: palette)
            }

            if desktop.controlEnabled && (desktop.isMicSupported || desktop.micEnabled) {
                OrbisIconButton(
                    symbol: "headphones",
                    label: desktop.micEnabled ? L10n.tr("关闭电脑麦克风") : L10n.tr("手机作为电脑麦克风"),
                    tint: desktop.micEnabled ? palette.success : nil,
                    selected: desktop.micEnabled,
                    compact: true,
                    action: {
                        OrbisHaptics.selectionChanged()
                        desktop.toggleVirtualMic()
                    }
                )
                .accessibilityIdentifier("remote-desktop-mic-toggle")
            }

            OrbisIconButton(
                symbol: desktop.audioEnabled ? "speaker.wave.2.fill" : "speaker.slash.fill",
                label: desktop.audioEnabled ? L10n.tr("静音电脑声音") : L10n.tr("开启电脑声音"),
                tint: desktop.audioEnabled ? palette.accent : nil,
                selected: desktop.audioEnabled,
                compact: true,
                action: {
                    OrbisHaptics.selectionChanged()
                    desktop.toggleAudio()
                }
            )
            .accessibilityIdentifier("remote-desktop-audio-toggle")

            OrbisIconButton(
                symbol: "arrow.up.left.and.arrow.down.right",
                label: L10n.tr("全屏"),
                compact: true,
                action: { toggleImmersive(currentIsLandscape: false) }
            )
            .accessibilityIdentifier("remote-desktop-fullscreen-toggle")
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 56)
    }

    // MARK: - Landscape / Fullscreen Immersive Layout

    @ViewBuilder
    private func immersiveLayout(
        palette: OrbisPalette,
        isLandscape: Bool,
        containerSize: CGSize,
        safeAreaInsets: EdgeInsets
    ) -> some View {
        let activePanel: RemoteDesktopInputPanel = (inputPanel == .none && directKeyboardActive) ? .systemIme : inputPanel
        ZStack {
            canvasArea(palette: palette, isImmersive: true)
                .ignoresSafeArea(.container)
                .frame(maxWidth: .infinity, maxHeight: .infinity)

            // Secondary translucent top HUD (on-demand only; zero top occlusion when collapsed, matching Android 1:1)
            VStack(spacing: 0) {
                if hudVisible {
                    immersiveTopHud(palette: palette, isLandscape: isLandscape)
                        .padding(.top, isLandscape ? 8 : 50)
                        .padding(.horizontal, 12)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
                Spacer(minLength: 0)
            }

            // Gutter-smart, draggable 1st-level side rail: Chat + Voice + Keyboard + More (secondary HUD),
            // matching Android's ImmersiveEdgeQuickRail 1:1.
            if activePanel == .none {
                let effectiveRailSide = isMiniWindowOpen ? -miniWindowHorizontalSide : (hudRailSide < 0 ? -1 : 1)
                let railVoiceAnchor: RemoteDesktopVoiceAnchor = effectiveRailSide < 0 ? .leftEdge : .rightEdge
                let railStatusColor: Color = {
                    if !connected || !desktopSupported || !desktop.isStreaming {
                        return Color(hex: 0xFBBF24)
                    }
                    guard let rtt = desktop.rttMs else { return Color.white.opacity(0.65) }
                    if rtt < 40 { return Color(hex: 0x4ADE80) }
                    if rtt <= 100 { return Color(hex: 0xFBBF24) }
                    return Color(hex: 0xF87171)
                }()
                let resolvedContentSize = desktop.frameSize.width > 0 && desktop.frameSize.height > 0
                    ? desktop.frameSize
                    : CGSize(width: max(1, desktop.activeDisplay?.width ?? 1920), height: max(1, desktop.activeDisplay?.height ?? 1080))

                immersiveEdgeQuickRail(
                    palette: palette,
                    containerSize: containerSize,
                    safeAreaInsets: safeAreaInsets,
                    contentSize: resolvedContentSize,
                    dockSide: effectiveRailSide,
                    dimmed: hudRailDimmed && !voiceController.isActive,
                    statusDotColor: railStatusColor,
                    voiceAnchor: railVoiceAnchor
                )
            }

            floatingEditingOverlays(palette: palette, activePanel: activePanel, isImmersive: true)
        }
        .ignoresSafeArea(.keyboard, edges: .bottom)
    }

    @ViewBuilder
    private func immersiveEdgeQuickRail(
        palette: OrbisPalette,
        containerSize: CGSize,
        safeAreaInsets: EdgeInsets,
        contentSize: CGSize,
        dockSide: Int,
        dimmed: Bool,
        statusDotColor: Color,
        voiceAnchor: RemoteDesktopVoiceAnchor
    ) -> some View {
        let showVoiceAndKeyboard = desktop.controlEnabled && connected && desktopSupported
        let railWidth: CGFloat = 38
        let buttonCount = (hasMiniWindow ? 1 : 0) + (showVoiceAndKeyboard ? 2 : 0) + 1
        let estimatedRailHeight = CGFloat(buttonCount * 38 + 20)
        let containerW = max(1, containerSize.width)
        let containerH = max(1, containerSize.height)
        let fitRect = computeIosFittedDesktopRect(
            viewportWidth: containerW,
            viewportHeight: containerH,
            contentWidth: contentSize.width,
            contentHeight: contentSize.height
        )
        let minY: CGFloat = 18
        let maxY = max(minY, containerH - estimatedRailHeight - minY)
        let clampedRatio = min(0.88, max(0.12, CGFloat(hudRailYRatio)))
        let topY = minY + (maxY - minY) * clampedRatio

        let isLeft = dockSide < 0
        let leftCutout = max(0, safeAreaInsets.leading)
        let rightCutout = max(0, safeAreaInsets.trailing)
        let edgePad: CGFloat = 4
        let leftGutter = max(0, fitRect.minX)
        let rightGutter = max(0, containerW - fitRect.maxX)

        let xPos: CGFloat = {
            if isLeft {
                let usable = leftGutter - leftCutout
                if usable >= railWidth + edgePad * 2 {
                    return leftCutout + (usable - railWidth) / 2.0
                } else {
                    return leftCutout + edgePad
                }
            } else {
                let usable = rightGutter - rightCutout
                let insetFromRight: CGFloat = usable >= railWidth + edgePad * 2
                    ? rightCutout + (usable - railWidth) / 2.0
                    : rightCutout + edgePad
                return max(edgePad, containerW - insetFromRight - railWidth)
            }
        }()

        VStack(spacing: 2) {
            // Subtle drag handle bar
            Capsule()
                .fill(Color.white.opacity(0.36))
                .frame(width: 14, height: 2.5)
                .padding(.bottom, 2)

            if hasMiniWindow {
                Button {
                    hudRailInteractionTick &+= 1
                    toggleMiniWindow()
                } label: {
                    Image(systemName: "bubble.left.fill")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(isMiniWindowOpen ? palette.onAccent : RemoteDesktopGlassTokens.hudOnDark)
                        .frame(width: 34, height: 34)
                        .background(isMiniWindowOpen ? palette.accent : Color.clear, in: Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isMiniWindowOpen ? L10n.tr("关闭小窗聊天") : L10n.tr("打开小窗聊天"))
                .accessibilityAddTraits(isMiniWindowOpen ? .isSelected : [])
                .accessibilityIdentifier("remote-desktop-fab-chat")

                Rectangle()
                    .fill(RemoteDesktopGlassTokens.hudDivider)
                    .frame(width: 16, height: 0.8)
            }

            if showVoiceAndKeyboard {
                ZStack {
                    Image(systemName: voiceController.isActive ? "stop.fill" : "mic.fill")
                        .font(.system(size: 15.5, weight: .semibold))
                        .foregroundStyle(RemoteDesktopGlassTokens.hudOnDark)
                        .frame(width: 34, height: 34)
                        .background(voiceController.isActive ? RemoteDesktopGlassTokens.hudDanger : Color.clear, in: Circle())

                    RemoteDesktopVoiceTouchOverlay(
                        accessibilityLabel: L10n.tr(voiceController.isActive ? "结束语音输入" : "开始语音输入"),
                        accessibilityIdentifier: "remote-desktop-fab-voice",
                        isSelected: voiceController.isActive,
                        onPressStart: {
                            hudRailInteractionTick &+= 1
                            handleVoicePressStart(anchor: voiceAnchor)
                        },
                        onPressDrag: { dx, dy in
                            hudRailInteractionTick &+= 1
                            handleVoicePressDrag(dx: dx, dy: dy, anchor: voiceAnchor)
                        },
                        onPressRelease: { ms, dist, dx, dy in
                            hudRailInteractionTick &+= 1
                            handleVoicePressRelease(elapsedMs: ms, maxDistPt: dist, dx: dx, dy: dy, anchor: voiceAnchor)
                        },
                        onPressCancel: { handleVoicePressCancel() },
                        onAccessibilityActivate: {
                            hudRailInteractionTick &+= 1
                            handleVoiceAccessibilityActivate()
                        }
                    )
                    .frame(width: 34, height: 34)
                }

                Rectangle()
                    .fill(RemoteDesktopGlassTokens.hudDivider)
                    .frame(width: 16, height: 0.8)

                Button {
                    hudRailInteractionTick &+= 1
                    performKeyboardShortTap {
                        if isMiniWindowOpen {
                            dismissSystemKeyboard()
                        }
                        selectInputPanel(.systemIme)
                    }
                } label: {
                    Image(systemName: "keyboard")
                        .font(.system(size: 15.5, weight: .semibold))
                        .foregroundStyle(miniEditBarOpen ? palette.onAccent : RemoteDesktopGlassTokens.hudOnDark)
                        .frame(width: 34, height: 34)
                        .background(miniEditBarOpen ? palette.accent : Color.clear, in: Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .simultaneousGesture(keyboardLongPressGesture)
                .accessibilityLabel(L10n.tr("打开键盘"))
                .accessibilityAddTraits(miniEditBarOpen ? .isSelected : [])
                .accessibilityAction(named: L10n.tr("迷你编辑条")) {
                    toggleMiniEditBar()
                }
                .accessibilityIdentifier("remote-desktop-fab-keyboard")

                Rectangle()
                    .fill(RemoteDesktopGlassTokens.hudDivider)
                    .frame(width: 16, height: 0.8)
            }

            // Secondary HUD toggle ("More") with live 6pt latency indicator dot
            Button {
                hudRailInteractionTick &+= 1
                OrbisHaptics.selectionChanged()
                if hudVisible {
                    hudAutoHideTask?.cancel()
                    withAnimation(motionAnimation) {
                        hudVisible = false
                    }
                } else {
                    revealHud()
                }
            } label: {
                ZStack(alignment: .topTrailing) {
                    Image(systemName: hudVisible ? "xmark" : "ellipsis")
                        .font(.system(size: hudVisible ? 13 : 15, weight: .bold))
                        .foregroundStyle(hudVisible ? palette.onAccent : RemoteDesktopGlassTokens.hudOnDark)
                        .frame(width: 34, height: 34)
                        .background(hudVisible ? palette.accent : Color.clear, in: Circle())

                    if !hudVisible {
                        Circle()
                            .fill(statusDotColor)
                            .frame(width: 6, height: 6)
                            .padding(.top, 4)
                            .padding(.trailing, 4)
                    }
                }
                .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(hudVisible ? L10n.tr("收起工具栏") : L10n.tr("显示工具栏"))
            .accessibilityAddTraits(hudVisible ? .isSelected : [])
            .accessibilityIdentifier(hudVisible ? "remote-desktop-hud-more" : "remote-desktop-hud-reveal")
        }
        .padding(.vertical, 5)
        .frame(width: railWidth)
        .background(RemoteDesktopGlassTokens.hudGlassFill, in: RoundedRectangle(cornerRadius: 19, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 19, style: .continuous)
                .strokeBorder(RemoteDesktopGlassTokens.hudGlassBorder, lineWidth: 0.85)
        )
        .shadow(color: .black.opacity(0.32), radius: 10, y: 4)
        .opacity(dimmed ? 0.42 : 1.0)
        .animation(reduced ? nil : .easeOut(duration: dimmed ? 0.32 : 0.12), value: dimmed)
        .simultaneousGesture(
            DragGesture(minimumDistance: 6, coordinateSpace: .global)
                .onChanged { value in
                    hudRailInteractionTick &+= 1
                    let span = max(1, maxY - minY)
                    let nextRatio = min(0.88, max(0.12, Double((topY + value.translation.height * 0.16 - minY) / span)))
                    hudRailYRatio = nextRatio
                    if !isMiniWindowOpen {
                        if !isLeft && value.translation.width < -72 {
                            OrbisHaptics.selectionChanged()
                            hudRailSide = -1
                        } else if isLeft && value.translation.width > 72 {
                            OrbisHaptics.selectionChanged()
                            hudRailSide = 1
                        }
                    }
                }
                .onEnded { _ in
                    UserDefaults.standard.set(hudRailSide, forKey: "orbis.rd.railSide")
                    UserDefaults.standard.set(hudRailYRatio, forKey: "orbis.rd.railYRatio")
                }
        )
        .position(x: xPos + railWidth / 2.0, y: topY + estimatedRailHeight / 2.0)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("remote-desktop-edge-quick-rail")
    }

    @ViewBuilder
    private func immersiveTopHud(palette: OrbisPalette, isLandscape: Bool) -> some View {
        let badge = desktop.transportBadge(activePath: store.activePath).replacingOccurrences(of: " · ", with: " ")
        let dotTone = desktop.isStreaming ? Color(hex: 0x4ADE80) : Color(hex: 0xFBBF24)

        HStack(spacing: 0) {
            // Pinned left navigation so Back is always reachable even on narrow widths
            hudIconButton(symbol: "arrow.left", label: L10n.tr("返回"), palette: palette, id: "remote-desktop-back") {
                leavePage()
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 2) {
                    // Zone 1: Connection Status/Settings & Control Mode
                    Button {
                        OrbisHaptics.selectionChanged()
                        settingsSheetOpen = true
                    } label: {
                        HStack(spacing: 6) {
                            OrbisStatusDot(tone: dotTone, working: desktop.isStarting && !desktop.isStreaming, hollow: !connected)
                            Text(badge)
                                .font(.orbisCaption(.semibold, mono: true))
                                .foregroundStyle(RemoteDesktopGlassTokens.hudOnDark)
                            Image(systemName: "slider.horizontal.3")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(RemoteDesktopGlassTokens.hudOnDarkMuted)
                        }
                        .padding(.horizontal, 10)
                        .frame(height: 34)
                        .background(RemoteDesktopGlassTokens.hudButtonFill, in: Capsule())
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(L10n.tr("远程桌面设置")) \(badge)")
                    .accessibilityIdentifier("remote-desktop-hud-settings")

                    if !desktop.controlEnabled {
                        Button {
                            OrbisHaptics.selectionChanged()
                            desktop.toggleControlMode()
                            scheduleHudAutoHide()
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "eye")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(Color(hex: 0xFBBF24))
                                Text(L10n.tr("仅查看"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(RemoteDesktopGlassTokens.hudOnDark)
                            }
                            .padding(.horizontal, 10)
                            .frame(height: 34)
                            .background(RemoteDesktopGlassTokens.hudButtonFill, in: Capsule())
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(!connected || !desktopSupported || desktop.stateSnapshot?.policy.enabled == false)
                        .accessibilityLabel(L10n.tr("操控"))
                        .accessibilityValue(L10n.tr("仅查看"))
                        .accessibilityAddTraits([.isToggle])
                        .accessibilityIdentifier("remote-desktop-control-latch")
                    }

                    if desktop.controlEnabled {
                        hudDivider()

                        // Zone 2A: Pointer & Gesture Tools
                        hudCustomGlyphButton(
                            glyph: desktop.pointerMode == .trackpad ? .trackpad : .directTouch,
                            label: desktop.pointerMode.localizedTitle,
                            active: false,
                            palette: palette,
                            id: "remote-desktop-hud-pointer"
                        ) {
                            OrbisHaptics.selectionChanged()
                            wheelModeLocked = false
                            let next: RemoteDesktopPointerMode = desktop.pointerMode == .trackpad ? .direct : .trackpad
                            desktop.setPointerMode(next)
                            showTransientToast(next == .trackpad ? L10n.tr("触控板模式") : L10n.tr("直点模式"))
                            scheduleHudAutoHide()
                        }

                        hudCustomGlyphButton(
                            glyph: .dragLock,
                            label: L10n.tr("拖拽"),
                            active: desktop.dragLocked,
                            palette: palette,
                            id: "remote-desktop-hud-drag"
                        ) {
                            OrbisHaptics.selectionChanged()
                            wheelModeLocked = false
                            desktop.toggleDragLock()
                            scheduleHudAutoHide()
                        }

                        hudCustomGlyphButton(
                            glyph: .scrollWheel,
                            label: L10n.tr("滚轮"),
                            active: wheelModeLocked,
                            palette: palette,
                            id: "remote-desktop-hud-wheel"
                        ) {
                            OrbisHaptics.selectionChanged()
                            if !wheelModeLocked && desktop.dragLocked {
                                desktop.setDragLocked(false)
                            }
                            wheelModeLocked.toggle()
                            scheduleHudAutoHide()
                        }

                        hudCustomGlyphButton(
                            glyph: .rightClick,
                            label: L10n.tr("右键"),
                            active: false,
                            palette: palette,
                            id: "remote-desktop-hud-right-click"
                        ) {
                            OrbisHaptics.selectionChanged()
                            desktop.sendTrackpadClick(button: "right")
                            scheduleHudAutoHide()
                        }

                        hudDivider()

                        // Zone 2B: Voice & Shortcuts (Keyboard & Chat live 1st-level on side rail, matching Android)
                        ZStack {
                            Image(systemName: voiceController.isActive ? "stop.fill" : "mic.fill")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(voiceController.isActive ? Color.white : RemoteDesktopGlassTokens.hudOnDark.opacity(0.90))
                                .frame(width: 34, height: 34)
                                .background(voiceController.isActive ? RemoteDesktopGlassTokens.hudDanger : Color.clear, in: Circle())
                                .frame(minWidth: 40, minHeight: 44)

                            RemoteDesktopVoiceTouchOverlay(
                                accessibilityLabel: L10n.tr(voiceController.isActive ? "结束语音输入" : "开始语音输入"),
                                accessibilityIdentifier: "remote-desktop-hud-voice",
                                isSelected: voiceController.isActive,
                                onPressStart: { handleVoicePressStart(anchor: .topHud) },
                                onPressDrag: { dx, dy in handleVoicePressDrag(dx: dx, dy: dy, anchor: .topHud) },
                                onPressRelease: { ms, dist, dx, dy in handleVoicePressRelease(elapsedMs: ms, maxDistPt: dist, dx: dx, dy: dy, anchor: .topHud) },
                                onPressCancel: { handleVoicePressCancel() },
                                onAccessibilityActivate: { handleVoiceAccessibilityActivate() }
                            )
                            .frame(width: 40, height: 44)
                        }

                        hudIconButton(
                            symbol: "command",
                            label: L10n.tr("组合键"),
                            active: inputPanel == .shortcuts,
                            palette: palette,
                            id: "remote-desktop-hud-shortcuts"
                        ) {
                            toggleShortcutsPanel()
                        }
                    } else {
                        hudDivider()
                    }

                    // Plain glass menu button (ZERO light-theme NeuButtonStyle white block!)
                    RemoteDesktopPlainMenuButton(
                        accessibilityLabel: L10n.tr("剪贴板"),
                        items: {
                            [
                                OrbisMenuItem(title: L10n.tr("读取电脑剪贴板"), symbol: "arrow.down.doc", identifier: "rd-clipboard-read") {
                                    OrbisHaptics.selectionChanged()
                                    _ = desktop.readHostClipboard()
                                    scheduleHudAutoHide()
                                },
                                OrbisMenuItem(
                                    title: L10n.tr("发送手机剪贴板"),
                                    symbol: "arrow.up.doc",
                                    disabled: !desktop.controlEnabled,
                                    identifier: "rd-clipboard-write"
                                ) {
                                    OrbisHaptics.selectionChanged()
                                    _ = desktop.writeHostClipboardFromSystem()
                                    scheduleHudAutoHide()
                                },
                                OrbisMenuItem(title: "", isDivider: true),
                            ] + fileInputMenuItems {
                                scheduleHudAutoHide()
                            }
                        }
                    ) {
                        Image(systemName: "doc.on.clipboard")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(RemoteDesktopGlassTokens.hudOnDark.opacity(0.90))
                            .frame(width: 34, height: 34)
                            .frame(minWidth: 40, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .disabled(desktop.clipboardBusy)
                    .accessibilityIdentifier("remote-desktop-hud-clipboard")

                    if supportsSharedWorkspace {
                        hudIconButton(
                            symbol: sharedWorkspaceState.isOpen ? "folder.fill" : "folder",
                            label: L10n.tr("电脑工作区"),
                            active: sharedWorkspaceState.isOpen,
                            palette: palette,
                            id: "remote-desktop-hud-workspace"
                        ) {
                            OrbisHaptics.selectionChanged()
                            sharedWorkspaceState.openHalf()
                            scheduleHudAutoHide()
                        }
                    }

                    hudDivider()

                    // Zone 3: Audio, Virtual Mic, Gesture Guide & Window Controls
                    hudIconButton(
                        symbol: desktop.audioEnabled ? "speaker.wave.2.fill" : "speaker.slash.fill",
                        label: desktop.audioEnabled ? L10n.tr("静音电脑声音") : L10n.tr("开启电脑声音"),
                        active: desktop.audioEnabled,
                        palette: palette,
                        id: "remote-desktop-hud-audio"
                    ) {
                        OrbisHaptics.selectionChanged()
                        desktop.toggleAudio()
                        scheduleHudAutoHide()
                    }

                    if desktop.controlEnabled && (desktop.isMicSupported || desktop.micEnabled) {
                        hudIconButton(
                            symbol: "headphones",
                            label: desktop.micEnabled ? L10n.tr("关闭电脑麦克风") : L10n.tr("手机作为电脑麦克风"),
                            active: desktop.micEnabled,
                            palette: palette,
                            id: "remote-desktop-hud-mic"
                        ) {
                            OrbisHaptics.selectionChanged()
                            desktop.toggleVirtualMic()
                            scheduleHudAutoHide()
                        }
                    }

                    if desktop.controlEnabled {
                        hudIconButton(
                            symbol: gestureGuideVisible ? "xmark" : "questionmark.circle",
                            label: L10n.tr("手势说明"),
                            active: gestureGuideVisible,
                            palette: palette,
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
                        palette: palette,
                        id: "remote-desktop-fullscreen-exit"
                    ) {
                        toggleImmersive(currentIsLandscape: isLandscape)
                    }
                }
                .padding(.horizontal, 2)
                .padding(.vertical, 2)
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)

            // Pinned right collapse so hiding the HUD is always 1 tap away
            hudIconButton(
                symbol: "chevron.up",
                label: L10n.tr("收起工具栏"),
                palette: palette,
                id: "remote-desktop-hud-hide"
            ) {
                hudAutoHideTask?.cancel()
                withAnimation(motionAnimation) {
                    hudVisible = false
                }
            }
        }
        .padding(.horizontal, 4)
        .background(RemoteDesktopGlassTokens.hudGlassFill, in: Capsule())
        .clipShape(Capsule())
        .overlay(Capsule().strokeBorder(RemoteDesktopGlassTokens.hudGlassBorder, lineWidth: 0.85))
        .shadow(color: .black.opacity(0.36), radius: 14, y: 6)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private func hudDivider() -> some View {
        Rectangle()
            .fill(RemoteDesktopGlassTokens.hudDivider)
            .frame(width: 1, height: 18)
            .padding(.horizontal, 3)
    }

    @ViewBuilder
    private func hudIconButton(
        symbol: String,
        label: String,
        active: Bool = false,
        palette: OrbisPalette,
        id: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(active ? palette.onAccent : RemoteDesktopGlassTokens.hudOnDark.opacity(0.90))
                .frame(width: 34, height: 34)
                .background(active ? palette.accent : Color.clear, in: Circle())
                .frame(minWidth: 40, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityIdentifier(id)
    }

    @ViewBuilder
    private func hudCustomGlyphButton(
        glyph: RemoteDesktopGlyph.Kind,
        label: String,
        active: Bool = false,
        palette: OrbisPalette,
        id: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            RemoteDesktopGlyph(kind: glyph, size: 16)
                .foregroundStyle(active ? palette.onAccent : RemoteDesktopGlassTokens.hudOnDark.opacity(0.90))
                .frame(width: 34, height: 34)
                .background(active ? palette.accent : Color.clear, in: Circle())
                .frame(minWidth: 40, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityIdentifier(id)
    }

    @ViewBuilder
    private func immersiveBottomInputTray(
        palette: OrbisPalette,
        activePanel: RemoteDesktopInputPanel,
        compact: Bool
    ) -> some View {
        let singleRowIme = activePanel == .systemIme
        VStack(spacing: compact ? 4 : 6) {
            if desktop.fileInputBusy {
                fileInputProgressRow(palette: palette, darkGlass: true)
            }
            if !singleRowIme {
                inputModeHeaderBar(activePanel: activePanel, palette: palette, darkGlass: true)
            }
            if quickTextMode && activePanel == .systemIme {
                quickTextInputRow(palette: palette, darkGlass: true)
            }
            switch activePanel {
            case .pcKeyboard:
                pcKeyboardPanelView(palette: palette, darkGlass: true, compact: compact)
            case .shortcuts:
                shortcutsPanelView(palette: palette, darkGlass: true, compact: compact)
            case .systemIme, .none:
                keycapScrollStrip(palette: palette, darkGlass: true, singleRowIme: singleRowIme)
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, singleRowIme ? 4 : 5)
        .background(RemoteDesktopGlassTokens.hudDockFill, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(RemoteDesktopGlassTokens.hudGlassBorder, lineWidth: 0.85))
        .shadow(color: .black.opacity(0.4), radius: 12, y: 4)
    }

    private func fileInputMenuItems(afterSelect: (() -> Void)? = nil) -> [OrbisMenuItem] {
        let locked = !desktop.controlEnabled || desktop.fileInputBusy
        var items: [OrbisMenuItem] = []
        if supportsSharedWorkspace {
            let activeDocName = desktop.isStageModeActive
                ? stageActiveDocumentDisplayName(desktop.currentStageDocumentPath)
                : nil
            let workspaceTitle = if let activeDocName, !activeDocName.isEmpty {
                "\(L10n.tr("电脑工作区")) · \(activeDocName)"
            } else {
                L10n.tr("电脑工作区")
            }
            items.append(
                OrbisMenuItem(
                    title: workspaceTitle,
                    symbol: sharedWorkspaceState.isOpen ? "folder.fill" : "folder",
                    checked: sharedWorkspaceState.isOpen,
                    identifier: "rd-open-shared-workspace"
                ) {
                    OrbisHaptics.selectionChanged()
                    afterSelect?()
                    sharedWorkspaceState.openHalf()
                }
            )
            items.append(OrbisMenuItem(title: "", isDivider: true))
        }
        items.append(
            OrbisMenuItem(
                title: L10n.tr("识别屏幕码"),
                symbol: "qrcode",
                disabled: previewMode || screenQrScanning,
                identifier: "rd-scan-screen-qr"
            ) {
                OrbisHaptics.selectionChanged()
                afterSelect?()
                triggerScreenQrScan()
            }
        )
        items.append(OrbisMenuItem(title: "", isDivider: true))
        if UIImagePickerController.isSourceTypeAvailable(.camera) {
            items.append(
                OrbisMenuItem(
                    title: L10n.tr("拍照上传"),
                    symbol: "camera",
                    disabled: locked,
                    identifier: "rd-file-input-camera"
                ) {
                    OrbisHaptics.selectionChanged()
                    afterSelect?()
                    pendingFilePasteMode = "auto"
                    cameraPickerOpen = true
                }
            )
        }
        items.append(contentsOf: [
            OrbisMenuItem(
                title: L10n.tr("相册图片"),
                symbol: "photo.on.rectangle",
                disabled: locked,
                identifier: "rd-file-input-photos"
            ) {
                OrbisHaptics.selectionChanged()
                afterSelect?()
                pendingFilePasteMode = "auto"
                photoPickerOpen = true
            },
            OrbisMenuItem(
                title: L10n.tr("选择文件"),
                symbol: "doc",
                disabled: locked,
                identifier: "rd-file-input-files"
            ) {
                OrbisHaptics.selectionChanged()
                afterSelect?()
                pendingFilePasteMode = "auto"
                fileImporterOpen = true
            },
        ])
        if UIPasteboard.general.hasImages {
            items.append(
                OrbisMenuItem(
                    title: L10n.tr("手机剪贴板图片"),
                    symbol: "doc.on.clipboard",
                    disabled: locked,
                    identifier: "rd-file-input-clipboard-image"
                ) {
                    OrbisHaptics.selectionChanged()
                    afterSelect?()
                    sendPasteboardImageToRemoteInput()
                }
            )
        }
        items.append(
            OrbisMenuItem(
                title: L10n.tr("仅输入文件路径"),
                symbol: "terminal",
                disabled: locked,
                identifier: "rd-file-input-path-only"
            ) {
                OrbisHaptics.selectionChanged()
                afterSelect?()
                pendingFilePasteMode = "path_text"
                fileImporterOpen = true
            }
        )
        return items
    }

    private func triggerScreenQrScan() {
        guard !screenQrScanning else { return }
        guard let viewportImage = desktop.captureVisibleViewportCGImage() else {
            showTransientToast(L10n.tr("当前尚无远程画面"))
            return
        }
        screenQrScanning = true
        Task.detached(priority: .userInitiated) {
            let outcome = ScreenQrRecognizer.scan(viewportImage: viewportImage)
            await MainActor.run {
                screenQrScanning = false
                switch outcome {
                case .single(let item):
                    OrbisHaptics.commit()
                    screenQrResult = ScreenQrResultSheetPresentation(
                        selectedItem: item,
                        fallbackPaddedImage: nil,
                        viewportImage: viewportImage,
                        allItems: [item]
                    )
                case .multiple(let vpImg, let items):
                    OrbisHaptics.selectionChanged()
                    screenQrMultiSelect = ScreenQrMultiSelectPresentation(
                        viewportImage: vpImg,
                        items: items
                    )
                case .fallback(let vpImg, let padded):
                    OrbisHaptics.selectionChanged()
                    screenQrResult = ScreenQrResultSheetPresentation(
                        selectedItem: nil,
                        fallbackPaddedImage: padded,
                        viewportImage: vpImg,
                        allItems: []
                    )
                }
            }
        }
    }

    private func handleCapturedCameraImage(_ image: UIImage) {
        Task.detached(priority: .userInitiated) {
            guard let data = image.jpegData(compressionQuality: 0.90) else {
                await MainActor.run {
                    showTransientToast(L10n.tr("无法读取所选照片"))
                }
                return
            }
            let dir = FileManager.default.temporaryDirectory
                .appendingPathComponent("orbis-rd-camera-\(UUID().uuidString)", isDirectory: true)
            do {
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                let filename = "camera_\(Int(Date().timeIntervalSince1970 * 1000)).jpg"
                let dst = dir.appendingPathComponent(filename)
                try data.write(to: dst, options: .atomic)
                let staged = RemoteDesktopStagedInputFile(
                    fileURL: dst,
                    displayName: filename,
                    cleanupURLs: [dir]
                )
                await MainActor.run {
                    desktop.sendFilesToRemoteInput([staged], pasteMode: "auto") { res in
                        if case .success = res {
                            let msg = !desktop.lastFileInputPasted
                                ? L10n.tr("已写入电脑剪贴板")
                                : L10n.tr("已输入到电脑")
                            showTransientToast(msg)
                        }
                    }
                }
            } catch {
                await MainActor.run {
                    showTransientToast(L10n.tr("无法读取所选照片"))
                }
            }
        }
    }

    private func handleCapturedSignaturePng(_ data: Data) {
        Task.detached(priority: .userInitiated) {
            let dir = FileManager.default.temporaryDirectory
                .appendingPathComponent("orbis-rd-signature-\(UUID().uuidString)", isDirectory: true)
            do {
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                let filename = "signature_\(Int(Date().timeIntervalSince1970 * 1000)).png"
                let dst = dir.appendingPathComponent(filename)
                try data.write(to: dst, options: .atomic)
                let staged = RemoteDesktopStagedInputFile(
                    fileURL: dst,
                    displayName: filename,
                    cleanupURLs: [dir]
                )
                await MainActor.run {
                    desktop.sendFilesToRemoteInput([staged], pasteMode: "auto") { res in
                        if case .success = res {
                            showTransientToast(L10n.tr("签名已粘贴到电脑"))
                        }
                    }
                }
            } catch {
                await MainActor.run {
                    showTransientToast(L10n.tr("导出签名失败"))
                }
            }
        }
    }

    private func handlePickedPhotos(_ items: [PhotosPickerItem], pasteMode: String) {
        let selected = Array(items.prefix(16))
        guard !selected.isEmpty else { return }
        Task.detached(priority: .userInitiated) {
            var staged: [RemoteDesktopStagedInputFile] = []
            for item in selected {
                if Task.isCancelled { break }
                if let copied = try? await item.loadTransferable(type: RemoteDesktopPickedPhotoFile.self) {
                    staged.append(
                        RemoteDesktopStagedInputFile(
                            fileURL: copied.fileURL,
                            displayName: copied.fileURL.lastPathComponent,
                            cleanupURLs: [copied.directory]
                        )
                    )
                }
            }
            await MainActor.run {
                guard !staged.isEmpty else {
                    showTransientToast(L10n.tr("无法读取所选照片"))
                    return
                }
                desktop.sendFilesToRemoteInput(staged, pasteMode: pasteMode) { res in
                    if case .success(let paths) = res {
                        let msg = !desktop.lastFileInputPasted
                            ? L10n.tr("已写入电脑剪贴板")
                            : (pasteMode == "path_text"
                                ? L10n.tr("已输入文件路径到电脑")
                                : (paths.count > 1 ? L10n.tr("已输入 {0} 个文件到电脑", paths.count) : L10n.tr("已输入到电脑")))
                        showTransientToast(msg)
                    }
                }
            }
        }
    }

    private func handleImportedFileURLs(_ urls: [URL], pasteMode: String) {
        let selected = Array(urls.prefix(16))
        guard !selected.isEmpty else { return }
        Task.detached(priority: .userInitiated) {
            var staged: [RemoteDesktopStagedInputFile] = []
            for url in selected {
                let accessed = url.startAccessingSecurityScopedResource()
                defer { if accessed { url.stopAccessingSecurityScopedResource() } }
                let dir = FileManager.default.temporaryDirectory
                    .appendingPathComponent("orbis-rd-doc-\(UUID().uuidString)", isDirectory: true)
                do {
                    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                    let name = url.lastPathComponent.isEmpty ? "file.dat" : url.lastPathComponent
                    let dst = dir.appendingPathComponent(name)
                    try FileManager.default.copyItem(at: url, to: dst)
                    staged.append(
                        RemoteDesktopStagedInputFile(
                            fileURL: dst,
                            displayName: name,
                            cleanupURLs: [dir]
                        )
                    )
                } catch {
                    try? FileManager.default.removeItem(at: dir)
                }
            }
            await MainActor.run {
                guard !staged.isEmpty else {
                    showTransientToast(L10n.tr("文件输入失败"))
                    return
                }
                desktop.sendFilesToRemoteInput(staged, pasteMode: pasteMode) { res in
                    if case .success(let paths) = res {
                        let msg = !desktop.lastFileInputPasted
                            ? L10n.tr("已写入电脑剪贴板")
                            : (pasteMode == "path_text"
                                ? L10n.tr("已输入文件路径到电脑")
                                : (paths.count > 1 ? L10n.tr("已输入 {0} 个文件到电脑", paths.count) : L10n.tr("已输入到电脑")))
                        showTransientToast(msg)
                    }
                }
            }
        }
    }

    private func sendPasteboardImageToRemoteInput() {
        Task.detached(priority: .userInitiated) {
            guard let image = UIPasteboard.general.image else {
                await MainActor.run {
                    showTransientToast(L10n.tr("手机剪贴板为空"))
                }
                return
            }
            let hasAlpha: Bool = {
                guard let alphaInfo = image.cgImage?.alphaInfo else { return false }
                switch alphaInfo {
                case .first, .last, .premultipliedFirst, .premultipliedLast, .alphaOnly:
                    return true
                case .none, .noneSkipFirst, .noneSkipLast:
                    return false
                @unknown default:
                    return false
                }
            }()
            let usePng = hasAlpha
            let encodedData = usePng ? image.pngData() : image.jpegData(compressionQuality: 0.90)
            guard let imageData = encodedData, !imageData.isEmpty else {
                await MainActor.run {
                    showTransientToast(L10n.tr("手机剪贴板为空"))
                }
                return
            }
            let fileName = usePng ? "clipboard.png" : "clipboard.jpg"
            let mimeType = usePng ? "image/png" : "image/jpeg"
            let dir = FileManager.default.temporaryDirectory
                .appendingPathComponent("orbis-rd-clipimg-\(UUID().uuidString)", isDirectory: true)
            do {
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                let dst = dir.appendingPathComponent(fileName)
                try imageData.write(to: dst, options: .atomic)
                await MainActor.run {
                    desktop.sendFilesToRemoteInput(
                        [RemoteDesktopStagedInputFile(fileURL: dst, displayName: fileName, mimeType: mimeType, cleanupURLs: [dir])],
                        pasteMode: "auto"
                    ) { res in
                        if case .success = res {
                            showTransientToast(desktop.lastFileInputPasted ? L10n.tr("已输入到电脑") : L10n.tr("已写入电脑剪贴板"))
                        }
                    }
                }
            } catch {
                try? FileManager.default.removeItem(at: dir)
                await MainActor.run {
                    showTransientToast(L10n.tr("文件输入失败"))
                }
            }
        }
    }

    @ViewBuilder
    private func fileInputProgressRow(palette: OrbisPalette, darkGlass: Bool) -> some View {
        let darkHud = darkHudPalette(for: palette)
        let pct = Int(((desktop.fileInputProgress ?? 0) * 100.0).rounded())
        let label = L10n.tr("正在输入 {0}…", desktop.fileInputLabel ?? L10n.tr("文件")) + " (\(min(100, max(0, pct)))%)"
        HStack(spacing: 8) {
            ProgressView()
                .controlSize(.small)
                .tint(darkGlass ? darkHud.text : palette.accent)
            Text(label)
                .font(.orbisCaption())
                .foregroundStyle(darkGlass ? darkHud.text : palette.text)
                .lineLimit(1)
            Spacer(minLength: 4)
            Button {
                OrbisHaptics.selectionChanged()
                desktop.cancelFileInput(sendCancel: true)
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 14))
                    .foregroundStyle(darkGlass ? darkHud.secondary : palette.secondary)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.tr("取消"))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background((darkGlass ? Color.white.opacity(0.10) : palette.accent.opacity(0.10)), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .accessibilityIdentifier("remote-desktop-file-input-progress")
    }

    @ViewBuilder
    private func quickTextInputRow(palette: OrbisPalette, darkGlass: Bool) -> some View {
        let darkHud = darkHudPalette(for: palette)
        let canSend = !quickTextDraft.isEmpty
        HStack(spacing: 5) {
            if darkGlass {
                RemoteDesktopPlainMenuButton(
                    accessibilityLabel: L10n.tr("输入图片或文件"),
                    items: { fileInputMenuItems() }
                ) {
                    Image(systemName: "plus")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(desktop.fileInputBusy ? RemoteDesktopGlassTokens.hudOnDarkMuted.opacity(0.45) : RemoteDesktopGlassTokens.hudOnDark.opacity(0.92))
                        .frame(width: 34, height: 34)
                        .background(RemoteDesktopGlassTokens.hudButtonFill, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                }
                .disabled(desktop.fileInputBusy || !desktop.controlEnabled)
                .accessibilityIdentifier("remote-desktop-input-attach")
            } else {
                OrbisMenuButton(
                    accessibilityLabel: L10n.tr("输入图片或文件"),
                    items: { fileInputMenuItems() }
                ) {
                    Image(systemName: "plus")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(desktop.fileInputBusy ? palette.faint : palette.text)
                        .frame(width: 34, height: 34)
                        .contentShape(Rectangle())
                }
                .disabled(desktop.fileInputBusy || !desktop.controlEnabled)
                .accessibilityIdentifier("remote-desktop-input-attach")
            }

            HStack(spacing: 6) {
                TextField(L10n.tr("输入或语音转文字，发到电脑…"), text: $quickTextDraft)
                    .font(.orbisCaption())
                    .foregroundStyle(darkGlass ? RemoteDesktopGlassTokens.hudOnDark : palette.text)
                    .focused($quickTextFocused)
                    .submitLabel(.send)
                    .onSubmit { sendQuickTextDraft(pressEnter: true) }
                    .autocorrectionDisabled(false)
                    .textInputAutocapitalization(.never)
                    .accessibilityIdentifier("remote-desktop-quick-text-input")

                if quickTextDraft.isEmpty {
                    Button {
                        if let clip = UIPasteboard.general.string, !clip.isEmpty {
                            quickTextDraft += clip
                        }
                    } label: {
                        Text(L10n.tr("粘贴"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(darkGlass ? RemoteDesktopGlassTokens.hudOnDark.opacity(0.88) : palette.accent)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 2)
                    }
                    .buttonStyle(.plain)
                } else {
                    Button {
                        quickTextDraft = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 14))
                            .foregroundStyle(darkGlass ? RemoteDesktopGlassTokens.hudOnDarkMuted : palette.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 10)
            .frame(minHeight: 34)
            .background((darkGlass ? Color.white.opacity(0.10) : palette.lift.opacity(0.6)), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder((darkGlass ? RemoteDesktopGlassTokens.hudGlassBorder : palette.outline.opacity(0.75)), lineWidth: 0.75))

            Button {
                sendQuickTextDraft(pressEnter: false)
            } label: {
                Text(L10n.tr("发送"))
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(canSend ? (darkGlass ? RemoteDesktopGlassTokens.hudOnDark : palette.accent) : (darkGlass ? RemoteDesktopGlassTokens.hudOnDarkMuted.opacity(0.45) : palette.faint))
                    .padding(.horizontal, 9)
                    .frame(height: 34)
                    .background((canSend ? (darkGlass ? RemoteDesktopGlassTokens.hudButtonActiveFill : palette.accent.opacity(0.16)) : (darkGlass ? RemoteDesktopGlassTokens.hudButtonFill.opacity(0.6) : palette.lift.opacity(0.4))), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .accessibilityIdentifier("remote-desktop-quick-text-send")

            Button {
                sendQuickTextDraft(pressEnter: true)
            } label: {
                Image(systemName: "return")
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(canSend ? palette.onAccent : (darkGlass ? RemoteDesktopGlassTokens.hudOnDark.opacity(0.85) : palette.text))
                    .frame(width: 34, height: 34)
                    .background((canSend ? palette.accent : (darkGlass ? RemoteDesktopGlassTokens.hudButtonFill : palette.lift.opacity(0.55))), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.tr("发送并回车"))
            .accessibilityIdentifier("remote-desktop-quick-text-enter")
        }
        .accessibilityIdentifier("remote-desktop-quick-text-row")
    }

    // MARK: - Shared Controls & Settings Sheet

    @ViewBuilder
    private func controlModePill(palette: OrbisPalette) -> some View {
        let active = desktop.controlEnabled
        Button {
            OrbisHaptics.selectionChanged()
            if active {
                inputPanel = .none
                directKeyboardActive = false
                composingPreview = ""
                wheelModeLocked = false
            }
            desktop.toggleControlMode()
        } label: {
            HStack(spacing: 5) {
                Image(systemName: active ? "cursorarrow.click" : "eye")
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
                    if desktop.supportsDesktopStage {
                        VStack(alignment: .leading, spacing: 10) {
                            Text(L10n.tr("视图"))
                                .font(.orbisCaption(.semibold))
                                .foregroundStyle(palette.secondary)

                            HStack(spacing: 8) {
                                Button {
                                    OrbisHaptics.selectionChanged()
                                    settingsSheetOpen = false
                                    desktop.setStageMode(.stage)
                                } label: {
                                    Text(L10n.tr("原生模式"))
                                        .font(.orbisLabel(.semibold))
                                        .foregroundStyle(desktop.isStageModeActive ? palette.accent : palette.text)
                                        .frame(maxWidth: .infinity, minHeight: 42)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(NeuButtonStyle(selected: desktop.isStageModeActive, radius: 12))

                                Button {
                                    OrbisHaptics.selectionChanged()
                                    settingsSheetOpen = false
                                    desktop.setStageMode(.desktop)
                                } label: {
                                    Text(L10n.tr("桌面模式"))
                                        .font(.orbisLabel(.semibold))
                                        .foregroundStyle(!desktop.isStageModeActive ? palette.accent : palette.text)
                                        .frame(maxWidth: .infinity, minHeight: 42)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(NeuButtonStyle(selected: !desktop.isStageModeActive, radius: 12))
                            }
                        }
                    }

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
                        Text(L10n.tr("分辨率"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.secondary)

                        let resTiers: [(dim: Int?, label: String)] = [
                            (nil, L10n.tr("自动")),
                            (1280, "720P"),
                            (1920, "1080P"),
                            (2560, "2K"),
                            (3840, "4K"),
                        ]
                        HStack(spacing: 6) {
                            ForEach(resTiers, id: \.label) { item in
                                let selected = desktop.selectedMaxDimension == item.dim
                                Button {
                                    OrbisHaptics.selectionChanged()
                                    desktop.setMaxDimension(item.dim)
                                } label: {
                                    Text(item.label)
                                        .font(.orbisLabel(.semibold))
                                        .foregroundStyle(selected ? palette.accent : palette.text)
                                        .lineLimit(1)
                                        .frame(maxWidth: .infinity, minHeight: 42)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(NeuButtonStyle(selected: selected, radius: 12))
                                .accessibilityAddTraits(selected ? .isSelected : [])
                                .accessibilityIdentifier("remote-desktop-res-\(item.dim.map(String.init) ?? "auto")")
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 10) {
                        Text(L10n.tr("帧率"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.secondary)

                        let fpsTiers: [(fps: Int?, label: String)] = [
                            (nil, L10n.tr("自动")),
                            (30, "30"),
                            (60, "60"),
                            (90, "90"),
                            (120, "120"),
                        ]
                        HStack(spacing: 6) {
                            ForEach(fpsTiers, id: \.label) { item in
                                let selected = desktop.selectedMaxFps == item.fps
                                Button {
                                    OrbisHaptics.selectionChanged()
                                    desktop.setMaxFps(item.fps)
                                } label: {
                                    Text(item.label)
                                        .font(.orbisLabel(.semibold))
                                        .foregroundStyle(selected ? palette.accent : palette.text)
                                        .lineLimit(1)
                                        .frame(maxWidth: .infinity, minHeight: 42)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(NeuButtonStyle(selected: selected, radius: 12))
                                .accessibilityAddTraits(selected ? .isSelected : [])
                                .accessibilityIdentifier("remote-desktop-fps-\(item.fps.map(String.init) ?? "auto")")
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 10) {
                        Text(L10n.tr("操控模式"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.secondary)

                        let hostBlocksInput = desktop.stateSnapshot?.policy.allowInput == false
                        let viewOnlyActive = !desktop.controlEnabled
                        let canToggleViewOnly = connected && desktopSupported && desktop.stateSnapshot?.policy.enabled != false && !hostBlocksInput

                        HStack(spacing: 12) {
                            Image(systemName: "eye")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(viewOnlyActive ? palette.accent : palette.secondary)
                                .frame(width: 22)

                            VStack(alignment: .leading, spacing: 2) {
                                Text(L10n.tr("仅查看模式"))
                                    .font(.orbisLabel(.semibold))
                                    .foregroundStyle(palette.text)
                                Text(hostBlocksInput ? L10n.tr("电脑端未开启远程操控权限") : L10n.tr("开启后暂停触控与键盘输入，防止观看时误触"))
                                    .font(.orbisCaption())
                                    .foregroundStyle(palette.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }

                            Spacer(minLength: 4)

                            Toggle("", isOn: Binding(
                                get: { viewOnlyActive },
                                set: { wantViewOnly in
                                    OrbisHaptics.selectionChanged()
                                    if wantViewOnly {
                                        inputPanel = .none
                                        directKeyboardActive = false
                                        quickTextFocused = false
                                        composingPreview = ""
                                        wheelModeLocked = false
                                    }
                                    desktop.setControlEnabled(!wantViewOnly)
                                }
                            ))
                            .labelsHidden()
                            .tint(palette.accent)
                            .disabled(!canToggleViewOnly)
                            .accessibilityIdentifier("remote-desktop-settings-view-only")
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .neuSurface(inset: viewOnlyActive, radius: 14, intensity: 0.4)

                        let canToggleVirtualMic = connected && desktopSupported && desktop.controlEnabled && !hostBlocksInput && desktop.stateSnapshot?.micSupported != false
                        HStack(spacing: 12) {
                            Image(systemName: "headphones")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(desktop.micEnabled ? palette.success : palette.secondary)
                                .frame(width: 22)

                            VStack(alignment: .leading, spacing: 2) {
                                Text(L10n.tr("手机作为电脑麦克风"))
                                    .font(.orbisLabel(.semibold))
                                    .foregroundStyle(palette.text)
                                let micDesc: String = {
                                    if desktop.stateSnapshot?.micSupported == false {
                                        return L10n.tr("电脑端内置虚拟麦克风未就绪，点击重新检测")
                                    }
                                    if desktop.micEnabled, let dev = desktop.micDeviceName {
                                        return L10n.tr("正在实时传声至 {0}", dev)
                                    }
                                    if let dev = desktop.micDeviceName {
                                        return L10n.tr("开启后电脑微信/会议/浏览器可直接听见手机麦克风（{0}）", dev)
                                    }
                                    return L10n.tr("开启后将手机麦克风实时作为电脑系统输入设备")
                                }()
                                Text(micDesc)
                                    .font(.orbisCaption())
                                    .foregroundStyle(palette.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }

                            Spacer(minLength: 4)

                            Toggle("", isOn: Binding(
                                get: { desktop.micEnabled },
                                set: { wantMic in
                                    OrbisHaptics.selectionChanged()
                                    desktop.setMicEnabled(wantMic)
                                }
                            ))
                            .labelsHidden()
                            .tint(palette.accent)
                            .disabled(!(canToggleVirtualMic || desktop.micEnabled))
                            .accessibilityIdentifier("remote-desktop-settings-virtual-mic")
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .neuSurface(inset: desktop.micEnabled, radius: 14, intensity: 0.4)
                    }

                    VStack(alignment: .leading, spacing: 10) {
                        Text(L10n.tr("传输方式"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.secondary)

                        let resolvedSize = desktop.frameSize.width > 0 && desktop.frameSize.height > 0
                            ? desktop.frameSize
                            : CGSize(width: desktop.activeDisplay?.width ?? 0, height: desktop.activeDisplay?.height ?? 0)
                        let detailText: String = {
                            var parts: [String] = []
                            let w = Int(resolvedSize.width.rounded())
                            let h = Int(resolvedSize.height.rounded())
                            if w > 0 && h > 0 { parts.append("\(w)×\(h)") }
                            if let fps = desktop.fps, fps > 0 { parts.append("\(fps)fps") }
                            if let rtt = desktop.rttMs { parts.append("\(rtt)ms") }
                            return parts.joined(separator: " · ")
                        }()

                        HStack(spacing: 10) {
                            OrbisStatusDot(
                                tone: desktop.isStreaming ? palette.success : palette.warning,
                                working: desktop.isStarting && !desktop.isStreaming,
                                hollow: !connected
                            )
                            VStack(alignment: .leading, spacing: 2) {
                                Text(desktop.transportBadge(activePath: store.activePath).replacingOccurrences(of: " · ", with: " "))
                                    .font(.orbisLabel(.semibold, mono: true))
                                    .foregroundStyle(palette.text)
                                if !detailText.isEmpty {
                                    Text(detailText)
                                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                                        .foregroundStyle(palette.secondary)
                                }
                            }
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
        let awaitingConnectionOrNegotiation = (!connected || !desktopSupported) && (isConnectingOrNegotiating || desktop.isStarting)
        let isBlockedEmpty = (!awaitingConnectionOrNegotiation && (!connected || !desktopSupported)) || desktop.stateSnapshot?.policy.enabled == false

        ZStack {
            if isBlockedEmpty && !isImmersive {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(palette.base)
                    .neuSurface(inset: true, radius: cornerRadius, intensity: 0.45)
            } else {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(darkHud.base)
            }

            if awaitingConnectionOrNegotiation {
                VStack(spacing: 14) {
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
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 20)
                .background(darkHud.lift.opacity(0.65), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(darkHud.outline.opacity(0.75), lineWidth: 0.75))
            } else if !connected {
                VStack(spacing: 14) {
                    OrbisEmptyState(symbol: "desktopcomputer", title: L10n.tr("电脑尚未连接"))
                    OrbisTextButton(title: L10n.tr("重新连接"), symbol: "arrow.clockwise") {
                        store.refresh()
                    }
                }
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
                            if isImmersive, let err = desktop.statusError, !err.isEmpty {
                                Text(err)
                                    .font(.orbisCaption())
                                    .foregroundStyle(darkHud.secondary)
                                    .multilineTextAlignment(.center)
                                    .frame(maxWidth: 280)
                            }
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
                ZStack {
                    Color.black.opacity(0.32)
                        .contentShape(Rectangle())
                        .onTapGesture {
                            withAnimation(motionAnimation) { gestureGuideVisible = false }
                        }
                    gestureGuideOverlay(darkHud: darkHud)
                        .padding(14)
                }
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
            let isDirectPath = desktop.udpDirectActive || desktop.stateSnapshot?.transportMode == .udpP2P || store.activePath == "lan"
            let routeLabel = isDirectPath ? L10n.tr("直连") : L10n.tr("中继")
            let targetFps = desktop.stateSnapshot?.targetFps ?? desktop.selectedMaxFps ?? (isDirectPath ? 60 : 30)
            let resolvedSize = desktop.frameSize.width > 0 && desktop.frameSize.height > 0
                ? desktop.frameSize
                : CGSize(width: desktop.activeDisplay?.width ?? 0, height: desktop.activeDisplay?.height ?? 0)
            // Align with Android: in immersive mode, show telemetry only when HUD is expanded so all 4 corners stay clean.
            let showStats = (desktop.isStreaming || desktop.isStarting) && (!isImmersive || hudVisible)
            let telemetryText = showStats
                ? formatRemoteDesktopTelemetryLabel(
                    width: Int(resolvedSize.width.rounded()),
                    height: Int(resolvedSize.height.rounded()),
                    fps: desktop.fps,
                    rttMs: desktop.rttMs,
                    targetFps: targetFps,
                    routeLabel: routeLabel
                )
                : nil

            if zoomScale > 1.02 || telemetryText != nil {
                HStack(spacing: 6) {
                    if zoomScale > 1.02 {
                        let zoomText = String(format: "%.1fx", locale: Locale(identifier: "en_US_POSIX"), Double(zoomScale))
                        Button {
                            OrbisHaptics.selectionChanged()
                            zoomScale = 1.0
                            resetZoomToken += 1
                        } label: {
                            Text(zoomText)
                                .font(.orbisCaption(.semibold, mono: true))
                                .foregroundStyle(RemoteDesktopGlassTokens.hudOnDark)
                                .padding(.horizontal, 11)
                                .frame(minHeight: 32)
                                .background(RemoteDesktopGlassTokens.hudGlassFill, in: Capsule())
                                .overlay(Capsule().strokeBorder(RemoteDesktopGlassTokens.hudGlassBorder, lineWidth: 0.75))
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("\(L10n.tr("重置缩放")) \(zoomText)")
                        .accessibilityIdentifier("remote-desktop-zoom-reset")
                    }

                    if let telemetryText {
                        let latencyColor: Color = {
                            guard let rtt = desktop.rttMs else { return Color.white.opacity(0.55) }
                            if rtt < 40 { return Color(red: 0.29, green: 0.87, blue: 0.50) }
                            if rtt <= 100 { return Color(red: 0.98, green: 0.75, blue: 0.14) }
                            return Color(red: 0.97, green: 0.44, blue: 0.44)
                        }()
                        HStack(spacing: 5) {
                            Circle()
                                .fill(latencyColor)
                                .frame(width: 6, height: 6)
                            Text(telemetryText)
                                .font(.system(size: 10, weight: .medium, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(RemoteDesktopGlassTokens.hudOnDark.opacity(0.92))
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(RemoteDesktopGlassTokens.hudGlassFill, in: Capsule())
                        .overlay(Capsule().strokeBorder(RemoteDesktopGlassTokens.hudGlassBorder, lineWidth: 0.75))
                        .allowsHitTesting(false)
                        .accessibilityIdentifier("remote-desktop-stats-pill")
                    }
                }
                .padding(8)
            }
        }
        .overlay(alignment: .top) {
            let modeState: (text: String, dismiss: (() -> Void)?)? = {
                if !composingPreview.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    return (composingPreview, nil)
                }
                if desktop.dragLocked {
                    return (L10n.tr("拖拽锁定中 · 滑动拖拽 / 轻点释放"), {
                        OrbisHaptics.selectionChanged()
                        desktop.setDragLocked(false)
                    })
                }
                if wheelModeLocked {
                    return (L10n.tr("单指滚轮中 · 单指上下滑动滚动"), {
                        OrbisHaptics.selectionChanged()
                        wheelModeLocked = false
                    })
                }
                if let toast = transientModeToast, !toast.isEmpty {
                    return (toast, nil)
                }
                return nil
            }()
            if let modeState {
                Group {
                    if let dismiss = modeState.dismiss {
                        Button(action: dismiss) {
                            HStack(spacing: 6) {
                                Text(modeState.text)
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(darkHud.text)
                                    .lineLimit(1)
                                Image(systemName: "xmark")
                                    .font(.system(size: 10, weight: .bold))
                                    .foregroundStyle(darkHud.secondary)
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(darkHud.base.opacity(0.90), in: Capsule())
                            .overlay(Capsule().strokeBorder(darkHud.outline.opacity(0.85), lineWidth: 0.85))
                        }
                        .buttonStyle(.plain)
                    } else {
                        Text(modeState.text)
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(darkHud.text)
                            .lineLimit(1)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 5)
                            .background(darkHud.base.opacity(0.88), in: Capsule())
                            .overlay(Capsule().strokeBorder(darkHud.outline.opacity(0.85), lineWidth: 0.75))
                            .allowsHitTesting(false)
                    }
                }
                .padding(.top, isImmersive ? 58 : 10)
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
        .accessibilityElement(children: .contain)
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
        VStack(alignment: .leading, spacing: 9) {
            HStack {
                Text(L10n.tr("手势说明"))
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(darkHud.text)
                Spacer()
                Button {
                    withAnimation(motionAnimation) { gestureGuideVisible = false }
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(darkHud.secondary)
                        .frame(width: 28, height: 28)
                        .background(darkHud.lift.opacity(0.7), in: Circle())
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.tr("关闭"))
                .accessibilityIdentifier("remote-desktop-gesture-guide-close")
            }
            gestureGuideGlyphRow(glyph: .trackpad, text: L10n.tr("单指滑动移动光标，轻点左键"), darkHud: darkHud)
            gestureGuideGlyphRow(glyph: .dragLock, text: L10n.tr("按住滑动、双击滑动或点「拖拽」可拖拽窗口/框选"), darkHud: darkHud)
            gestureGuideGlyphRow(glyph: .scrollWheel, text: L10n.tr("双指滑动或点「滚轮」单指惯性滚动，捏合缩放"), darkHud: darkHud)
            gestureGuideRow(symbol: "viewfinder", text: L10n.tr("放大后画面自动跟随光标移动"), darkHud: darkHud)
            gestureGuideGlyphRow(glyph: .rightClick, text: L10n.tr("双指轻点或原地长按抬起触发右键"), darkHud: darkHud)
            gestureGuideRow(symbol: "keyboard", text: L10n.tr("点「键盘」或「组合键」可使用电脑全键盘、组合快捷键与手机输入法（长按修饰键可锁定连按）"), darkHud: darkHud)
        }
        .padding(16)
        .frame(maxWidth: 332, alignment: .leading)
        .background(darkHud.base.opacity(0.95), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(darkHud.outline.opacity(0.85), lineWidth: 0.85))
        .shadow(color: .black.opacity(0.42), radius: 18, y: 8)
        .accessibilityIdentifier("remote-desktop-gesture-guide")
    }

    @ViewBuilder
    private func gestureGuideRow(symbol: String, text: String, darkHud: OrbisPalette) -> some View {
        HStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(darkHud.text)
                .frame(width: 26, height: 26)
                .background(darkHud.lift.opacity(0.65), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            Text(text)
                .font(.orbisCaption())
                .foregroundStyle(darkHud.text.opacity(0.90))
        }
    }

    @ViewBuilder
    private func gestureGuideGlyphRow(glyph: RemoteDesktopGlyph.Kind, text: String, darkHud: OrbisPalette) -> some View {
        HStack(spacing: 10) {
            RemoteDesktopGlyph(kind: glyph, size: 14)
                .foregroundStyle(darkHud.text)
                .frame(width: 26, height: 26)
                .background(darkHud.lift.opacity(0.65), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            Text(text)
                .font(.orbisCaption())
                .foregroundStyle(darkHud.text.opacity(0.90))
        }
    }

    // MARK: - Portrait Control Dock

    @ViewBuilder
    private func portraitControlDock(palette: OrbisPalette) -> some View {
        let activePanel: RemoteDesktopInputPanel = (inputPanel == .none && directKeyboardActive) ? .systemIme : inputPanel
        let keyboardActive = activePanel == .pcKeyboard || activePanel == .systemIme
        VStack(spacing: 7) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    // Segmented Pointer Mode Track (Trackpad | Direct Touch)
                    HStack(spacing: 2) {
                        ForEach(RemoteDesktopPointerMode.allCases, id: \.rawValue) { mode in
                            let selected = desktop.pointerMode == mode
                            Button {
                                guard !selected else { return }
                                OrbisHaptics.selectionChanged()
                                wheelModeLocked = false
                                desktop.setPointerMode(mode)
                            } label: {
                                HStack(spacing: 4) {
                                    RemoteDesktopGlyph(kind: mode == .trackpad ? .trackpad : .directTouch, size: 14)
                                    Text(mode.localizedTitle)
                                        .font(.orbisCaption(.semibold))
                                }
                                .foregroundStyle(selected ? palette.accent : palette.secondary)
                                .padding(.horizontal, 10)
                                .frame(minHeight: 36)
                                .background(selected ? palette.lift : Color.clear, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(selected ? .isSelected : [])
                            .accessibilityIdentifier("remote-desktop-mode-\(mode.rawValue)")
                        }
                    }
                    .padding(3)
                    .neuSurface(inset: true, radius: 12, intensity: 0.4)

                    keyStripDivider(palette: palette, darkGlass: false)

                    Button {
                        performKeyboardShortTap {
                            toggleKeyboardPanel()
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: keyboardActive ? "keyboard.chevron.compact.down" : "keyboard")
                                .font(.system(size: 13, weight: .semibold))
                            Text(L10n.tr("键盘"))
                                .font(.orbisCaption(.semibold))
                        }
                        .foregroundStyle((keyboardActive || miniEditBarOpen) ? palette.accent : palette.text)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 42)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(NeuButtonStyle(selected: keyboardActive || miniEditBarOpen, radius: 11))
                    .simultaneousGesture(keyboardLongPressGesture)
                    .accessibilityAddTraits((keyboardActive || miniEditBarOpen) ? .isSelected : [])
                    .accessibilityAction(named: L10n.tr("迷你编辑条")) {
                        toggleMiniEditBar()
                    }
                    .accessibilityIdentifier("remote-desktop-keyboard-toggle")

                    ZStack {
                        HStack(spacing: 5) {
                            Image(systemName: voiceController.isActive ? "stop.fill" : "mic.fill")
                                .font(.system(size: 13, weight: .semibold))
                            Text(L10n.tr("语音"))
                                .font(.orbisCaption(.semibold))
                        }
                        .foregroundStyle(voiceController.isActive ? palette.error : palette.text)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 42)
                        .neuSurface(inset: voiceController.isActive, radius: 11, intensity: 0.45)

                        RemoteDesktopVoiceTouchOverlay(
                            accessibilityLabel: L10n.tr(voiceController.isActive ? "结束语音输入" : "开始语音输入"),
                            accessibilityIdentifier: "remote-desktop-voice-button",
                            isSelected: voiceController.isActive,
                            onPressStart: { handleVoicePressStart(anchor: .bottomDock) },
                            onPressDrag: { dx, dy in handleVoicePressDrag(dx: dx, dy: dy, anchor: .bottomDock) },
                            onPressRelease: { ms, dist, dx, dy in handleVoicePressRelease(elapsedMs: ms, maxDistPt: dist, dx: dx, dy: dy, anchor: .bottomDock) },
                            onPressCancel: { handleVoicePressCancel() },
                            onAccessibilityActivate: { handleVoiceAccessibilityActivate() }
                        )
                    }

                    Button {
                        toggleShortcutsPanel()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "command")
                                .font(.system(size: 12.5, weight: .semibold))
                            Text(L10n.tr("组合键"))
                                .font(.orbisCaption(.semibold))
                        }
                        .foregroundStyle(activePanel == .shortcuts ? palette.accent : palette.text)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 42)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(NeuButtonStyle(selected: activePanel == .shortcuts, radius: 11))
                    .accessibilityAddTraits(activePanel == .shortcuts ? .isSelected : [])
                    .accessibilityIdentifier("remote-desktop-shortcuts-toggle")

                    Button {
                        OrbisHaptics.selectionChanged()
                        wheelModeLocked = false
                        desktop.toggleDragLock()
                    } label: {
                        HStack(spacing: 4) {
                            RemoteDesktopGlyph(kind: .dragLock, size: 14)
                            Text(L10n.tr("拖拽"))
                                .font(.orbisCaption(.semibold))
                        }
                        .foregroundStyle(desktop.dragLocked ? palette.accent : palette.text)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 42)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(NeuButtonStyle(selected: desktop.dragLocked, radius: 11))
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
                            RemoteDesktopGlyph(kind: .scrollWheel, size: 14)
                            Text(L10n.tr("滚轮"))
                                .font(.orbisCaption(.semibold))
                        }
                        .foregroundStyle(wheelModeLocked ? palette.accent : palette.text)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 42)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(NeuButtonStyle(selected: wheelModeLocked, radius: 11))
                    .accessibilityAddTraits(wheelModeLocked ? .isSelected : [])
                    .accessibilityIdentifier("remote-desktop-wheel-mode")

                    Button {
                        OrbisHaptics.selectionChanged()
                        desktop.sendTrackpadClick(button: "right")
                    } label: {
                        HStack(spacing: 4) {
                            RemoteDesktopGlyph(kind: .rightClick, size: 14)
                            Text(L10n.tr("右键"))
                                .font(.orbisCaption(.semibold))
                        }
                        .foregroundStyle(palette.text)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 42)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(NeuButtonStyle(radius: 11))
                    .accessibilityIdentifier("remote-desktop-right-click")

                    OrbisMenuButton(
                        accessibilityLabel: L10n.tr("剪贴板"),
                        items: {
                            [
                                OrbisMenuItem(title: L10n.tr("读取电脑剪贴板"), symbol: "arrow.down.doc", identifier: "rd-clipboard-read") {
                                    OrbisHaptics.selectionChanged()
                                    _ = desktop.readHostClipboard()
                                },
                                OrbisMenuItem(
                                    title: L10n.tr("发送手机剪贴板"),
                                    symbol: "arrow.up.doc",
                                    disabled: !desktop.controlEnabled,
                                    identifier: "rd-clipboard-write"
                                ) {
                                    OrbisHaptics.selectionChanged()
                                    _ = desktop.writeHostClipboardFromSystem()
                                },
                                OrbisMenuItem(title: "", isDivider: true),
                            ] + fileInputMenuItems()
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
                        .frame(minHeight: 42)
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
                }
                .padding(.vertical, 2)
            }

            if desktop.fileInputBusy {
                fileInputProgressRow(palette: palette, darkGlass: false)
            }

            if activePanel != .none {
                inputModeHeaderBar(activePanel: activePanel, palette: palette, darkGlass: false)
            }

            if quickTextMode && activePanel == .systemIme {
                quickTextInputRow(palette: palette, darkGlass: false)
            }

            switch activePanel {
            case .pcKeyboard:
                pcKeyboardPanelView(palette: palette, darkGlass: false, compact: false)
            case .shortcuts:
                shortcutsPanelView(palette: palette, darkGlass: false, compact: false)
            case .none, .systemIme:
                keycapScrollStrip(palette: palette, darkGlass: false)
            }
        }
        .padding(8)
        .neuSurface(inset: false, radius: 18)
        .accessibilityIdentifier("remote-desktop-control-dock")
    }

    @ViewBuilder
    private func inputModeHeaderBar(
        activePanel: RemoteDesktopInputPanel,
        palette: OrbisPalette,
        darkGlass: Bool
    ) -> some View {
        let darkHud = darkHudPalette(for: palette)
        let badge = desktop.stickyModifiers.badgeText(platform: platform)
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach([
                            (RemoteDesktopInputPanel.pcKeyboard, L10n.tr("电脑键盘")),
                            (RemoteDesktopInputPanel.shortcuts, L10n.tr("组合键")),
                            (RemoteDesktopInputPanel.systemIme, L10n.tr("手机输入法")),
                        ], id: \.0.rawValue) { panel, title in
                            let selected = activePanel == panel && !(panel == .systemIme && quickTextMode)
                            if darkGlass {
                                Button {
                                    if panel == .systemIme && quickTextMode {
                                        toggleQuickTextMode()
                                    } else {
                                        selectInputPanel(panel)
                                    }
                                } label: {
                                    Text(title)
                                        .font(.orbisCaption(.semibold))
                                        .foregroundStyle(selected ? darkHud.onAccent : darkHud.secondary)
                                        .padding(.horizontal, 9)
                                        .frame(minHeight: 29)
                                        .background(selected ? darkHud.accent : darkHud.lift.opacity(0.75), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(selected ? .isSelected : [])
                                .accessibilityIdentifier("remote-desktop-tab-\(panel.rawValue)")
                            } else {
                                Button {
                                    if panel == .systemIme && quickTextMode {
                                        toggleQuickTextMode()
                                    } else {
                                        selectInputPanel(panel)
                                    }
                                } label: {
                                    Text(title)
                                        .font(.orbisCaption(.semibold))
                                        .foregroundStyle(selected ? palette.accent : palette.secondary)
                                        .padding(.horizontal, 10)
                                        .frame(minHeight: 32)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(NeuButtonStyle(selected: selected, radius: 9))
                                .accessibilityAddTraits(selected ? .isSelected : [])
                                .accessibilityIdentifier("remote-desktop-tab-\(panel.rawValue)")
                            }
                        }

                        let quickSelected = activePanel == .systemIme && quickTextMode
                        if darkGlass {
                            Button(action: toggleQuickTextMode) {
                                Text(L10n.tr("草稿框"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(quickSelected ? palette.onAccent : RemoteDesktopGlassTokens.hudOnDarkMuted)
                                    .padding(.horizontal, 9)
                                    .frame(minHeight: 29)
                                    .background(quickSelected ? palette.accent : RemoteDesktopGlassTokens.hudButtonFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("remote-desktop-quick-text-toggle")

                            RemoteDesktopPlainMenuButton(
                                accessibilityLabel: L10n.tr("输入图片或文件"),
                                items: { fileInputMenuItems() }
                            ) {
                                Text(L10n.tr("传图/文件"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(desktop.fileInputBusy ? palette.onAccent : RemoteDesktopGlassTokens.hudOnDarkMuted)
                                    .padding(.horizontal, 9)
                                    .frame(minHeight: 29)
                                    .background(desktop.fileInputBusy ? palette.accent : RemoteDesktopGlassTokens.hudButtonFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                                    .contentShape(Rectangle())
                            }
                            .disabled(desktop.fileInputBusy || !desktop.controlEnabled)
                            .accessibilityIdentifier("remote-desktop-header-attach")
                        } else {
                            Button(action: toggleQuickTextMode) {
                                Text(L10n.tr("草稿框"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(quickSelected ? palette.accent : palette.secondary)
                                    .padding(.horizontal, 10)
                                    .frame(minHeight: 32)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(NeuButtonStyle(selected: quickSelected, radius: 9))
                            .accessibilityIdentifier("remote-desktop-quick-text-toggle")

                            OrbisMenuButton(
                                accessibilityLabel: L10n.tr("输入图片或文件"),
                                items: { fileInputMenuItems() }
                            ) {
                                Text(L10n.tr("传图/文件"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(desktop.fileInputBusy ? palette.accent : palette.secondary)
                                    .padding(.horizontal, 10)
                                    .frame(minHeight: 32)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(NeuButtonStyle(selected: desktop.fileInputBusy, radius: 9))
                            .disabled(desktop.fileInputBusy || !desktop.controlEnabled)
                            .accessibilityIdentifier("remote-desktop-header-attach")
                        }

                        if !badge.isEmpty {
                            activeModifiersClearPill(badge: badge, palette: palette, darkHud: darkHud, darkGlass: darkGlass)
                        }
                    }
                }

                Button {
                    selectInputPanel(.none)
                } label: {
                    Image(systemName: "chevron.down")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(darkGlass ? darkHud.text : palette.secondary)
                        .frame(width: 34, height: 32)
                        .background((darkGlass ? darkHud.lift.opacity(0.75) : palette.lift.opacity(0.6)), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.tr("收起键盘"))
                .accessibilityIdentifier("remote-desktop-collapse-panel")
            }
        }
    }

    @ViewBuilder
    private func activeModifiersClearPill(
        badge: String,
        palette: OrbisPalette,
        darkHud: OrbisPalette,
        darkGlass: Bool
    ) -> some View {
        Button {
            OrbisHaptics.selectionChanged()
            desktop.clearAllModifiers()
        } label: {
            HStack(spacing: 5) {
                Text(badge)
                    .font(.orbisCaption(.semibold, mono: true))
                    .lineLimit(1)
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .bold))
            }
            .foregroundStyle(darkGlass ? darkHud.text : palette.accent)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background((darkGlass ? darkHud.accent.opacity(0.32) : palette.accent.opacity(0.15)), in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(L10n.tr("清除修饰键")) \(badge)")
        .accessibilityIdentifier("remote-desktop-active-modifiers-pill")
    }

    @ViewBuilder
    private func pcKeyboardPanelView(
        palette: OrbisPalette,
        darkGlass: Bool,
        compact: Bool
    ) -> some View {
        let isMac = platform == "darwin"
        let darkHud = darkHudPalette(for: palette)
        let gap: CGFloat = compact ? 3 : 4.5

        VStack(spacing: gap) {
            OrbisPcFunctionStripScrollView(
                isMacHost: isMac,
                compact: compact,
                darkGlass: darkGlass,
                palette: palette,
                darkHud: darkHud,
                idPrefix: "remote-desktop-pckey",
                onPressKey: { wireKey in
                    desktop.sendKeyPress(wireKey)
                }
            )

            OrbisCleanPcKeyboardGridView(
                isMacHost: isMac,
                stickyModifiers: desktop.stickyModifiers,
                symbolLayerActive: $symbolLayerActive,
                compact: compact,
                darkGlass: darkGlass,
                palette: palette,
                darkHud: darkHud,
                idPrefix: "remote-desktop-pckey",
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
        }
        .accessibilityIdentifier("remote-desktop-pc-keyboard")
    }

    @ViewBuilder
    private func shortcutsPanelView(
        palette: OrbisPalette,
        darkGlass: Bool,
        compact: Bool
    ) -> some View {
        OrbisCoreShortcutsGridView(
            isMacHost: platform == "darwin",
            compact: compact,
            darkGlass: darkGlass,
            palette: palette,
            darkHud: darkHudPalette(for: palette),
            idPrefix: "remote-desktop-shortcut",
            onTrigger: { item in
                desktop.sendShortcut(item)
            }
        )
        .accessibilityIdentifier("remote-desktop-shortcuts-panel")
    }

    @ViewBuilder
    private func keycapScrollStrip(palette: OrbisPalette, darkGlass: Bool, singleRowIme: Bool = false) -> some View {
        let darkHud = darkHudPalette(for: palette)
        let modBadge = desktop.stickyModifiers.badgeText(platform: platform)

        HStack(spacing: 5) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: singleRowIme ? 4 : 6) {
                    if singleRowIme {
                        ForEach([
                            (RemoteDesktopInputPanel.pcKeyboard, L10n.tr("电脑键盘")),
                            (RemoteDesktopInputPanel.shortcuts, L10n.tr("组合键")),
                            (RemoteDesktopInputPanel.systemIme, L10n.tr("手机输入法")),
                        ], id: \.0.rawValue) { panel, title in
                            let selected = panel == .systemIme && !quickTextMode
                            Button {
                                if panel == .systemIme && quickTextMode {
                                    toggleQuickTextMode()
                                } else {
                                    selectInputPanel(panel)
                                }
                            } label: {
                                Text(title)
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(selected ? darkHud.onAccent : darkHud.secondary)
                                    .padding(.horizontal, 9)
                                    .frame(minHeight: 31)
                                    .background(selected ? darkHud.accent : darkHud.lift.opacity(0.75), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("remote-desktop-tab-\(panel.rawValue)")
                        }

                        Button(action: toggleQuickTextMode) {
                            Text(L10n.tr("草稿框"))
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(quickTextMode ? palette.onAccent : RemoteDesktopGlassTokens.hudOnDarkMuted)
                                .padding(.horizontal, 9)
                                .frame(minHeight: 31)
                                .background(quickTextMode ? palette.accent : RemoteDesktopGlassTokens.hudButtonFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("remote-desktop-quick-text-toggle")

                        RemoteDesktopPlainMenuButton(
                            accessibilityLabel: L10n.tr("输入图片或文件"),
                            items: { fileInputMenuItems() }
                        ) {
                            Text(L10n.tr("传图/文件"))
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(desktop.fileInputBusy ? palette.onAccent : RemoteDesktopGlassTokens.hudOnDarkMuted)
                                .padding(.horizontal, 9)
                                .frame(minHeight: 31)
                                .background(desktop.fileInputBusy ? palette.accent : RemoteDesktopGlassTokens.hudButtonFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                                .contentShape(Rectangle())
                        }
                        .disabled(desktop.fileInputBusy || !desktop.controlEnabled)
                        .accessibilityIdentifier("remote-desktop-strip-attach")

                        if !modBadge.isEmpty {
                            activeModifiersClearPill(badge: modBadge, palette: palette, darkHud: darkHud, darkGlass: true)
                        }

                        keyStripDivider(palette: palette, darkGlass: true)
                    } else if inputPanel == .none {
                        if darkGlass {
                            RemoteDesktopPlainMenuButton(
                                accessibilityLabel: L10n.tr("输入图片或文件"),
                                items: { fileInputMenuItems() }
                            ) {
                                Text(L10n.tr("传图/文件"))
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .foregroundStyle(desktop.fileInputBusy ? palette.onAccent : RemoteDesktopGlassTokens.hudOnDark)
                                    .padding(.horizontal, 10)
                                    .frame(minHeight: 34)
                                    .background(desktop.fileInputBusy ? palette.accent : RemoteDesktopGlassTokens.hudButtonFill, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                                            .strokeBorder(RemoteDesktopGlassTokens.hudGlassBorder, lineWidth: 0.75)
                                    )
                                    .contentShape(Rectangle())
                            }
                            .disabled(desktop.fileInputBusy || !desktop.controlEnabled)
                            .accessibilityIdentifier("remote-desktop-strip-attach")
                        } else {
                            OrbisMenuButton(
                                accessibilityLabel: L10n.tr("输入图片或文件"),
                                items: { fileInputMenuItems() }
                            ) {
                                Text(L10n.tr("传图/文件"))
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .foregroundStyle(desktop.fileInputBusy ? palette.accent : palette.text)
                                    .padding(.horizontal, 10)
                                    .frame(minHeight: 34)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(NeuButtonStyle(selected: desktop.fileInputBusy, radius: 9))
                            .disabled(desktop.fileInputBusy || !desktop.controlEnabled)
                            .accessibilityIdentifier("remote-desktop-strip-attach")
                        }

                        keyStripDivider(palette: palette, darkGlass: darkGlass)
                    }

                    ForEach([RemoteDesktopModifier.ctrl, .alt, .meta, .shift], id: \.rawValue) { mod in
                        let armed = desktop.stickyModifiers.isArmed(mod)
                        let locked = desktop.stickyModifiers.isLocked(mod)
                        tactileKeyButton(
                            label: mod.keycapLabel(platform: platform),
                            selected: armed,
                            locked: locked,
                            accent: armed,
                            palette: palette,
                            darkGlass: darkGlass,
                            compact: singleRowIme,
                            id: "remote-desktop-mod-\(mod.rawValue)",
                            onLongPress: {
                                OrbisHaptics.commit()
                                desktop.toggleLockModifier(mod)
                            }
                        ) {
                            OrbisHaptics.selectionChanged()
                            desktop.toggleModifier(mod)
                        }
                    }

                    keyStripDivider(palette: palette, darkGlass: darkGlass)

                    tactileKeyButton(label: "Esc", palette: palette, darkGlass: darkGlass, compact: singleRowIme, id: "remote-desktop-key-esc") {
                        desktop.sendKeyPress("Escape")
                    }
                    tactileKeyButton(label: "Tab", palette: palette, darkGlass: darkGlass, compact: singleRowIme, id: "remote-desktop-key-tab") {
                        desktop.sendKeyPress("Tab")
                    }
                    tactileKeyButton(label: "Del", accessibilityLabel: L10n.tr("向前删除"), repeatable: true, palette: palette, darkGlass: darkGlass, compact: singleRowIme, id: "remote-desktop-key-delete") {
                        desktop.sendKeyPress("Delete")
                    }

                    keyStripDivider(palette: palette, darkGlass: darkGlass)

                    tactileKeyButton(label: "←", accessibilityLabel: "Arrow Left", repeatable: true, palette: palette, darkGlass: darkGlass, compact: singleRowIme, id: "remote-desktop-key-left") {
                        desktop.sendKeyPress("ArrowLeft")
                    }
                    tactileKeyButton(label: "↓", accessibilityLabel: "Arrow Down", repeatable: true, palette: palette, darkGlass: darkGlass, compact: singleRowIme, id: "remote-desktop-key-down") {
                        desktop.sendKeyPress("ArrowDown")
                    }
                    tactileKeyButton(label: "↑", accessibilityLabel: "Arrow Up", repeatable: true, palette: palette, darkGlass: darkGlass, compact: singleRowIme, id: "remote-desktop-key-up") {
                        desktop.sendKeyPress("ArrowUp")
                    }
                    tactileKeyButton(label: "→", accessibilityLabel: "Arrow Right", repeatable: true, palette: palette, darkGlass: darkGlass, compact: singleRowIme, id: "remote-desktop-key-right") {
                        desktop.sendKeyPress("ArrowRight")
                    }
                }
                .padding(.vertical, singleRowIme ? 0 : 2)
            }

            if singleRowIme {
                Button {
                    selectInputPanel(.none)
                } label: {
                    Image(systemName: "chevron.down")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(darkHud.text)
                        .frame(width: 32, height: 31)
                        .background(darkHud.lift.opacity(0.75), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.tr("收起键盘"))
                .accessibilityIdentifier("remote-desktop-collapse-panel")
            }
        }
    }

    @ViewBuilder
    private func tactileKeyButton(
        label: String,
        accessibilityLabel: String? = nil,
        selected: Bool = false,
        locked: Bool = false,
        accent: Bool = false,
        repeatable: Bool = false,
        palette: OrbisPalette,
        darkGlass: Bool,
        compact: Bool = false,
        id: String,
        onLongPress: (() -> Void)? = nil,
        action: @escaping () -> Void
    ) -> some View {
        RemoteDesktopStripKeyButton(
            label: label,
            accessibilityLabel: accessibilityLabel ?? label,
            selected: selected,
            locked: locked,
            accent: accent,
            repeatable: repeatable,
            palette: palette,
            darkHud: darkHudPalette(for: palette),
            darkGlass: darkGlass,
            compact: compact,
            id: id,
            onLongPress: onLongPress,
            action: action
        )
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

// MARK: - iOS Floating Chat Mini-Window (Fullscreen Only, Multi-Device Adaptive)

private struct OrbisIosFloatingMiniWindow: View {
    let palette: OrbisPalette
    let isPad: Bool
    var onHorizontalSideChanged: ((Int) -> Void)? = nil
    let onClose: () -> Void
    let onDockToEdge: (Int, CGFloat) -> Void
    let onExpandFullScreen: () -> Void
    let content: () -> AnyView

    @State private var wideMode = false
    @State private var menuExpanded = false
    @State private var xRatio: CGFloat = 1.0
    @State private var hasCustomYRatio = false
    @State private var customYRatio: CGFloat = 0.60
    @State private var deltaWidth: CGFloat = 0
    @State private var deltaHeight: CGFloat = 0
    @State private var dragOffset: CGSize = .zero
    @State private var isDragging = false
    @State private var snapHapticFired = false
    @State private var isDraggingBottomBar = false
    @State private var bottomDragOffset: CGSize = .zero
    @State private var bottomHapticFired = false
    @State private var resizeStartFrame: CGRect = .zero
    @State private var resizeDragging = false
    @State private var resizeMinHapticFired = false

    var body: some View {
        GeometryReader { geo in
            let containerW = max(1, geo.size.width)
            let containerH = max(1, geo.size.height)
            let minSide = min(containerW, containerH)
            let isCompactPhone = !isPad && minSide < 375
            let isWideViewport = containerW >= containerH
            let margin: CGFloat = 8

            let defaultYRatio: CGFloat = isPad ? 0.76 : (isCompactPhone ? 0.54 : (isWideViewport ? 0.60 : 0.76))
            let effectiveYRatio = hasCustomYRatio ? customYRatio : defaultYRatio

            let availW = max(140, containerW - margin * 2)
            let availH = max(124, containerH - margin * 2)
            let minW: CGFloat = min(availW, isPad ? 136 : (isCompactPhone ? 112 : 116))
            let minH: CGFloat = min(availH, isPad ? 132 : 112)

            let baseW: CGFloat = {
                if isPad {
                    let raw = wideMode ? containerW * 0.31 : containerW * 0.25
                    return min(availW, max(wideMode ? 320 : 264, min(wideMode ? 408 : 336, raw)))
                } else if isCompactPhone {
                    let raw = wideMode ? containerW * 0.31 : containerW * 0.25
                    return min(availW, max(wideMode ? 232 : 196, min(wideMode ? 268 : 224, raw)))
                } else if isWideViewport {
                    let raw = wideMode ? containerW * 0.32 : containerW * 0.255
                    return min(availW, max(wideMode ? 256 : 212, min(wideMode ? 302 : 248, raw)))
                } else {
                    let raw = wideMode ? containerW * 0.70 : containerW * 0.58
                    return min(availW, max(wideMode ? 256 : 214, min(wideMode ? 302 : 252, raw)))
                }
            }()

            let baseH: CGFloat = {
                if isPad {
                    return min(availH, max(340, min(504, availH * 0.66)))
                } else if isCompactPhone {
                    return min(availH, max(186, min(288, availH * 0.84)))
                } else if isWideViewport {
                    return min(availH, max(196, min(320, availH * 0.82)))
                } else {
                    return min(availH, max(268, min(392, containerH * 0.45)))
                }
            }()

            let winW = min(availW, max(minW, baseW + deltaWidth))
            let winH = min(availH, max(minH, baseH + deltaHeight))

            let grabH: CGFloat = 24
            let bottomBarH: CGFloat = 13
            let bodyH = max(72, winH - grabH - bottomBarH)
            let targetVirtualW: CGFloat = isPad ? (wideMode ? 430 : 396) : (isCompactPhone ? (wideMode ? 410 : 384) : (wideMode ? 420 : 392))
            let minScale: CGFloat = isPad ? 0.34 : 0.28
            let maxScale: CGFloat = isPad ? 0.92 : 0.84
            let scale = min(maxScale, max(minScale, winW / targetVirtualW))
            let virtualW = winW / scale
            let virtualH = max(176, bodyH / scale)

            let minX = margin
            let maxX = max(minX, containerW - margin - winW)
            let minY = margin
            let maxY = max(minY, containerH - margin - winH)

            let baseLeft = minX + (maxX - minX) * min(1, max(0, xRatio))
            let baseTop = minY + (maxY - minY) * min(1, max(0, effectiveYRatio))
            let liveLeft = baseLeft + dragOffset.width
            let liveTop = baseTop + dragOffset.height

            let willDismissUp = isDragging && dragOffset.height < -42 && liveTop < -16
            let willDockL = !willDismissUp && isDragging && dragOffset.width < -36 && liveLeft < -24
            let willDockR = !willDismissUp && !willDockL && isDragging && dragOffset.width > 36 && (liveLeft + winW) > (containerW + 24)
            let inSnapZone = willDismissUp || willDockL || willDockR

            let bottomPullUp = isDraggingBottomBar ? max(0, -bottomDragOffset.height) : 0
            let bottomPullDown = isDraggingBottomBar ? max(0, bottomDragOffset.height) : 0
            let willBottomClose = isDraggingBottomBar && bottomPullUp >= 44
            let willBottomExpand = !willBottomClose && isDraggingBottomBar && bottomPullDown >= 78
            let pullUpRatio = bottomPullUp / max(1, winH)
            let gestureScale: CGFloat = {
                if isDraggingBottomBar && bottomPullUp > 0 {
                    return min(1, max(0.16, 1 - 0.84 * (pullUpRatio / (1 + 0.25 * pullUpRatio))))
                } else if isDraggingBottomBar && bottomPullDown > 0 {
                    let p = min(1.15, bottomPullDown / 78)
                    return min(1.055, 1 + 0.045 * p)
                } else {
                    return inSnapZone ? 0.94 : 1.0
                }
            }()
            let gestureAnchor: UnitPoint = (isDraggingBottomBar && bottomPullUp > 0)
                ? UnitPoint(x: 0.5, y: 0.08)
                : ((isDraggingBottomBar && bottomPullDown > 0) ? UnitPoint(x: 0.5, y: 0.15) : .center)
            let followX = isDraggingBottomBar ? bottomDragOffset.width * 0.18 : 0
            let followY = isDraggingBottomBar ? (bottomPullUp > 0 ? -bottomPullUp * 0.14 : bottomPullDown * 0.22) : 0
            let borderStrokeColor: Color = willBottomClose
                ? palette.error.opacity(0.70)
                : ((inSnapZone || willBottomExpand) ? palette.accent.opacity(0.70) : palette.outline.opacity(0.85))

            ZStack(alignment: .topLeading) {
                VStack(spacing: 0) {
                    ZStack {
                        palette.base

                        HStack {
                            Button {
                                OrbisHaptics.selectionChanged()
                                menuExpanded = false
                                let side = (baseLeft + winW * 0.5 < containerW * 0.5) ? -1 : 1
                                let pillRatio = min(0.88, max(0.10, (baseTop + winH * 0.35) / containerH))
                                onDockToEdge(side, pillRatio)
                            } label: {
                                Capsule()
                                    .fill(palette.secondary.opacity(0.55))
                                    .frame(width: 10, height: 2)
                                    .frame(width: 26, height: grabH)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(L10n.tr("贴边"))

                            Spacer()

                            Button {
                                OrbisHaptics.selectionChanged()
                                menuExpanded = false
                                onClose()
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 10.5, weight: .semibold))
                                    .foregroundStyle(palette.secondary.opacity(0.75))
                                    .frame(width: 26, height: grabH)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(L10n.tr("关闭"))
                        }
                        .padding(.horizontal, 4)

                        HStack(spacing: 4) {
                            ForEach(0..<3, id: \.self) { _ in
                                Circle()
                                    .fill((menuExpanded || isDragging) ? palette.accent.opacity(0.85) : palette.secondary.opacity(0.45))
                                    .frame(width: 4.5, height: 4.5)
                            }
                        }
                        .frame(width: 84, height: grabH)
                        .contentShape(Rectangle())
                        .onTapGesture {
                            OrbisHaptics.selectionChanged()
                            withAnimation(.easeInOut(duration: 0.15)) {
                                menuExpanded.toggle()
                            }
                        }
                    }
                    .frame(height: grabH)
                    .gesture(
                        DragGesture(minimumDistance: 3)
                            .onChanged { value in
                                isDragging = true
                                menuExpanded = false
                                dragOffset = value.translation
                                let nextLeft = baseLeft + value.translation.width
                                let nextTop = baseTop + value.translation.height
                                let snap = (value.translation.height < -42 && nextTop < -16)
                                    || (value.translation.width < -36 && nextLeft < -24)
                                    || (value.translation.width > 36 && (nextLeft + winW) > (containerW + 24))
                                if snap && !snapHapticFired {
                                    snapHapticFired = true
                                    OrbisHaptics.commit()
                                } else if !snap {
                                    snapHapticFired = false
                                }
                            }
                            .onEnded { value in
                                let endLeft = baseLeft + value.translation.width
                                let endTop = baseTop + value.translation.height
                                let dismissUp = value.translation.height < -42 && endTop < -16
                                let dockL = !dismissUp && value.translation.width < -36 && endLeft < -24
                                let dockR = !dismissUp && !dockL && value.translation.width > 36 && (endLeft + winW) > (containerW + 24)
                                let ratioY = min(0.88, max(0.10, (endTop + winH * 0.35) / containerH))

                                isDragging = false
                                snapHapticFired = false
                                dragOffset = .zero

                                if dismissUp {
                                    onClose()
                                } else if dockL {
                                    onDockToEdge(-1, ratioY)
                                } else if dockR {
                                    onDockToEdge(1, ratioY)
                                } else {
                                    let spanX = maxX - minX
                                    let spanY = maxY - minY
                                    xRatio = spanX > 1 ? (min(maxX, max(minX, endLeft)) - minX) / spanX : 1
                                    customYRatio = spanY > 1 ? (min(maxY, max(minY, endTop)) - minY) / spanY : 0
                                    hasCustomYRatio = true
                                    onHorizontalSideChanged?(xRatio >= 0.5 ? 1 : -1)
                                }
                            }
                    )
                    .onAppear {
                        onHorizontalSideChanged?(xRatio >= 0.5 ? 1 : -1)
                    }

                    ZStack {
                        content()
                            .frame(width: virtualW, height: virtualH)
                            .scaleEffect(scale, anchor: .center)
                    }
                    .frame(width: winW, height: bodyH)
                    .clipped()

                    ZStack {
                        palette.base
                        Capsule()
                            .fill(willBottomClose ? palette.error.opacity(0.88) : ((willBottomExpand || isDraggingBottomBar) ? palette.accent.opacity(0.85) : palette.secondary.opacity(0.38)))
                            .frame(width: isDraggingBottomBar ? 44 : 34, height: 3.5)
                    }
                    .frame(width: winW, height: bottomBarH)
                }
                .frame(width: winW, height: winH)
                .background(palette.base)
                .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 20, style: .continuous)
                        .strokeBorder(borderStrokeColor, lineWidth: 1)
                )
                .overlay(alignment: .bottom) {
                    Color.clear
                        .frame(width: max(52, min(132, winW - 56)), height: 24)
                        .contentShape(Rectangle())
                        .gesture(
                            DragGesture(minimumDistance: 3)
                                .onChanged { value in
                                    isDraggingBottomBar = true
                                    menuExpanded = false
                                    bottomDragOffset = value.translation
                                    let crossed = (-value.translation.height >= 44) || (value.translation.height >= 78)
                                    if crossed && !bottomHapticFired {
                                        bottomHapticFired = true
                                        OrbisHaptics.commit()
                                    } else if !crossed {
                                        bottomHapticFired = false
                                    }
                                }
                                .onEnded { value in
                                    let up = max(0, -value.translation.height)
                                    let down = max(0, value.translation.height)
                                    let fastUp = up >= 16 && (value.predictedEndTranslation.height - value.translation.height) < -36
                                    let shouldClose = up >= 44 || fastUp
                                    let shouldExpand = !shouldClose && down >= 78
                                    isDraggingBottomBar = false
                                    bottomHapticFired = false
                                    bottomDragOffset = .zero
                                    if shouldClose {
                                        onClose()
                                    } else if shouldExpand {
                                        onExpandFullScreen()
                                    }
                                }
                        )
                        .accessibilityLabel(L10n.tr("上拉关闭小窗"))
                }
                .overlay(alignment: .bottomLeading) {
                    cornerResizeHandle(isLeading: true, palette: palette) { trans in
                        applyPinnedResize(
                            translation: trans,
                            isLeading: true,
                            baseLeft: baseLeft,
                            baseTop: baseTop,
                            winW: winW,
                            winH: winH,
                            baseW: baseW,
                            baseH: baseH,
                            minW: minW,
                            minH: minH,
                            availW: availW,
                            availH: availH,
                            minX: minX,
                            minY: minY,
                            containerW: containerW,
                            containerH: containerH,
                            margin: margin
                        )
                    }
                }
                .overlay(alignment: .bottomTrailing) {
                    cornerResizeHandle(isLeading: false, palette: palette) { trans in
                        applyPinnedResize(
                            translation: trans,
                            isLeading: false,
                            baseLeft: baseLeft,
                            baseTop: baseTop,
                            winW: winW,
                            winH: winH,
                            baseW: baseW,
                            baseH: baseH,
                            minW: minW,
                            minH: minH,
                            availW: availW,
                            availH: availH,
                            minX: minX,
                            minY: minY,
                            containerW: containerW,
                            containerH: containerH,
                            margin: margin
                        )
                    }
                }
                .shadow(color: .black.opacity(0.38), radius: 18, y: 8)
                .overlay(alignment: .top) {
                    if menuExpanded {
                        HStack(spacing: 5) {
                            miniMenuChip(L10n.tr("贴边"), palette: palette) {
                                menuExpanded = false
                                let side = (baseLeft + winW * 0.5 < containerW * 0.5) ? -1 : 1
                                let pillRatio = min(0.88, max(0.10, (baseTop + winH * 0.35) / containerH))
                                onDockToEdge(side, pillRatio)
                            }
                            miniMenuChip(wideMode ? L10n.tr("标准") : L10n.tr("加宽"), active: wideMode, palette: palette) {
                                OrbisHaptics.selectionChanged()
                                wideMode.toggle()
                                deltaWidth = 0
                                menuExpanded = false
                            }
                            miniMenuChip(L10n.tr("全屏"), palette: palette) {
                                menuExpanded = false
                                onExpandFullScreen()
                            }
                            miniMenuChip(L10n.tr("关闭"), danger: true, palette: palette) {
                                menuExpanded = false
                                onClose()
                            }
                        }
                        .padding(.horizontal, 6)
                        .padding(.vertical, 4)
                        .background(palette.base, in: Capsule())
                        .overlay(Capsule().strokeBorder(palette.outline, lineWidth: 0.85))
                        .shadow(color: .black.opacity(0.22), radius: 8, y: 3)
                        .padding(.top, grabH + 3)
                        .transition(.opacity.combined(with: .scale(scale: 0.95, anchor: .top)))
                    }
                }
                .scaleEffect(gestureScale, anchor: gestureAnchor)
                .offset(x: liveLeft + followX, y: liveTop + followY)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("remote-desktop-floating-mini-window")
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }

    private func applyPinnedResize(
        translation: CGSize,
        isLeading: Bool,
        baseLeft: CGFloat,
        baseTop: CGFloat,
        winW: CGFloat,
        winH: CGFloat,
        baseW: CGFloat,
        baseH: CGFloat,
        minW: CGFloat,
        minH: CGFloat,
        availW: CGFloat,
        availH: CGFloat,
        minX: CGFloat,
        minY: CGFloat,
        containerW: CGFloat,
        containerH: CGFloat,
        margin: CGFloat
    ) {
        if !resizeDragging {
            resizeDragging = true
            resizeMinHapticFired = false
            resizeStartFrame = CGRect(x: baseLeft, y: baseTop, width: winW, height: winH)
        }
        let start = resizeStartFrame
        let rightBound = max(minX + minW, containerW - margin)
        let bottomBound = max(minY + minH, containerH - margin)
        var hitMin = false

        let nextLeft: CGFloat
        let nextW: CGFloat
        if isLeading {
            let rawLeft = start.minX + translation.width
            let minAllowedLeft = max(minX, start.maxX - availW)
            let maxAllowedLeft = max(minAllowedLeft, start.maxX - minW)
            if rawLeft >= maxAllowedLeft { hitMin = true }
            nextLeft = min(maxAllowedLeft, max(minAllowedLeft, rawLeft))
            nextW = min(availW, max(minW, start.maxX - nextLeft))
        } else {
            let rawRight = start.maxX + translation.width
            let minAllowedRight = start.minX + minW
            let maxAllowedRight = max(minAllowedRight, min(rightBound, start.minX + availW))
            if rawRight <= minAllowedRight { hitMin = true }
            let clampedRight = min(maxAllowedRight, max(minAllowedRight, rawRight))
            nextLeft = start.minX
            nextW = min(availW, max(minW, clampedRight - start.minX))
        }

        let rawBottom = start.maxY + translation.height
        let minAllowedBottom = start.minY + minH
        let maxAllowedBottom = max(minAllowedBottom, min(bottomBound, start.minY + availH))
        if rawBottom <= minAllowedBottom { hitMin = true }
        let clampedBottom = min(maxAllowedBottom, max(minAllowedBottom, rawBottom))
        let nextH = min(availH, max(minH, clampedBottom - start.minY))

        deltaWidth = nextW - baseW
        deltaHeight = nextH - baseH

        let nextMaxX = max(minX, rightBound - nextW)
        let nextMaxY = max(minY, bottomBound - nextH)
        xRatio = (nextMaxX - minX) > 1 ? (min(nextMaxX, max(minX, nextLeft)) - minX) / (nextMaxX - minX) : 1
        customYRatio = (nextMaxY - minY) > 1 ? (min(nextMaxY, max(minY, start.minY)) - minY) / (nextMaxY - minY) : 0
        hasCustomYRatio = true

        if hitMin && !resizeMinHapticFired {
            resizeMinHapticFired = true
            OrbisHaptics.selectionChanged()
        } else if !hitMin {
            resizeMinHapticFired = false
        }
    }

    @ViewBuilder
    private func cornerResizeHandle(isLeading: Bool, palette: OrbisPalette, onDrag: @escaping (CGSize) -> Void) -> some View {
        Canvas { ctx, size in
            var p = Path()
            let r: CGFloat = 8
            if isLeading {
                p.addArc(center: CGPoint(x: 4 + r, y: size.height - 4 - r), radius: r, startAngle: .degrees(90), endAngle: .degrees(180), clockwise: false)
            } else {
                p.addArc(center: CGPoint(x: size.width - 4 - r, y: size.height - 4 - r), radius: r, startAngle: .degrees(0), endAngle: .degrees(90), clockwise: false)
            }
            ctx.stroke(p, with: .color(palette.secondary.opacity(0.35)), style: StrokeStyle(lineWidth: 2, lineCap: .round))
        }
        .frame(width: 26, height: 26)
        .contentShape(Rectangle())
        .gesture(
            DragGesture(minimumDistance: 2)
                .onChanged { value in
                    menuExpanded = false
                    onDrag(value.translation)
                }
                .onEnded { _ in
                    resizeDragging = false
                    resizeMinHapticFired = false
                }
        )
    }

    @ViewBuilder
    private func miniMenuChip(_ title: String, active: Bool = false, danger: Bool = false, palette: OrbisPalette, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(danger ? palette.error : (active ? palette.accent : palette.text))
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(
                    (danger ? palette.error.opacity(0.12) : (active ? palette.accent.opacity(0.15) : palette.lift.opacity(0.6))),
                    in: Capsule()
                )
        }
        .buttonStyle(.plain)
    }
}

private struct OrbisIosMiniWindowEdgeCapsule: View {
    let palette: OrbisPalette
    let dockSide: Int
    let yRatio: CGFloat
    let onYRatioChange: (CGFloat) -> Void
    let onRestore: () -> Void

    var body: some View {
        GeometryReader { geo in
            let containerH = max(1, geo.size.height)
            let pillW: CGFloat = 40
            let pillH: CGFloat = 52
            let minY: CGFloat = 36
            let maxY = max(minY, containerH - pillH - minY)
            let topY = minY + (maxY - minY) * min(1, max(0, yRatio))
            let isLeft = dockSide < 0

            Button(action: onRestore) {
                HStack(spacing: 4) {
                    if !isLeft {
                        Capsule()
                            .fill(palette.accent.opacity(0.45))
                            .frame(width: 2.5, height: 15)
                    }
                    Image(systemName: "bubble.left.fill")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(palette.accent)
                    if isLeft {
                        Capsule()
                            .fill(palette.accent.opacity(0.45))
                            .frame(width: 2.5, height: 15)
                    }
                }
                .frame(width: pillW, height: pillH)
                .background(palette.base, in: UnevenRoundedRectangle(
                    topLeadingRadius: isLeft ? 4 : 18,
                    bottomLeadingRadius: isLeft ? 4 : 18,
                    bottomTrailingRadius: isLeft ? 18 : 4,
                    topTrailingRadius: isLeft ? 18 : 4
                ))
                .overlay(
                    UnevenRoundedRectangle(
                        topLeadingRadius: isLeft ? 4 : 18,
                        bottomLeadingRadius: isLeft ? 4 : 18,
                        bottomTrailingRadius: isLeft ? 18 : 4,
                        topTrailingRadius: isLeft ? 18 : 4
                    )
                    .strokeBorder(palette.outline, lineWidth: 1)
                )
                .shadow(color: .black.opacity(0.28), radius: 10, y: 4)
            }
            .buttonStyle(.plain)
            .position(x: isLeft ? pillW * 0.5 : geo.size.width - pillW * 0.5, y: topY + pillH * 0.5)
            .gesture(
                DragGesture(minimumDistance: 3).onChanged { value in
                    let span = max(1, maxY - minY)
                    let next = (min(maxY, max(minY, value.location.y - pillH * 0.5)) - minY) / span
                    onYRatioChange(next)
                }
            )
            .accessibilityLabel(L10n.tr("展开小窗聊天"))
            .accessibilityIdentifier("remote-desktop-mini-edge-pill")
        }
        .ignoresSafeArea(.keyboard)
    }
}

// MARK: - Unified Clean Tactile Porcelain PC Keyboard & Core Shortcuts (Stage & Desktop Shared)

struct OrbisPcFunctionStripScrollView: View {
    let isMacHost: Bool
    let compact: Bool
    let darkGlass: Bool
    let palette: OrbisPalette
    let darkHud: OrbisPalette
    let idPrefix: String
    let onPressKey: (String) -> Void

    var body: some View {
        let fnKeys = remoteDesktopPcFunctionStripKeys(isMacHost: isMacHost)
        let fnHeight: CGFloat = compact ? 25 : 30

        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: compact ? 4 : 5) {
                ForEach(fnKeys) { spec in
                    if case let .sendKey(wireKey) = spec.action {
                        let isArrow = spec.icon != nil
                        RemoteDesktopPcKeyCapView(
                            primaryLabel: spec.label,
                            role: .peripheral,
                            icon: spec.icon,
                            active: false,
                            locked: false,
                            repeatable: spec.repeatable,
                            compact: compact,
                            darkGlass: darkGlass,
                            palette: palette,
                            darkHud: darkHud,
                            accessibilityLabel: spec.spokenZh.map { L10n.tr($0) } ?? spec.label,
                            identifier: "\(idPrefix)-\(spec.id)",
                            onPress: {
                                OrbisHaptics.selectionChanged()
                                onPressKey(wireKey)
                            },
                            onLongPress: nil
                        )
                        .frame(minWidth: isArrow ? (compact ? 31 : 34) : (compact ? 36 : 40), minHeight: fnHeight, maxHeight: fnHeight)
                    }
                }
            }
            .padding(.vertical, 1)
        }
    }
}

struct OrbisCleanPcKeyboardGridView: View {
    let isMacHost: Bool
    let stickyModifiers: RemoteDesktopStickyModifiers
    @Binding var symbolLayerActive: Bool
    let compact: Bool
    let darkGlass: Bool
    let palette: OrbisPalette
    let darkHud: OrbisPalette
    let idPrefix: String
    let onPressKey: (String) -> Void
    let onToggleModifier: (RemoteDesktopModifier) -> Void
    let onToggleLockModifier: (RemoteDesktopModifier) -> Void

    var body: some View {
        let rows = remoteDesktopPcMainRows(isMacHost: isMacHost, symbolLayer: symbolLayerActive)
        let shiftActive = stickyModifiers.isArmed(.shift)
        let rowHeight: CGFloat = compact ? 27 : 38
        let gap: CGFloat = compact ? 3.5 : 4.5

        VStack(spacing: gap) {
            ForEach(Array(rows.enumerated()), id: \.offset) { _, rowSpecs in
                GeometryReader { rowGeo in
                    let totalWeight = rowSpecs.reduce(CGFloat(0)) { $0 + $1.weight }
                    let totalGap = gap * CGFloat(max(0, rowSpecs.count - 1))
                    let usableWidth = max(1, rowGeo.size.width - totalGap)

                    HStack(spacing: gap) {
                        ForEach(rowSpecs) { spec in
                            let keyWidth = max(1, usableWidth * (spec.weight / max(1, totalWeight)))
                            if spec.role == .spacer {
                                Color.clear
                                    .frame(width: keyWidth, height: rowHeight)
                                    .accessibilityHidden(true)
                            } else {
                                let mod: RemoteDesktopModifier? = {
                                    if case let .modifier(m) = spec.action { return m }
                                    return nil
                                }()
                                let isActive: Bool = {
                                    if let mod { return stickyModifiers.isArmed(mod) }
                                    if case .toggleSymbols = spec.action { return symbolLayerActive }
                                    return false
                                }()
                                let isLocked = mod.map { stickyModifiers.isLocked($0) } ?? false
                                let isAsciiLetter = spec.label.count == 1 && spec.label.first?.isASCII == true && spec.label.first?.isLowercase == true
                                let primaryText: String = {
                                    if case .toggleSymbols = spec.action {
                                        return symbolLayerActive ? "ABC" : "#+="
                                    }
                                    if isAsciiLetter {
                                        return shiftActive ? spec.label.uppercased() : spec.label
                                    }
                                    if shiftActive, let sl = spec.shiftLabel {
                                        return sl
                                    }
                                    return spec.label
                                }()

                                RemoteDesktopPcKeyCapView(
                                    primaryLabel: primaryText,
                                    role: spec.role,
                                    icon: spec.icon,
                                    active: isActive,
                                    locked: isLocked,
                                    repeatable: spec.repeatable,
                                    compact: compact,
                                    darkGlass: darkGlass,
                                    palette: palette,
                                    darkHud: darkHud,
                                    accessibilityLabel: spec.spokenZh.map { L10n.tr($0) } ?? (primaryText.isEmpty ? "Space" : primaryText),
                                    identifier: "\(idPrefix)-\(spec.id)",
                                    onPress: {
                                        OrbisHaptics.selectionChanged()
                                        switch spec.action {
                                        case let .modifier(m):
                                            onToggleModifier(m)
                                        case .toggleSymbols:
                                            symbolLayerActive.toggle()
                                        case let .sendKey(wireKey):
                                            onPressKey(wireKey)
                                        case .spacer:
                                            break
                                        }
                                    },
                                    onLongPress: mod.map { m in
                                        {
                                            OrbisHaptics.commit()
                                            onToggleLockModifier(m)
                                        }
                                    }
                                )
                                .frame(width: keyWidth, height: rowHeight)
                            }
                        }
                    }
                }
                .frame(height: rowHeight)
            }
        }
    }
}

struct OrbisCoreShortcutsGridView: View {
    let isMacHost: Bool
    let compact: Bool
    let darkGlass: Bool
    let palette: OrbisPalette
    let darkHud: OrbisPalette
    let idPrefix: String
    let onTrigger: (RemoteDesktopShortcutItem) -> Void

    var body: some View {
        let items = remoteDesktopShortcuts(isMacHost: isMacHost)
        let columns = Array(repeating: GridItem(.flexible(), spacing: compact ? 5 : 6), count: 4)
        let shape = RoundedRectangle(cornerRadius: compact ? 9 : 11, style: .continuous)

        LazyVGrid(columns: columns, spacing: compact ? 5 : 6) {
            ForEach(items) { item in
                Button {
                    OrbisHaptics.selectionChanged()
                    onTrigger(item)
                } label: {
                    VStack(spacing: 2) {
                        Text(L10n.tr(item.titleZh))
                            .font(.system(size: compact ? 11.5 : 12.5, weight: .semibold))
                            .foregroundStyle(darkGlass ? darkHud.text : palette.text)
                            .lineLimit(1)
                        Text(item.chordLabel)
                            .font(.system(size: compact ? 9.5 : 10, weight: .medium, design: .monospaced))
                            .foregroundStyle(darkGlass ? darkHud.secondary : palette.secondary)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 5)
                    .frame(maxWidth: .infinity, minHeight: compact ? 42 : 50)
                    .modifier(
                        OrbisShortcutTileSurfaceModifier(
                            shape: shape,
                            darkGlass: darkGlass,
                            palette: palette,
                            darkHud: darkHud
                        )
                    )
                    .contentShape(shape)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("\(idPrefix)-\(item.id)")
            }
        }
    }
}

private struct OrbisShortcutTileSurfaceModifier: ViewModifier {
    let shape: RoundedRectangle
    let darkGlass: Bool
    let palette: OrbisPalette
    let darkHud: OrbisPalette

    func body(content: Content) -> some View {
        if darkGlass {
            content
                .background(darkHud.lift.opacity(0.76), in: shape)
                .overlay(shape.strokeBorder(darkHud.outline.opacity(0.75), lineWidth: 0.75))
        } else {
            content
                .stagePorcelainSurface(shape, palette: palette, inset: false, intensity: 0.34)
        }
    }
}

struct RemoteDesktopPcKeyCapView: View {
    let primaryLabel: String
    let role: RemoteDesktopPcKeyRole
    let icon: RemoteDesktopPcKeyIcon?
    let active: Bool
    let locked: Bool
    let repeatable: Bool
    let compact: Bool
    let darkGlass: Bool
    let palette: OrbisPalette
    let darkHud: OrbisPalette
    let accessibilityLabel: String
    let identifier: String
    let onPress: () -> Void
    let onLongPress: (() -> Void)?

    @State private var isPressed = false
    @State private var suppressTap = false
    @State private var repeatTask: Task<Void, Never>?
    @GestureState private var isHoldDragging = false

    private func stopHold(markEnded: Bool) {
        let wasActiveHold = isPressed
        isPressed = false
        repeatTask?.cancel()
        repeatTask = nil
        if markEnded && wasActiveHold {
            DispatchQueue.main.async {
                suppressTap = false
            }
        } else {
            suppressTap = false
        }
    }

    private func handleTap() {
        if suppressTap {
            suppressTap = false
            return
        }
        onPress()
    }

    private var holdGesture: some Gesture {
        LongPressGesture(minimumDuration: repeatable ? 0.30 : 0.34)
            .sequenced(
                before: DragGesture(minimumDistance: 0)
                    .updating($isHoldDragging) { _, state, _ in state = true }
            )
            .onChanged { value in
                guard repeatable || onLongPress != nil else { return }
                if case .second(true, _) = value, !isPressed {
                    isPressed = true
                    suppressTap = true
                    if repeatable {
                        onPress()
                        repeatTask?.cancel()
                        repeatTask = Task { @MainActor in
                            var elapsed = remoteDesktopProgressiveRepeatDelayMs(holdElapsedMs: 0)
                            while !Task.isCancelled {
                                let stepDelay = remoteDesktopProgressiveRepeatDelayMs(holdElapsedMs: elapsed)
                                try? await Task.sleep(for: .milliseconds(stepDelay))
                                guard !Task.isCancelled else { break }
                                elapsed += stepDelay
                                onPress()
                            }
                        }
                    } else {
                        onLongPress?()
                    }
                }
            }
            .onEnded { _ in
                stopHold(markEnded: true)
            }
    }

    private var sfSymbolName: String? {
        guard let icon else { return nil }
        switch icon {
        case .shift:
            return locked ? "shift.fill" : "shift"
        case .backspace:
            return "delete.left"
        case .enter:
            return "return"
        case .arrowLeft:
            return "arrow.left"
        case .arrowDown:
            return "arrow.down"
        case .arrowUp:
            return "arrow.up"
        case .arrowRight:
            return "arrow.right"
        }
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: compact ? 7.5 : 8.5, style: .continuous)
        let isCharacter = role == .character
        let sunken = active || isPressed

        let fg: Color = {
            if darkGlass {
                if active { return darkHud.onAccent }
                return isCharacter ? darkHud.text : darkHud.secondary
            } else {
                if active { return palette.accent }
                return isCharacter ? palette.text : palette.secondary
            }
        }()

        let baseContent = ZStack {
            if let symbol = sfSymbolName {
                let iconSize: CGFloat = {
                    switch icon {
                    case .arrowLeft, .arrowDown, .arrowUp, .arrowRight:
                        return compact ? 10.5 : 11.5
                    default:
                        return compact ? 12 : 13.5
                    }
                }()
                Image(systemName: symbol)
                    .font(.system(size: iconSize, weight: active ? .bold : .medium))
                    .foregroundStyle(fg)
            } else if !primaryLabel.isEmpty {
                let fontSize: CGFloat = isCharacter
                    ? (compact ? 13.5 : 16)
                    : (compact ? 10.5 : 12)
                let weight: Font.Weight = active
                    ? .semibold
                    : (isCharacter ? .medium : .medium)
                Text(primaryLabel)
                    .font(.system(size: fontSize, weight: weight, design: isCharacter ? .default : .monospaced))
                    .foregroundStyle(fg)
                    .lineLimit(1)
                    .minimumScaleFactor(0.72)
                    .padding(.horizontal, 3)
            }

            if locked {
                VStack {
                    Spacer(minLength: 0)
                    Capsule()
                        .fill(darkGlass ? darkHud.onAccent : palette.accent)
                        .frame(width: 13, height: 2.5)
                        .padding(.bottom, 2.5)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .modifier(
            OrbisPcKeyCapMaterialModifier(
                shape: shape,
                isCharacter: isCharacter,
                active: active,
                sunken: sunken,
                locked: locked,
                darkGlass: darkGlass,
                palette: palette,
                darkHud: darkHud
            )
        )
        .contentShape(shape)

        Group {
            if repeatable || onLongPress != nil {
                Button(action: handleTap) {
                    baseContent
                }
                .buttonStyle(.plain)
                .simultaneousGesture(holdGesture)
                .onChange(of: isHoldDragging) { _, holding in
                    if !holding && isPressed {
                        stopHold(markEnded: true)
                    }
                }
                .onDisappear { stopHold(markEnded: false) }
            } else {
                Button(action: onPress) {
                    baseContent
                }
                .buttonStyle(.plain)
            }
        }
        .accessibilityElement()
        .accessibilityLabel(accessibilityLabel)
        .accessibilityAddTraits(active ? [.isButton, .isSelected] : .isButton)
        .accessibilityIdentifier(identifier)
    }
}

private struct OrbisPcKeyCapMaterialModifier: ViewModifier {
    let shape: RoundedRectangle
    let isCharacter: Bool
    let active: Bool
    let sunken: Bool
    let locked: Bool
    let darkGlass: Bool
    let palette: OrbisPalette
    let darkHud: OrbisPalette

    func body(content: Content) -> some View {
        if darkGlass {
            let bg: Color = {
                if active { return darkHud.accent }
                if sunken { return darkHud.lift }
                return isCharacter ? darkHud.lift.opacity(0.82) : darkHud.lift.opacity(0.48)
            }()
            let border: Color = active
                ? darkHud.accent.opacity(0.85)
                : darkHud.outline.opacity(isCharacter ? 0.72 : 0.45)
            content
                .background(bg, in: shape)
                .overlay(shape.strokeBorder(border, lineWidth: 0.75))
        } else if sunken {
            content.stagePorcelainSurface(
                shape,
                palette: palette,
                inset: true,
                intensity: locked ? 0.62 : 0.44
            )
        } else if isCharacter {
            content.stagePorcelainSurface(
                shape,
                palette: palette,
                inset: false,
                intensity: 0.36
            )
        } else {
            // Peripheral/modifier keys sit calmly on flat `surface-lift` without outer drop shadow
            // so the primary character keycaps stand out immediately.
            content.background {
                shape
                    .fill(palette.lift)
                    .overlay(shape.strokeBorder(palette.outline.opacity(0.58), lineWidth: 0.65))
            }
        }
    }
}

// MARK: - Direct-to-Screen Soft Keyboard & CJK IME Proxy

private final class RemoteDesktopDirectUITextField: UITextField {
    var onEmptyBackspace: (() -> Void)?
    var onExplicitReturn: (() -> Void)?
    var onPasteMultiline: ((String) -> Void)?

    override var hasText: Bool { true }

    override func paste(_ sender: Any?) {
        if let clip = UIPasteboard.general.string, !clip.isEmpty {
            let normalized = clip
                .replacingOccurrences(of: "\r\n", with: "\n")
                .replacingOccurrences(of: "\r", with: "\n")
            if normalized.contains("\n") {
                if normalized == "\n" {
                    onExplicitReturn?()
                } else {
                    onPasteMultiline?(normalized)
                }
                return
            }
        }
        super.paste(sender)
    }

    override func insertText(_ text: String) {
        if markedTextRange == nil {
            let normalized = text
                .replacingOccurrences(of: "\r\n", with: "\n")
                .replacingOccurrences(of: "\r", with: "\n")
            if normalized == "\n" {
                onExplicitReturn?()
                return
            }
            if normalized.count > 1, normalized.contains("\n") {
                onPasteMultiline?(normalized)
                return
            }
        }
        super.insertText(text)
    }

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
    let shouldInterceptCommandModifiers: () -> Bool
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
                if marked.count == 1,
                   let scalar = marked.unicodeScalars.first,
                   scalar.value >= 0x21, scalar.value <= 0x7e,
                   parent.shouldInterceptCommandModifiers() {
                    field.unmarkText()
                    field.text = ""
                    parent.onComposingChanged("")
                    parent.onCommitText(marked)
                    return
                }
                parent.onComposingChanged(marked)
                return
            }
            parent.onComposingChanged("")
            if let committed = field.text, !committed.isEmpty {
                field.text = ""
                parent.onCommitText(committed)
            }
        }

        func handleExplicitReturn(on textField: UITextField) {
            if textField.markedTextRange == nil {
                if let committed = textField.text, !committed.isEmpty {
                    textField.text = ""
                    parent.onCommitText(committed)
                }
                parent.onComposingChanged("")
                parent.onPressKey("Enter")
            }
        }

        func handlePasteMultiline(_ normalized: String, on textField: UITextField) {
            if textField.markedTextRange == nil, let committed = textField.text, !committed.isEmpty {
                textField.text = ""
                parent.onCommitText(committed)
            }
            parent.onComposingChanged("")
            parent.onCommitText(normalized)
        }

        func textFieldShouldReturn(_ textField: UITextField) -> Bool {
            handleExplicitReturn(on: textField)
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
        field.onExplicitReturn = { [weak coordinator = context.coordinator, weak field] in
            guard let coordinator, let field else { return }
            coordinator.handleExplicitReturn(on: field)
        }
        field.onPasteMultiline = { [weak coordinator = context.coordinator, weak field] normalized in
            guard let coordinator, let field else { return }
            coordinator.handlePasteMultiline(normalized, on: field)
        }
        return field
    }

    func updateUIView(_ uiView: RemoteDesktopDirectUITextField, context: Context) {
        context.coordinator.parent = self
        uiView.onEmptyBackspace = {
            context.coordinator.parent.onBackspace()
        }
        uiView.onExplicitReturn = { [weak coordinator = context.coordinator, weak uiView] in
            guard let coordinator, let uiView else { return }
            coordinator.handleExplicitReturn(on: uiView)
        }
        uiView.onPasteMultiline = { [weak coordinator = context.coordinator, weak uiView] normalized in
            guard let coordinator, let uiView else { return }
            coordinator.handlePasteMultiline(normalized, on: uiView)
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

struct RemoteDesktopCanvasRepresentable: View {
    @ObservedObject var desktop: RemoteDesktopController
    let isMacHost: Bool
    let wheelModeLocked: Bool
    @Binding var zoomScale: CGFloat
    let resetZoomToken: Int
    var toggleOverviewToken: Int = 0
    var imePanY: CGFloat = 0
    var isStageMode: Bool = false
    var forceShowCursor: Bool = false
    var onStageDirectTapNormY: ((Double) -> Void)? = nil
    var onWideViewportChanged: ((RemoteDesktopInputGeometry.StageWideViewportIndicator?) -> Void)? = nil

    var body: some View {
        RemoteDesktopCanvasHostRepresentable(
            desktop: desktop,
            isMacHost: isMacHost,
            wheelModeLocked: wheelModeLocked,
            zoomScale: $zoomScale,
            resetZoomToken: resetZoomToken,
            toggleOverviewToken: toggleOverviewToken,
            imePanY: imePanY,
            isStageMode: isStageMode,
            forceShowCursor: forceShowCursor,
            onStageDirectTapNormY: onStageDirectTapNormY,
            onWideViewportChanged: onWideViewportChanged
        )
        .orbisContentOwnsHorizontalDrag()
    }
}

private struct RemoteDesktopCanvasHostRepresentable: UIViewRepresentable {
    @ObservedObject var desktop: RemoteDesktopController
    let isMacHost: Bool
    let wheelModeLocked: Bool
    @Binding var zoomScale: CGFloat
    let resetZoomToken: Int
    var toggleOverviewToken: Int = 0
    var imePanY: CGFloat = 0
    var isStageMode: Bool = false
    var forceShowCursor: Bool = false
    var onStageDirectTapNormY: ((Double) -> Void)? = nil
    var onWideViewportChanged: ((RemoteDesktopInputGeometry.StageWideViewportIndicator?) -> Void)? = nil

    final class Coordinator {
        var parent: RemoteDesktopCanvasHostRepresentable
        init(_ parent: RemoteDesktopCanvasHostRepresentable) {
            self.parent = parent
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeUIView(context: Context) -> RemoteDesktopCanvasUIView {
        let coordinator = context.coordinator
        let view = RemoteDesktopCanvasUIView()
        view.seedInitialZoomState(
            initialScale: zoomScale,
            resetZoomToken: resetZoomToken,
            toggleOverviewToken: toggleOverviewToken
        )
        view.bind(controller: desktop, onZoomChanged: { [weak coordinator] nextZoom in
            DispatchQueue.main.async {
                guard let coordinator else { return }
                if abs(coordinator.parent.zoomScale - nextZoom) > 0.005 {
                    coordinator.parent.zoomScale = nextZoom
                }
            }
        })
        return view
    }

    func updateUIView(_ uiView: RemoteDesktopCanvasUIView, context: Context) {
        context.coordinator.parent = self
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
            resetZoomToken: resetZoomToken,
            toggleOverviewToken: toggleOverviewToken,
            imePanY: imePanY,
            isStageMode: isStageMode,
            forceShowCursor: forceShowCursor,
            stageState: desktop.stageState,
            onStageDirectTapNormY: onStageDirectTapNormY,
            onWideViewportChanged: onWideViewportChanged,
            mouseSwitchState: desktop.mouseSwitchState
        )
    }

    static func dismantleUIView(_ uiView: RemoteDesktopCanvasUIView, coordinator: Coordinator) {
        uiView.unbind()
    }
}

final class RemoteDesktopCanvasUIView: UIView, UIGestureRecognizerDelegate {
    private let contentContainer = UIView()
    private let imageLayer = CALayer()
    private let videoLayer = AVSampleBufferDisplayLayer()
    private let cursorView = RemoteDesktopCursorOverlayUIView()

    private weak var controller: RemoteDesktopController?
    private var frameObserverToken: UUID?
    private var renderedSessionId: String?
    private(set) var renderedVideoSeq: UInt32?
    private var lifecycleObservers: [NSObjectProtocol] = []
    private var onZoomChanged: ((CGFloat) -> Void)?

    private var controlEnabled = false
    private var isMacHost = true
    private var dragLocked = false
    private var wheelModeLocked = false
    private var pointerMode: RemoteDesktopPointerMode = .trackpad
    private var forceShowCursor = false
    private var videoSize: CGSize = CGSize(width: 1920, height: 1080)
    private var cursorNormX: Double = 500
    private var cursorNormY: Double = 500
    private var cursorVisible = true
    private var appliedResetToken: Int = 0
    private var appliedToggleOverviewToken: Int = 0
    private var lastReportedWideIndicator: RemoteDesktopInputGeometry.StageWideViewportIndicator? = nil

    private var scale: CGFloat = 1.0
    private var translation: CGPoint = .zero
    private var imePanY: CGFloat = 0
    private var isStageMode = false
    private var stageState: RemoteDesktopStageState? = nil
    private var lastFramedStageWindowId: String? = nil
    private var wasBaseHorizontallyPannable = false
    private var onStageDirectTapNormY: ((Double) -> Void)?
    private var onWideViewportChanged: ((RemoteDesktopInputGeometry.StageWideViewportIndicator?) -> Void)?
    private var mouseSwitchState = StageMouseSwitchState()
    private var scrollSentBegan = false
    private var scrollMomentumOpen = false
    private var pinchAnchorInContent: CGPoint = .zero
    private var isPinching = false

    private var panStartPoint: CGPoint = .zero
    private var lastPanPoint: CGPoint = .zero
    private var panUsesWheelMode = false
    private var oneFingerAxis: RemoteDesktopInputGeometry.StageSingleFingerAxis = .undecided
    private var cameraPanMovedInStroke = false
    private var cameraFlingTask: Task<Void, Never>?
    private var lastTwoFingerPoint: CGPoint = .zero
    private var lastSingleTapTime: TimeInterval = 0
    private var lastSingleTapLocation: CGPoint = .zero
    private var isDragging = false
    private var panOwnsCanvasLeft = false
    private var dragMode: RemoteDesktopPointerMode?

    private var longPressStartPoint: CGPoint = .zero
    private var longPressLastPoint: CGPoint = .zero
    private var longPressDragging = false
    private var longPressOwnsCanvasLeft = false
    private var longPressDragUsesRelativeChord = false

    private final class ArmedOneShotTouchStroke {
        let touchKey: ObjectIdentifier
        let button: RemoteDesktopMouseButton
        let startLoc: CGPoint
        var lastLoc: CGPoint
        let normX0: Double
        let normY0: Double
        var downSent = false
        var dragBrokenOut = false
        var armTask: Task<Void, Never>?

        init(
            touchKey: ObjectIdentifier,
            button: RemoteDesktopMouseButton,
            startLoc: CGPoint,
            normX0: Double,
            normY0: Double
        ) {
            self.touchKey = touchKey
            self.button = button
            self.startLoc = startLoc
            self.lastLoc = startLoc
            self.normX0 = normX0
            self.normY0 = normY0
        }
    }

    private var armedStroke: ArmedOneShotTouchStroke?
    private weak var singleTapRecognizer: UITapGestureRecognizer?
    private weak var oneFingerPanRecognizer: UIPanGestureRecognizer?
    private weak var oneFingerLongPressRecognizer: UILongPressGestureRecognizer?
    private weak var twoFingerHoldRecognizer: StageMultiFingerHoldGestureRecognizer?
    private weak var threeFingerHoldRecognizer: StageMultiFingerHoldGestureRecognizer?
    private var multiHoldButton: RemoteDesktopMouseButton?
    private var multiHoldDragBrokenOut = false
    private var multiHoldUsesRelative = false

    private var pendingScrollX: Double = 0
    private var pendingScrollY: Double = 0
    private var lastScrollEmitUptime: TimeInterval = 0
    private var scrollCoalesceTask: Task<Void, Never>?
    private static let minScrollEmitIntervalSec: TimeInterval = 0.008 // Cap to 120Hz VSync cadence
    private var scrollAnchorNormX: Double? = nil
    private var scrollAnchorNormY: Double? = nil
    private var isOneFingerStageScrolling = false
    private var scrollFlingTask: Task<Void, Never>?
    private var hostMomentumActiveUntilUptime: TimeInterval = 0
    private var directDragEdgeTask: Task<Void, Never>?
    private var activeDirectDragPoint: CGPoint?
    private var activeDirectDragButton: RemoteDesktopMouseButton = .left
    private var activeNativeTouchSlots: [ObjectIdentifier: Int] = [:]
    private var activeRawCanvasTouches: Set<ObjectIdentifier> = []
    private let cursorFollowMargin: CGFloat = 48.0
    private let directEdgeZone: CGFloat = 42.0
    private let directEdgeMaxStep: CGFloat = 11.0
    private static let stationaryHoldMoveSlopPt: CGFloat = 8.0

    private var canForwardNativeStylusStream: Bool {
        controlEnabled
            && isStageMode
            && pointerMode == .direct
            && !wheelModeLocked
            && !dragLocked
            && mouseSwitchState.armedOneShot == nil
            && !mouseSwitchState.hasHeldNonLeftButton
            && scale <= 1.01
            && (controller?.supportsNativeStageTouch == true)
    }

    private static func isStylusTouch(_ touch: UITouch) -> Bool {
        touch.type == .pencil || touch.type == .stylus
    }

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

        let nc = NotificationCenter.default
        lifecycleObservers = [
            nc.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
                self?.cancelInFlightGesturesOnDeactivate()
            },
            nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
                self?.cancelInFlightGesturesOnDeactivate()
            },
            nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
                self?.recoverAfterForegroundResume()
            },
            nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                self?.recoverAfterForegroundResume()
            },
        ]

        installGestures()
    }

    deinit {
        for obs in lifecycleObservers {
            NotificationCenter.default.removeObserver(obs)
        }
        lifecycleObservers.removeAll()
        if let token = frameObserverToken, let ctrl = controller {
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    ctrl.removeFrameRenderObserver(token)
                }
            } else {
                Task { @MainActor [weak ctrl] in
                    ctrl?.removeFrameRenderObserver(token)
                }
            }
        }
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func simulateDisplayLayerFlushRecoveryForTesting() {
        recoverDisplayLayerIfNeeded(forceFlush: true)
    }

    func renderDecodedFrameForTesting(_ decoded: RemoteDesktopVideoDecoder.DecodedDesktopFrame) {
        renderDecodedFrame(decoded)
    }

    private func recoverDisplayLayerIfNeeded(forceFlush: Bool = false) {
        if forceFlush || videoLayer.status == .failed || videoLayer.requiresFlushToResumeDecoding {
            renderedVideoSeq = nil
            videoLayer.flush()
            if let ctrl = controller,
               let activeSid = ctrl.activeSessionId,
               let latest = ctrl.latestDecodedFrame,
               latest.sessionId == activeSid {
                renderDecodedFrame(latest)
            }
        }
    }

    private func syncCanvasTouchActivity(beganNewTouch: Bool = false) {
        let recognizerActive = (gestureRecognizers ?? []).contains {
            $0.state == .began || $0.state == .changed
        }
        let active = !activeRawCanvasTouches.isEmpty
            || recognizerActive
            || armedStroke != nil
            || multiHoldButton != nil
            || isDragging
            || longPressDragging
        controller?.noteCanvasTouch(active: active, beganNewTouch: beganNewTouch)
    }

    private func cancelInFlightGesturesOnDeactivate() {
        activeRawCanvasTouches.removeAll()
        scrollFlingTask?.cancel()
        scrollFlingTask = nil
        cameraFlingTask?.cancel()
        cameraFlingTask = nil
        scrollCoalesceTask?.cancel()
        scrollCoalesceTask = nil
        lastScrollEmitUptime = 0
        stopDirectEdgeAutoPan()
        if let stroke = armedStroke {
            stroke.armTask?.cancel()
            armedStroke = nil
            if stroke.downSent {
                controller?.setCanvasHeldButton(stroke.button, pressed: false)
                controller?.completeOneShotMouseGestureIfIdle()
            }
        }
        if let heldMulti = multiHoldButton {
            multiHoldButton = nil
            multiHoldDragBrokenOut = false
            controller?.setCanvasHeldButton(heldMulti, pressed: false)
        }
        if panOwnsCanvasLeft || longPressOwnsCanvasLeft {
            panOwnsCanvasLeft = false
            longPressOwnsCanvasLeft = false
            controller?.setCanvasHeldButton(.left, pressed: false)
        }
        isPinching = false
        isDragging = false
        dragMode = nil
        longPressDragging = false
        longPressDragUsesRelativeChord = false
        isOneFingerStageScrolling = false
        oneFingerAxis = .undecided
        cameraPanMovedInStroke = false
        scrollAnchorNormX = nil
        scrollAnchorNormY = nil
        pendingScrollX = 0
        pendingScrollY = 0
        controller?.noteCanvasTouch(active: false)
        if !activeNativeTouchSlots.isEmpty {
            let cancelPoints = activeNativeTouchSlots.values.sorted().map { slot in
                RemoteDesktopTouchPoint(id: slot, normX: cursorNormX, normY: cursorNormY)
            }
            activeNativeTouchSlots.removeAll()
            controller?.sendTouchInput(action: "cancel", touches: cancelPoints)
        }
        syncCursorOverlayVisuals()
        for recognizer in gestureRecognizers ?? [] {
            if recognizer.state == .began || recognizer.state == .changed {
                recognizer.isEnabled = false
                recognizer.isEnabled = true
            }
        }
    }

    private func recoverAfterForegroundResume() {
        cancelInFlightGesturesOnDeactivate()
        isMultipleTouchEnabled = true
        isUserInteractionEnabled = true
        for recognizer in gestureRecognizers ?? [] where !recognizer.isEnabled {
            recognizer.isEnabled = true
        }
        let minScale = RemoteDesktopInputGeometry.minViewportScale(containerSize: bounds.size, videoRect: fittedRect)
        if !scale.isFinite || scale < minScale - 0.001 {
            scale = 1.0
            translation = .zero
        } else {
            scale = RemoteDesktopInputGeometry.clampViewportScale(scale, minScale: minScale)
        }
        if !translation.x.isFinite || !translation.y.isFinite {
            translation = .zero
        }
        recoverDisplayLayerIfNeeded()
        clampTranslation()
        applyViewportTransform()
        updateCursorOverlayPosition()
        setNeedsLayout()
        onZoomChanged?(scale)
    }

    func seedInitialZoomState(initialScale: CGFloat, resetZoomToken: Int, toggleOverviewToken: Int = 0) {
        appliedResetToken = resetZoomToken
        appliedToggleOverviewToken = toggleOverviewToken
        let clamped = initialScale.isFinite ? min(5.0, max(0.25, initialScale)) : 1.0
        scale = clamped
        if clamped <= 1.001 {
            translation = .zero
        }
    }

    func bind(controller: RemoteDesktopController, onZoomChanged: @escaping (CGFloat) -> Void) {
        if let prevToken = frameObserverToken {
            self.controller?.removeFrameRenderObserver(prevToken)
            frameObserverToken = nil
        }
        self.controller = controller
        self.onZoomChanged = onZoomChanged

        if controller.frameSize.width > 0 && controller.frameSize.height > 0 {
            videoSize = controller.frameSize
        }

        frameObserverToken = controller.addFrameRenderObserver { [weak self] decoded in
            guard let self else { return }
            self.renderDecodedFrame(decoded)
        }
        if let token = frameObserverToken {
            controller.setViewportRectProvider(token) { [weak self] in
                guard let self else { return .full }
                return ScreenQrRecognizer.computeVisibleNormalizedRect(
                    containerSize: self.bounds.size,
                    videoRect: self.fittedRect,
                    scale: self.scale,
                    translation: self.translation,
                    extraPanY: self.imePanY
                )
            }
        }

        if let activeSid = controller.activeSessionId,
           let latest = controller.latestDecodedFrame,
           latest.sessionId == activeSid {
            renderDecodedFrame(latest)
        } else if let existingImage = controller.latestFrameImage {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            imageLayer.contents = existingImage
            CATransaction.commit()
        }
    }

    func unbind() {
        activeRawCanvasTouches.removeAll()
        cancelActiveScrollInertia(sendEndedIfOpen: true)
        cameraFlingTask?.cancel()
        cameraFlingTask = nil
        scrollCoalesceTask?.cancel()
        scrollCoalesceTask = nil
        stopDirectEdgeAutoPan()
        if let stroke = armedStroke {
            stroke.armTask?.cancel()
            armedStroke = nil
        }
        multiHoldButton = nil
        multiHoldDragBrokenOut = false
        panOwnsCanvasLeft = false
        longPressOwnsCanvasLeft = false
        controller?.noteCanvasTouch(active: false, surface: .canvas)
        if isStageMode {
            controller?.releaseCanvasHeldButtons()
        } else {
            controller?.releaseAllMouseButtons(sendWireEvents: true)
        }
        if let token = frameObserverToken {
            controller?.removeFrameRenderObserver(token)
            frameObserverToken = nil
        }
        renderedSessionId = nil
        renderedVideoSeq = nil
        controller = nil
        onZoomChanged = nil
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        imageLayer.contents = nil
        videoLayer.flushAndRemoveImage()
        videoLayer.isHidden = true
        CATransaction.commit()
    }

    private func allocateTouchSlot(for touch: UITouch) -> Int {
        let key = ObjectIdentifier(touch)
        if let existing = activeNativeTouchSlots[key] {
            return existing
        }
        let used = Set(activeNativeTouchSlots.values)
        let slot = (0..<10).first(where: { !used.contains($0) }) ?? (activeNativeTouchSlots.count % 10)
        activeNativeTouchSlots[key] = slot
        return slot
    }

    private func buildNativeTouchPoint(for touch: UITouch, slot: Int) -> RemoteDesktopTouchPoint? {
        let loc = touch.location(in: self)
        let contentPoint = viewPointToContentPoint(loc)
        let rect = fittedRect
        guard rect.width > 0, rect.height > 0 else { return nil }
        let clampedX = min(1000.0, max(0.0, Double((contentPoint.x - rect.minX) / rect.width) * 1000.0))
        let clampedY = min(1000.0, max(0.0, Double((contentPoint.y - rect.minY) / rect.height) * 1000.0))
        let isPencil = touch.type == .pencil || touch.type == .stylus
        var pressure: Double? = nil
        if touch.maximumPossibleForce > 0 {
            pressure = min(1.0, max(0.02, Double(touch.force / touch.maximumPossibleForce)))
        } else if isPencil {
            pressure = 0.5
        }
        var tiltX: Int? = nil
        var tiltY: Int? = nil
        if isPencil {
            let alt = Double(touch.altitudeAngle)
            let az = Double(touch.azimuthAngle(in: self))
            let tiltMag = max(0.0, (Double.pi * 0.5) - alt) * (180.0 / Double.pi)
            tiltX = Int((cos(az) * tiltMag).rounded())
            tiltY = Int((sin(az) * tiltMag).rounded())
        }
        return RemoteDesktopTouchPoint(
            id: slot,
            normX: clampedX,
            normY: clampedY,
            pressure: pressure,
            tiltX: tiltX,
            tiltY: tiltY,
            pointerType: isPencil ? "pen" : "touch"
        )
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        for touch in touches {
            activeRawCanvasTouches.insert(ObjectIdentifier(touch))
        }
        syncCanvasTouchActivity(beganNewTouch: true)
        let nowUptime = ProcessInfo.processInfo.systemUptime
        if scrollFlingTask != nil || scrollMomentumOpen || nowUptime < hostMomentumActiveUntilUptime {
            scrollFlingTask?.cancel()
            scrollFlingTask = nil
            scrollMomentumOpen = false
            hostMomentumActiveUntilUptime = 0
            if controlEnabled {
                controller?.sendTrackpadScroll(
                    deltaX: 0,
                    deltaY: 0,
                    scrollPhase: .cancelled,
                    normX: scrollAnchorNormX,
                    normY: scrollAnchorNormY
                )
            }
        }
        let stylusTouches = touches.filter(Self.isStylusTouch)
        if (canForwardNativeStylusStream && !stylusTouches.isEmpty) || !activeNativeTouchSlots.isEmpty {
            var pts: [RemoteDesktopTouchPoint] = []
            for touch in stylusTouches {
                let slot = allocateTouchSlot(for: touch)
                if let pt = buildNativeTouchPoint(for: touch, slot: slot) {
                    pts.append(pt)
                }
            }
            if let first = pts.first, activeNativeTouchSlots.count == pts.count {
                onStageDirectTapNormY?(first.normY)
            }
            if !pts.isEmpty {
                controller?.sendTouchInput(action: "down", touches: pts)
                return
            }
        }

        let liveFingerCount = event?.allTouches?.filter {
            $0.phase != .ended && $0.phase != .cancelled
        }.count ?? touches.count

        if let stroke = armedStroke, liveFingerCount >= 2, !stroke.downSent {
            // 2nd finger landed within 40ms disambiguation window (e.g. pinch-zoom): abort before sending `down`.
            stroke.armTask?.cancel()
            armedStroke = nil
            super.touchesBegan(touches, with: event)
            return
        }

        if armedStroke == nil,
           liveFingerCount == 1,
           let touch = touches.first,
           controlEnabled,
           !wheelModeLocked,
           let ctrl = controller,
           ctrl.mouseSwitchState.backgroundHeldButtons.isEmpty,
           let armedBtn = ctrl.mouseSwitchState.armedOneShot {
            let loc = touch.location(in: self)
            let resolvedNorm: (normX: Double, normY: Double)? = {
                switch pointerMode {
                case .trackpad:
                    return (cursorNormX, cursorNormY)
                case .direct:
                    let cp = viewPointToContentPoint(loc)
                    return RemoteDesktopInputGeometry.normalizePoint(cp, in: fittedRect)
                }
            }()
            if let norm = resolvedNorm {
                let touchKey = ObjectIdentifier(touch)
                let stroke = ArmedOneShotTouchStroke(
                    touchKey: touchKey,
                    button: armedBtn,
                    startLoc: loc,
                    normX0: norm.normX,
                    normY0: norm.normY
                )
                stroke.armTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .milliseconds(40))
                    guard !Task.isCancelled,
                          let self,
                          let active = self.armedStroke,
                          active.touchKey == touchKey,
                          !active.downSent else {
                        return
                    }
                    self.engageArmedStrokeDown(active)
                }
                armedStroke = stroke
            }
        }
        super.touchesBegan(touches, with: event)
    }

    private func engageArmedStrokeDown(_ stroke: ArmedOneShotTouchStroke) {
        guard !stroke.downSent, let ctrl = controller, controlEnabled else { return }
        _ = ctrl.consumeArmedOneShotButton()
        stroke.downSent = true
        lastSingleTapTime = 0
        cursorNormX = stroke.normX0
        cursorNormY = stroke.normY0
        OrbisHaptics.commit()
        onStageDirectTapNormY?(stroke.normY0)
        ctrl.setCanvasHeldButton(stroke.button, pressed: true, normX: stroke.normX0, normY: stroke.normY0)
        mouseSwitchState = ctrl.mouseSwitchState
        syncCursorOverlayVisuals()
        updateCursorOverlayPosition()
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        if let stroke = armedStroke,
           let touch = touches.first(where: { ObjectIdentifier($0) == stroke.touchKey }) {
            let loc = touch.location(in: self)
            let dist = hypot(loc.x - stroke.startLoc.x, loc.y - stroke.startLoc.y)
            if dist >= Self.stationaryHoldMoveSlopPt {
                if !stroke.downSent {
                    stroke.armTask?.cancel()
                    engageArmedStrokeDown(stroke)
                }
                stroke.dragBrokenOut = true
            }
            if stroke.downSent && stroke.dragBrokenOut {
                let dx = loc.x - stroke.lastLoc.x
                let dy = loc.y - stroke.lastLoc.y
                switch pointerMode {
                case .trackpad:
                    let adjustedDelta = CGSize(width: dx / max(0.25, scale), height: dy / max(0.25, scale))
                    controller?.sendTrackpadMove(viewDelta: adjustedDelta, videoRectSize: fittedRect.size)
                    if let ctrl = controller {
                        cursorNormX = ctrl.localCursorNormX
                        cursorNormY = ctrl.localCursorNormY
                        followCursorIfZoomed()
                        updateCursorOverlayPosition()
                    }
                case .direct:
                    updateDirectEdgeAutoPan(touchPoint: loc, button: stroke.button)
                    let cp = viewPointToContentPoint(loc)
                    if let norm = RemoteDesktopInputGeometry.normalizePoint(cp, in: fittedRect) {
                        cursorNormX = norm.normX
                        cursorNormY = norm.normY
                        controller?.sendMouseDragMove(
                            button: stroke.button.wireName,
                            normX: norm.normX,
                            normY: norm.normY
                        )
                        updateCursorOverlayPosition()
                    }
                }
            }
            stroke.lastLoc = loc
            return
        }
        if !activeNativeTouchSlots.isEmpty {
            let movedStylus = touches.contains { activeNativeTouchSlots[ObjectIdentifier($0)] != nil }
            if movedStylus {
                let allActive = event?.allTouches?.filter { activeNativeTouchSlots[ObjectIdentifier($0)] != nil } ?? touches
                var pts: [RemoteDesktopTouchPoint] = []
                for touch in allActive {
                    guard let slot = activeNativeTouchSlots[ObjectIdentifier(touch)],
                          let pt = buildNativeTouchPoint(for: touch, slot: slot) else { continue }
                    pts.append(pt)
                }
                if !pts.isEmpty {
                    controller?.sendTouchInput(action: "move", touches: pts)
                }
                return
            }
        }
        super.touchesMoved(touches, with: event)
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        for touch in touches {
            activeRawCanvasTouches.remove(ObjectIdentifier(touch))
        }
        defer { syncCanvasTouchActivity() }
        if let stroke = armedStroke,
           let touch = touches.first(where: { ObjectIdentifier($0) == stroke.touchKey }) {
            stroke.armTask?.cancel()
            stopDirectEdgeAutoPan()
            armedStroke = nil
            let loc = touch.location(in: self)
            if let ctrl = controller {
                if !stroke.downSent {
                    _ = ctrl.consumeArmedOneShotButton()
                    lastSingleTapTime = 0
                    OrbisHaptics.selectionChanged()
                    onStageDirectTapNormY?(stroke.normY0)
                    switch pointerMode {
                    case .trackpad:
                        ctrl.sendTrackpadClick(button: stroke.button.wireName)
                    case .direct:
                        ctrl.sendDirectTap(normX: stroke.normX0, normY: stroke.normY0, button: stroke.button.wireName)
                    }
                    ctrl.completeOneShotMouseGestureIfIdle()
                } else {
                    if stroke.dragBrokenOut,
                       pointerMode == .direct,
                       let norm = RemoteDesktopInputGeometry.normalizePoint(viewPointToContentPoint(loc), in: fittedRect) {
                        cursorNormX = norm.normX
                        cursorNormY = norm.normY
                        ctrl.setCanvasHeldButton(stroke.button, pressed: false, normX: norm.normX, normY: norm.normY)
                    } else {
                        cursorNormX = ctrl.localCursorNormX
                        cursorNormY = ctrl.localCursorNormY
                        ctrl.setCanvasHeldButton(stroke.button, pressed: false)
                    }
                    ctrl.completeOneShotMouseGestureIfIdle()
                }
                mouseSwitchState = ctrl.mouseSwitchState
            }
            syncCursorOverlayVisuals()
            updateCursorOverlayPosition()
            return
        }
        if !activeNativeTouchSlots.isEmpty {
            var pts: [RemoteDesktopTouchPoint] = []
            for touch in touches {
                let key = ObjectIdentifier(touch)
                guard let slot = activeNativeTouchSlots.removeValue(forKey: key) else { continue }
                if let pt = buildNativeTouchPoint(for: touch, slot: slot) {
                    pts.append(pt)
                } else {
                    pts.append(RemoteDesktopTouchPoint(id: slot, normX: cursorNormX, normY: cursorNormY))
                }
            }
            if !pts.isEmpty {
                controller?.sendTouchInput(action: "up", touches: pts)
                return
            }
        }
        super.touchesEnded(touches, with: event)
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        for touch in touches {
            activeRawCanvasTouches.remove(ObjectIdentifier(touch))
        }
        defer { syncCanvasTouchActivity() }
        if let stroke = armedStroke,
           touches.contains(where: { ObjectIdentifier($0) == stroke.touchKey }) {
            stroke.armTask?.cancel()
            stopDirectEdgeAutoPan()
            armedStroke = nil
            if let ctrl = controller {
                if stroke.downSent {
                    ctrl.setCanvasHeldButton(stroke.button, pressed: false)
                    ctrl.completeOneShotMouseGestureIfIdle()
                }
                mouseSwitchState = ctrl.mouseSwitchState
            }
            syncCursorOverlayVisuals()
            updateCursorOverlayPosition()
            return
        }
        if !activeNativeTouchSlots.isEmpty {
            var pts: [RemoteDesktopTouchPoint] = []
            for touch in touches {
                let key = ObjectIdentifier(touch)
                guard let slot = activeNativeTouchSlots.removeValue(forKey: key) else { continue }
                if let pt = buildNativeTouchPoint(for: touch, slot: slot) {
                    pts.append(pt)
                } else {
                    pts.append(RemoteDesktopTouchPoint(id: slot, normX: cursorNormX, normY: cursorNormY))
                }
            }
            if !pts.isEmpty {
                controller?.sendTouchInput(action: "cancel", touches: pts)
                return
            }
        }
        super.touchesCancelled(touches, with: event)
    }

    override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        if !activeNativeTouchSlots.isEmpty {
            return false
        }
        if multiHoldButton != nil
            || twoFingerHoldRecognizer?.state == .began
            || twoFingerHoldRecognizer?.state == .changed
            || threeFingerHoldRecognizer?.state == .began
            || threeFingerHoldRecognizer?.state == .changed {
            if gestureRecognizer !== twoFingerHoldRecognizer && gestureRecognizer !== threeFingerHoldRecognizer {
                return false
            }
        }
        if armedStroke != nil {
            if gestureRecognizer === singleTapRecognizer
                || gestureRecognizer === oneFingerPanRecognizer
                || gestureRecognizer === oneFingerLongPressRecognizer {
                return false
            }
        }
        if wheelModeLocked && controlEnabled {
            if gestureRecognizer === oneFingerLongPressRecognizer
                || gestureRecognizer === twoFingerHoldRecognizer
                || gestureRecognizer === threeFingerHoldRecognizer {
                return false
            }
        }
        return super.gestureRecognizerShouldBegin(gestureRecognizer)
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        if canForwardNativeStylusStream && Self.isStylusTouch(touch) {
            return false
        }
        return true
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
        resetZoomToken: Int,
        toggleOverviewToken: Int = 0,
        imePanY: CGFloat = 0,
        isStageMode: Bool = false,
        forceShowCursor: Bool = false,
        stageState: RemoteDesktopStageState? = nil,
        onStageDirectTapNormY: ((Double) -> Void)? = nil,
        onWideViewportChanged: ((RemoteDesktopInputGeometry.StageWideViewportIndicator?) -> Void)? = nil,
        mouseSwitchState: StageMouseSwitchState = StageMouseSwitchState()
    ) {
        if self.controller !== controller
            || frameObserverToken == nil
            || !(controller.hasFrameRenderObserver(frameObserverToken!)) {
            bind(controller: controller, onZoomChanged: onZoomChanged ?? { _ in })
        }
        if controller.activeSessionId == nil && renderedSessionId != nil {
            renderedSessionId = nil
            renderedVideoSeq = nil
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            imageLayer.contents = nil
            if !videoLayer.isHidden {
                videoLayer.flushAndRemoveImage()
                videoLayer.isHidden = true
            } else {
                videoLayer.flush()
            }
            CATransaction.commit()
        }
        let wasWheelModeLocked = self.wheelModeLocked
        self.controlEnabled = controlEnabled
        self.isMacHost = isMacHost
        self.dragLocked = dragLocked
        self.wheelModeLocked = wheelModeLocked
        if (wasWheelModeLocked && !wheelModeLocked) || !controlEnabled {
            cancelActiveScrollInertia(sendEndedIfOpen: controlEnabled)
        }
        self.pointerMode = pointerMode
        self.forceShowCursor = forceShowCursor
        self.cursorNormX = cursorNormX
        self.cursorNormY = cursorNormY
        self.cursorVisible = cursorVisible
        let stageChanged = self.isStageMode != isStageMode || self.stageState != stageState
        self.isStageMode = isStageMode
        self.stageState = stageState
        self.onStageDirectTapNormY = onStageDirectTapNormY
        self.onWideViewportChanged = onWideViewportChanged
        self.mouseSwitchState = mouseSwitchState
        if stageChanged {
            setNeedsLayout()
        }

        let nextImePanY = imePanY.isFinite ? min(0, imePanY) : 0
        if abs(self.imePanY - nextImePanY) > 0.25 {
            self.imePanY = nextImePanY
            UIView.animate(
                withDuration: 0.22,
                delay: 0,
                usingSpringWithDamping: 0.88,
                initialSpringVelocity: 0.2,
                options: [.beginFromCurrentState, .allowUserInteraction]
            ) {
                self.applyViewportTransform()
                self.updateCursorOverlayPosition()
            }
        }

        if videoSize.width > 0 && videoSize.height > 0 && self.videoSize != videoSize {
            self.videoSize = videoSize
            setNeedsLayout()
        }

        if resetZoomToken != appliedResetToken {
            appliedResetToken = resetZoomToken
            resetZoom(animated: true)
        }
        if toggleOverviewToken != appliedToggleOverviewToken {
            appliedToggleOverviewToken = toggleOverviewToken
            toggleWideOverview(animated: true)
        }

        cursorView.shape = cursorShape ?? .arrow
        syncCursorOverlayVisuals()
        updateCursorOverlayPosition()
    }

    private func syncCursorOverlayVisuals() {
        let held = controller?.mouseSwitchState.heldButtons ?? mouseSwitchState.heldButtons
        cursorView.nonLeftHeld = held.contains(.middle) || held.contains(.right)
        cursorView.dragging = dragLocked || isDragging || longPressDragging || !held.isEmpty
    }

    private func renderDecodedFrame(_ decoded: RemoteDesktopVideoDecoder.DecodedDesktopFrame) {
        let nextSize = CGSize(width: decoded.width, height: decoded.height)
        if nextSize.width > 0 && nextSize.height > 0 && videoSize != nextSize {
            videoSize = nextSize
            setNeedsLayout()
            layoutIfNeeded()
        }

        let sessionChanged = renderedSessionId != decoded.sessionId
        renderedSessionId = decoded.sessionId

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if decoded.codec == .h264 || decoded.codec == .hevc {
            imageLayer.contents = nil
            if let sampleBuffer = decoded.displaySampleBuffer {
                if sessionChanged
                    || videoLayer.status == .failed
                    || videoLayer.requiresFlushToResumeDecoding
                    || !videoLayer.isReadyForMoreMediaData {
                    videoLayer.flush()
                }
                if videoLayer.isReadyForMoreMediaData {
                    videoLayer.enqueue(sampleBuffer)
                    videoLayer.isHidden = false
                    renderedVideoSeq = decoded.seq
                } else {
                    renderedVideoSeq = nil
                }
            } else {
                renderedVideoSeq = nil
            }
        } else {
            imageLayer.contents = decoded.cgImage
            if !videoLayer.isHidden {
                videoLayer.flushAndRemoveImage()
                videoLayer.isHidden = true
            }
            renderedVideoSeq = decoded.cgImage != nil ? decoded.seq : nil
        }
        CATransaction.commit()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        contentContainer.bounds = bounds
        contentContainer.center = CGPoint(x: bounds.midX, y: bounds.midY)
        let fitted = fittedRect
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        imageLayer.frame = fitted
        videoLayer.frame = fitted
        CATransaction.commit()
        syncStageWideWindowInitialFraming(fitted: fitted)
        clampTranslation()
        if controlEnabled && (scale > 1.001 || fitted.width > bounds.width + 1.0) && !isPinching && (pointerMode == .trackpad || forceShowCursor) {
            followCursorIfZoomed()
        }
        applyViewportTransform()
        updateCursorOverlayPosition()
    }

    private var fittedRect: CGRect {
        RemoteDesktopInputGeometry.fittedVideoRect(
            containerSize: bounds.size,
            videoSize: videoSize,
            isStageMode: isStageMode,
            stageState: stageState
        )
    }

    private func syncStageWideWindowInitialFraming(fitted: CGRect) {
        guard bounds.width > 0, bounds.height > 0 else { return }
        let minScale = RemoteDesktopInputGeometry.minViewportScale(containerSize: bounds.size, videoRect: fitted)
        let clampedScale = RemoteDesktopInputGeometry.clampViewportScale(scale, minScale: minScale)
        if abs(clampedScale - scale) > 0.001 {
            scale = clampedScale
            onZoomChanged?(scale)
        }
        let baseMaxOffsetX = max(0, (fitted.width - bounds.width) * 0.5)
        let activeWinId = stageState?.activeWindowId
        if isStageMode && baseMaxOffsetX > 2.0 {
            if scale >= 0.96 && scale <= 1.02 && (!wasBaseHorizontallyPannable || activeWinId != lastFramedStageWindowId) {
                translation.x = baseMaxOffsetX
            }
            wasBaseHorizontallyPannable = true
            lastFramedStageWindowId = activeWinId
        } else {
            wasBaseHorizontallyPannable = false
            lastFramedStageWindowId = activeWinId
        }
    }

    private func updateCursorOverlayPosition() {
        // Always render the crisp local Trackpad pointer in control mode, or whenever any mouse button is actively held/latched in DirectTouch chording.
        let held = controller?.mouseSwitchState.heldButtons ?? mouseSwitchState.heldButtons
        let showCursor = controlEnabled
            && (pointerMode == .trackpad || forceShowCursor || !held.isEmpty)
            && bounds.width > 0
            && bounds.height > 0
        cursorView.isHidden = !showCursor
        guard showCursor else { return }
        let rect = fittedRect
        guard rect.width > 0, rect.height > 0 else { return }
        let x = rect.minX + CGFloat(cursorNormX / 1000.0) * rect.width
        let y = rect.minY + CGFloat(cursorNormY / 1000.0) * rect.height
        let invScale = 1.0 / max(0.25, scale)
        cursorView.transform = .identity
        cursorView.frame = CGRect(x: x - 12, y: y - 12, width: 28, height: 28)
        cursorView.transform = CGAffineTransform(scaleX: invScale, y: invScale)
    }

    // MARK: - Zoom & Transform Math

    private func toggleWideOverview(animated: Bool) {
        let fitted = fittedRect
        let minScale = RemoteDesktopInputGeometry.minViewportScale(containerSize: bounds.size, videoRect: fitted)
        guard isStageMode, minScale < 0.975 else {
            resetZoom(animated: animated)
            return
        }
        if scale <= minScale + 0.035 {
            resetZoom(animated: animated)
            return
        }
        scale = minScale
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
        onZoomChanged?(scale)
    }

    private func resetZoom(animated: Bool) {
        scale = 1.0
        let fitted = fittedRect
        let defaultOffsetX = isStageMode ? max(0, (fitted.width - bounds.width) * 0.5) : 0
        translation = CGPoint(x: defaultOffsetX, y: 0)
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
        translation = RemoteDesktopInputGeometry.clampViewportTranslation(
            translation,
            containerSize: bounds.size,
            videoRect: fittedRect,
            scale: scale
        )
    }

    private func followCursorIfZoomed() {
        let fitted = fittedRect
        let canPan = scale > 1.001 || fitted.width > bounds.width + 1.0 || fitted.height > bounds.height + 1.0
        guard canPan, bounds.width > 0, bounds.height > 0 else { return }
        let next = RemoteDesktopInputGeometry.followViewportTranslationToCursor(
            normX: cursorNormX,
            normY: cursorNormY,
            translation: translation,
            containerSize: bounds.size,
            videoRect: fitted,
            scale: scale,
            edgeMargin: cursorFollowMargin
        )
        if abs(next.x - translation.x) > 0.05 || abs(next.y - translation.y) > 0.05 {
            translation = next
            applyViewportTransform()
        }
    }

    private func updateDirectEdgeAutoPan(
        touchPoint: CGPoint?,
        button: RemoteDesktopMouseButton = .left
    ) {
        activeDirectDragPoint = touchPoint
        activeDirectDragButton = button
        let fitted = fittedRect
        let canEdgePan = scale > 1.02 || fitted.width * scale > bounds.width + 2.0 || fitted.height * scale > bounds.height + 2.0
        guard touchPoint != nil, controlEnabled, pointerMode == .direct, canEdgePan else {
            stopDirectEdgeAutoPan()
            return
        }
        guard directDragEdgeTask == nil else { return }
        directDragEdgeTask = Task { @MainActor [weak self] in
            while !Task.isCancelled,
                  let self,
                  let pt = self.activeDirectDragPoint,
                  self.controlEnabled,
                  self.pointerMode == .direct,
                  (self.scale > 1.02 || self.fittedRect.width * self.scale > self.bounds.width + 2.0) {
                let step = RemoteDesktopInputGeometry.stepDirectTouchEdgeAutoPan(
                    touchPoint: pt,
                    translation: self.translation,
                    containerSize: self.bounds.size,
                    videoRect: self.fittedRect,
                    scale: self.scale,
                    edgeZone: self.directEdgeZone,
                    maxStep: self.directEdgeMaxStep
                )
                if step.moved {
                    self.translation = step.translation
                    self.applyViewportTransform()
                    self.cursorNormX = step.normX
                    self.cursorNormY = step.normY
                    self.controller?.sendMouseDragMove(
                        button: self.activeDirectDragButton.wireName,
                        normX: step.normX,
                        normY: step.normY
                    )
                    self.updateCursorOverlayPosition()
                }
                try? await Task.sleep(for: .milliseconds(16))
            }
            self?.directDragEdgeTask = nil
        }
    }

    private func stopDirectEdgeAutoPan() {
        activeDirectDragPoint = nil
        directDragEdgeTask?.cancel()
        directDragEdgeTask = nil
    }

    private func applyViewportTransform() {
        let effectiveY = translation.y + imePanY
        let transform = CGAffineTransform(translationX: translation.x, y: effectiveY)
            .scaledBy(x: scale, y: scale)
        contentContainer.transform = transform
        reportWideViewportStateIfNeeded()
    }

    private func reportWideViewportStateIfNeeded() {
        guard let cb = onWideViewportChanged else { return }
        let next = (bounds.width > 0 && bounds.height > 0 && controller?.hasReceivedFrame == true)
            ? RemoteDesktopInputGeometry.computeStageWideViewportIndicator(
                isStageMode: isStageMode,
                containerSize: bounds.size,
                videoRect: fittedRect,
                scale: scale,
                translationX: translation.x
            )
            : nil
        let changed: Bool
        switch (lastReportedWideIndicator, next) {
        case (nil, nil):
            changed = false
        case (let a?, let b?):
            changed = a.isOverview != b.isOverview
                || abs(a.minZoom - b.minZoom) > 0.006
                || abs(a.startFraction - b.startFraction) > 0.008
                || abs(a.endFraction - b.endFraction) > 0.008
        default:
            changed = true
        }
        if changed {
            lastReportedWideIndicator = next
            DispatchQueue.main.async {
                cb(next)
            }
        }
    }

    private func viewPointToContentPoint(_ pointInSelf: CGPoint) -> CGPoint {
        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        let effectiveY = translation.y + imePanY
        let safeScale = max(0.25, scale.isFinite ? scale : 1.0)
        let dx = (pointInSelf.x - center.x - translation.x) / safeScale
        let dy = (pointInSelf.y - center.y - effectiveY) / safeScale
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
        oneFingerPanRecognizer = oneFingerPan

        let twoFingerPan = UIPanGestureRecognizer(target: self, action: #selector(handleTwoFingerPan(_:)))
        twoFingerPan.minimumNumberOfTouches = 2
        twoFingerPan.maximumNumberOfTouches = 2
        twoFingerPan.delegate = self
        addGestureRecognizer(twoFingerPan)

        let singleTap = UITapGestureRecognizer(target: self, action: #selector(handleSingleTap(_:)))
        singleTap.numberOfTouchesRequired = 1
        singleTap.numberOfTapsRequired = 1
        singleTap.delegate = self
        addGestureRecognizer(singleTap)
        singleTapRecognizer = singleTap

        let twoFingerTap = UITapGestureRecognizer(target: self, action: #selector(handleTwoFingerTap(_:)))
        twoFingerTap.numberOfTouchesRequired = 2
        twoFingerTap.numberOfTapsRequired = 1
        twoFingerTap.delegate = self
        addGestureRecognizer(twoFingerTap)

        let threeFingerTap = UITapGestureRecognizer(target: self, action: #selector(handleThreeFingerTap(_:)))
        threeFingerTap.numberOfTouchesRequired = 3
        threeFingerTap.numberOfTapsRequired = 1
        threeFingerTap.delegate = self
        addGestureRecognizer(threeFingerTap)

        let longPress = UILongPressGestureRecognizer(target: self, action: #selector(handleLongPress(_:)))
        longPress.minimumPressDuration = 0.30
        longPress.allowableMovement = 14
        longPress.numberOfTouchesRequired = 1
        longPress.delegate = self
        addGestureRecognizer(longPress)
        oneFingerLongPressRecognizer = longPress

        let twoFingerHold = StageMultiFingerHoldGestureRecognizer(
            target: self,
            action: #selector(handleMultiFingerHold(_:)),
            requiredTouches: 2
        )
        twoFingerHold.holdDuration = 0.26
        twoFingerHold.allowableMovement = 12
        twoFingerHold.delegate = self
        addGestureRecognizer(twoFingerHold)
        twoFingerHoldRecognizer = twoFingerHold

        let threeFingerHold = StageMultiFingerHoldGestureRecognizer(
            target: self,
            action: #selector(handleMultiFingerHold(_:)),
            requiredTouches: 3
        )
        threeFingerHold.holdDuration = 0.26
        threeFingerHold.allowableMovement = 14
        threeFingerHold.delegate = self
        addGestureRecognizer(threeFingerHold)
        threeFingerHoldRecognizer = threeFingerHold

        twoFingerTap.require(toFail: twoFingerHold)
        threeFingerTap.require(toFail: threeFingerHold)
    }

    private var wheelGainY: Double {
        stageMouseWheelGainY(isMacHost: isMacHost)
    }

    private var wheelGainX: Double {
        stageMouseWheelGainX(isMacHost: isMacHost)
    }

    private func startCameraHorizontalInertia(velocityX: CGFloat) {
        cameraFlingTask?.cancel()
        guard velocityX.isFinite, abs(velocityX) >= 220 else { return }
        cameraFlingTask = Task { @MainActor [weak self] in
            var vx = velocityX * 0.016
            while !Task.isCancelled, let self, abs(vx) >= 0.65 {
                try? await Task.sleep(for: .milliseconds(16))
                guard !Task.isCancelled else { break }
                let step = RemoteDesktopInputGeometry.stepStageHorizontalPanAndScroll(
                    deltaX: vx,
                    translation: self.translation,
                    containerSize: self.bounds.size,
                    videoRect: self.fittedRect,
                    scale: self.scale
                )
                guard abs(step.cameraConsumedDx) > 0.1 else { break }
                self.translation = step.nextTranslation
                self.applyViewportTransform()
                self.updateCursorOverlayPosition()
                vx *= 0.90
            }
            self?.cameraFlingTask = nil
        }
    }

    private func emitAccumulatedScroll(
        dxPts: CGFloat,
        dyPts: CGFloat,
        phase: StageScrollPhase? = nil,
        flushRemainder: Bool = false
    ) {
        guard controlEnabled else { return }
        pendingScrollX += Double(dxPts) * wheelGainX
        pendingScrollY += Double(dyPts) * wheelGainY

        let isImmediateTerminalOrStart = flushRemainder
            || phase == .began
            || phase == .ended
            || phase == .cancelled
            || !scrollSentBegan
        let now = ProcessInfo.processInfo.systemUptime
        if !isImmediateTerminalOrStart && (now - lastScrollEmitUptime) < Self.minScrollEmitIntervalSec {
            if scrollCoalesceTask == nil {
                let waitMs = max(2, Int(((Self.minScrollEmitIntervalSec - (now - lastScrollEmitUptime)) * 1000.0).rounded(.up)))
                scrollCoalesceTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .milliseconds(waitMs))
                    guard !Task.isCancelled, let self else { return }
                    self.scrollCoalesceTask = nil
                    guard self.controlEnabled, self.scrollSentBegan else { return }
                    self.emitAccumulatedScroll(dxPts: 0, dyPts: 0)
                }
            }
            return
        }

        scrollCoalesceTask?.cancel()
        scrollCoalesceTask = nil
        let sendX = Int(pendingScrollX.rounded())
        let sendY = Int(pendingScrollY.rounded())
        if sendX != 0 || sendY != 0 {
            pendingScrollX -= Double(sendX)
            pendingScrollY -= Double(sendY)
            lastScrollEmitUptime = now
            let resolvedPhase: StageScrollPhase = phase ?? (scrollSentBegan ? .changed : .began)
            if resolvedPhase == .began {
                scrollSentBegan = true
            }
            controller?.sendTrackpadScroll(
                deltaX: Double(sendX),
                deltaY: Double(sendY),
                scrollPhase: resolvedPhase,
                normX: scrollAnchorNormX,
                normY: scrollAnchorNormY
            )
        } else if flushRemainder {
            pendingScrollX = 0
            pendingScrollY = 0
            lastScrollEmitUptime = 0
            if let phase, (phase == .ended || phase == .cancelled), scrollSentBegan {
                controller?.sendTrackpadScroll(
                    deltaX: 0,
                    deltaY: 0,
                    scrollPhase: phase,
                    normX: scrollAnchorNormX,
                    normY: scrollAnchorNormY
                )
            }
        }
    }

    private func cancelActiveScrollInertia(sendEndedIfOpen: Bool) {
        scrollFlingTask?.cancel()
        scrollFlingTask = nil
        hostMomentumActiveUntilUptime = 0
        if scrollMomentumOpen {
            scrollMomentumOpen = false
            if sendEndedIfOpen && controlEnabled {
                controller?.sendTrackpadScroll(
                    deltaX: 0,
                    deltaY: 0,
                    scrollPhase: .ended,
                    normX: scrollAnchorNormX,
                    normY: scrollAnchorNormY
                )
            }
        }
    }

    private func finishScrollGestureWithMomentum(velocityPtsPerSec: CGPoint) {
        guard controlEnabled else {
            scrollSentBegan = false
            pendingScrollX = 0
            pendingScrollY = 0
            return
        }
        let speed = hypot(velocityPtsPerSec.x, velocityPtsPerSec.y)
        let willFling = speed >= 240
        if let ctrl = controller, ctrl.supportsDesktopStage, ctrl.supportsDesktopMomentum {
            scrollCoalesceTask?.cancel()
            scrollCoalesceTask = nil
            let sendX = Int(pendingScrollX.rounded())
            let sendY = Int(pendingScrollY.rounded())
            pendingScrollX = 0
            pendingScrollY = 0
            lastScrollEmitUptime = 0
            let vxLogical: Double? = willFling ? Double(velocityPtsPerSec.x) * wheelGainX : nil
            let vyLogical: Double? = willFling ? Double(velocityPtsPerSec.y) * wheelGainY : nil
            if !scrollSentBegan && (sendX != 0 || sendY != 0 || willFling) {
                ctrl.sendTrackpadScroll(
                    deltaX: Double(sendX),
                    deltaY: Double(sendY),
                    scrollPhase: .began,
                    normX: scrollAnchorNormX,
                    normY: scrollAnchorNormY
                )
                ctrl.sendTrackpadScroll(
                    deltaX: 0,
                    deltaY: 0,
                    scrollPhase: .ended,
                    normX: scrollAnchorNormX,
                    normY: scrollAnchorNormY,
                    velocityX: vxLogical,
                    velocityY: vyLogical
                )
            } else if scrollSentBegan {
                ctrl.sendTrackpadScroll(
                    deltaX: Double(sendX),
                    deltaY: Double(sendY),
                    scrollPhase: .ended,
                    normX: scrollAnchorNormX,
                    normY: scrollAnchorNormY,
                    velocityX: vxLogical,
                    velocityY: vyLogical
                )
            }
            scrollSentBegan = false
            if willFling {
                hostMomentumActiveUntilUptime = ProcessInfo.processInfo.systemUptime + 2.4
            }
            return
        }
        emitAccumulatedScroll(dxPts: 0, dyPts: 0, phase: .ended, flushRemainder: true)
        scrollSentBegan = false
        startScrollInertia(velocityPtsPerSec: velocityPtsPerSec)
    }

    private func startScrollInertia(velocityPtsPerSec: CGPoint) {
        cancelActiveScrollInertia(sendEndedIfOpen: true)
        let speed = hypot(velocityPtsPerSec.x, velocityPtsPerSec.y)
        guard controlEnabled, speed >= 240 else { return }
        let gainX = wheelGainX
        let gainY = wheelGainY
        let anchorX = scrollAnchorNormX
        let anchorY = scrollAnchorNormY
        scrollFlingTask = Task { @MainActor [weak self] in
            var vx = Double(velocityPtsPerSec.x) * 0.016
            var vy = Double(velocityPtsPerSec.y) * 0.016
            var remX = 0.0
            var remY = 0.0
            var sentMomentum = false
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
                    sentMomentum = true
                    self.scrollMomentumOpen = true
                    self.controller?.sendTrackpadScroll(
                        deltaX: Double(sx),
                        deltaY: Double(sy),
                        scrollPhase: .momentum,
                        normX: anchorX,
                        normY: anchorY
                    )
                }
                vx *= 0.88
                vy *= 0.88
            }
            if !Task.isCancelled, sentMomentum, let self {
                self.scrollMomentumOpen = false
                if self.controlEnabled {
                    self.controller?.sendTrackpadScroll(
                        deltaX: 0,
                        deltaY: 0,
                        scrollPhase: .ended,
                        normX: anchorX,
                        normY: anchorY
                    )
                }
            }
            self?.scrollFlingTask = nil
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
        let fitted = fittedRect
        let minScale = RemoteDesktopInputGeometry.minViewportScale(containerSize: bounds.size, videoRect: fitted)
        switch recognizer.state {
        case .began:
            isPinching = true
            let centroid = recognizer.location(in: self)
            pinchAnchorInContent = viewPointToContentPoint(centroid)
        case .changed:
            let recScale = (recognizer.scale.isFinite && recognizer.scale > 0) ? recognizer.scale : 1.0
            let baseScale = scale.isFinite ? scale : 1.0
            let nextScale = RemoteDesktopInputGeometry.clampViewportScale(baseScale * recScale, minScale: minScale)
            recognizer.scale = 1.0
            let centroid = recognizer.location(in: self)
            let center = CGPoint(x: bounds.midX, y: bounds.midY)
            scale = nextScale
            if centroid.x.isFinite && centroid.y.isFinite && pinchAnchorInContent.x.isFinite && pinchAnchorInContent.y.isFinite {
                translation = CGPoint(
                    x: centroid.x - center.x - (pinchAnchorInContent.x - center.x) * scale,
                    y: centroid.y - center.y - (pinchAnchorInContent.y - center.y) * scale
                )
            }
            clampTranslation()
            applyViewportTransform()
            updateCursorOverlayPosition()
            onZoomChanged?(scale)
        case .ended, .cancelled, .failed:
            isPinching = false
            defer { syncCanvasTouchActivity() }
            if !scale.isFinite {
                resetZoom(animated: true)
            } else {
                let snapped = RemoteDesktopInputGeometry.snapViewportScaleAfterPinch(scale, minScale: minScale)
                if abs(snapped - scale) > 0.001 {
                    scale = snapped
                    clampTranslation()
                    UIView.animate(withDuration: 0.18, delay: 0, options: [.curveEaseOut, .beginFromCurrentState]) {
                        self.applyViewportTransform()
                        self.updateCursorOverlayPosition()
                    }
                    onZoomChanged?(scale)
                }
            }
        default:
            break
        }
    }

    @objc private func handleOneFingerPan(_ recognizer: UIPanGestureRecognizer) {
        defer {
            if recognizer.state != .changed {
                syncCanvasTouchActivity()
            }
        }
        let loc = recognizer.location(in: self)
        if recognizer.state == .began {
            panUsesWheelMode = wheelModeLocked && controlEnabled
        }
        if panUsesWheelMode {
            switch recognizer.state {
            case .began:
                cancelActiveScrollInertia(sendEndedIfOpen: true)
                cameraFlingTask?.cancel()
                cameraFlingTask = nil
                scrollCoalesceTask?.cancel()
                scrollCoalesceTask = nil
                lastScrollEmitUptime = 0
                scrollSentBegan = false
                pendingScrollX = 0
                pendingScrollY = 0
                oneFingerAxis = .undecided
                panStartPoint = loc
                let anyHeldAtStart = !(controller?.mouseSwitchState ?? mouseSwitchState).heldButtons.isEmpty
                if pointerMode == .direct,
                   !anyHeldAtStart,
                   let norm = RemoteDesktopInputGeometry.normalizePoint(viewPointToContentPoint(loc), in: fittedRect) {
                    scrollAnchorNormX = norm.normX
                    scrollAnchorNormY = norm.normY
                } else {
                    scrollAnchorNormX = nil
                    scrollAnchorNormY = nil
                }
                lastPanPoint = loc
            case .changed:
                guard controlEnabled else { return }
                let dx = loc.x - lastPanPoint.x
                let dy = loc.y - lastPanPoint.y
                lastPanPoint = loc
                oneFingerAxis = RemoteDesktopInputGeometry.resolveStageSingleFingerAxis(
                    current: oneFingerAxis,
                    totalDx: loc.x - panStartPoint.x,
                    totalDy: loc.y - panStartPoint.y
                )
                let lockedDx: CGFloat = oneFingerAxis == .vertical ? 0 : dx
                let lockedDy: CGFloat = oneFingerAxis == .horizontal ? 0 : dy
                emitAccumulatedScroll(dxPts: lockedDx, dyPts: lockedDy)
            case .ended:
                panUsesWheelMode = false
                let rawVel = recognizer.velocity(in: self)
                let lockedVel = CGPoint(
                    x: oneFingerAxis == .vertical ? 0 : rawVel.x,
                    y: oneFingerAxis == .horizontal ? 0 : rawVel.y
                )
                oneFingerAxis = .undecided
                finishScrollGestureWithMomentum(velocityPtsPerSec: lockedVel)
            case .cancelled, .failed:
                panUsesWheelMode = false
                emitAccumulatedScroll(dxPts: 0, dyPts: 0, phase: .cancelled, flushRemainder: true)
                scrollSentBegan = false
                oneFingerAxis = .undecided
                pendingScrollX = 0
                pendingScrollY = 0
            default:
                break
            }
            return
        }

        switch recognizer.state {
        case .began:
            cameraFlingTask?.cancel()
            cameraFlingTask = nil
            panStartPoint = loc
            lastPanPoint = loc
            oneFingerAxis = .undecided
            cameraPanMovedInStroke = false
            isOneFingerStageScrolling = false
            panOwnsCanvasLeft = false
            let activeSwitchState = controller?.mouseSwitchState ?? mouseSwitchState
            let switchHeldLeft = dragLocked || activeSwitchState.hasBackgroundHeldLeftButton
            if controlEnabled && !switchHeldLeft {
                let chordHeld = activeSwitchState.hasHeldNonLeftButton
                switch pointerMode {
                case .trackpad:
                    let now = ProcessInfo.processInfo.systemUptime
                    let dist = hypot(loc.x - lastSingleTapLocation.x, loc.y - lastSingleTapLocation.y)
                    if (now - lastSingleTapTime) <= 0.38 && dist <= 36 {
                        isDragging = true
                        panOwnsCanvasLeft = true
                        dragMode = .trackpad
                        lastSingleTapTime = 0
                        controller?.setCanvasHeldButton(.left, pressed: true)
                        syncCursorOverlayVisuals()
                    }
                case .direct:
                    if chordHeld {
                        // Non-left button (Middle/Right) is already held: relative Left-Button chord drag without teleporting cursor.
                        lastSingleTapTime = 0
                        isDragging = true
                        panOwnsCanvasLeft = true
                        dragMode = .trackpad
                        onStageDirectTapNormY?(cursorNormY)
                        controller?.setCanvasHeldButton(.left, pressed: true)
                        syncCursorOverlayVisuals()
                        updateCursorOverlayPosition()
                    } else if scale <= 1.02 {
                        let now = ProcessInfo.processInfo.systemUptime
                        let dist = hypot(loc.x - lastSingleTapLocation.x, loc.y - lastSingleTapLocation.y)
                        let isDoubleTapDrag = (now - lastSingleTapTime) <= 0.38 && dist <= 36
                        let contentPoint = viewPointToContentPoint(loc)
                        if isStageMode && activeNativeTouchSlots.isEmpty && !isDoubleTapDrag {
                            // In Stage 1:1 Direct Touch mode, 1-finger swipe locks cleanly to cross axes:
                            // vertical swipe scrolls lists vertically; horizontal swipe pans wide Fit-Height windows
                            // (or scrolls horizontal tables once at the window edge).
                            scrollFlingTask?.cancel()
                            scrollFlingTask = nil
                            scrollCoalesceTask?.cancel()
                            scrollCoalesceTask = nil
                            lastScrollEmitUptime = 0
                            scrollSentBegan = false
                            pendingScrollX = 0
                            pendingScrollY = 0
                            if let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) {
                                scrollAnchorNormX = norm.normX
                                scrollAnchorNormY = norm.normY
                            } else {
                                scrollAnchorNormX = nil
                                scrollAnchorNormY = nil
                            }
                            isOneFingerStageScrolling = true
                        } else if let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) {
                            lastSingleTapTime = 0
                            isDragging = true
                            panOwnsCanvasLeft = true
                            dragMode = .direct
                            cursorNormX = norm.normX
                            cursorNormY = norm.normY
                            controller?.setCanvasHeldButton(.left, pressed: true, normX: norm.normX, normY: norm.normY)
                            syncCursorOverlayVisuals()
                        }
                    }
                }
            }
        case .changed:
            let dx = loc.x - lastPanPoint.x
            let dy = loc.y - lastPanPoint.y
            lastPanPoint = loc

            if isOneFingerStageScrolling && controlEnabled {
                oneFingerAxis = RemoteDesktopInputGeometry.resolveStageSingleFingerAxis(
                    current: oneFingerAxis,
                    totalDx: loc.x - panStartPoint.x,
                    totalDy: loc.y - panStartPoint.y
                )
                switch oneFingerAxis {
                case .vertical:
                    emitAccumulatedScroll(dxPts: 0, dyPts: dy)
                case .horizontal:
                    let step = RemoteDesktopInputGeometry.stepStageHorizontalPanAndScroll(
                        deltaX: dx,
                        translation: translation,
                        containerSize: bounds.size,
                        videoRect: fittedRect,
                        scale: scale
                    )
                    if abs(step.cameraConsumedDx) > 0.05 {
                        cameraPanMovedInStroke = true
                        translation = step.nextTranslation
                        applyViewportTransform()
                        updateCursorOverlayPosition()
                    }
                    if !cameraPanMovedInStroke && abs(step.innerScrollDx) > 0.05 {
                        emitAccumulatedScroll(dxPts: step.innerScrollDx, dyPts: 0)
                    }
                case .undecided:
                    if abs(dx) >= abs(dy) {
                        let step = RemoteDesktopInputGeometry.stepStageHorizontalPanAndScroll(
                            deltaX: dx,
                            translation: translation,
                            containerSize: bounds.size,
                            videoRect: fittedRect,
                            scale: scale
                        )
                        if abs(step.cameraConsumedDx) > 0.05 {
                            cameraPanMovedInStroke = true
                            translation = step.nextTranslation
                            applyViewportTransform()
                            updateCursorOverlayPosition()
                        } else if abs(step.innerScrollDx) > 0.05 {
                            emitAccumulatedScroll(dxPts: step.innerScrollDx, dyPts: 0)
                        }
                    } else {
                        emitAccumulatedScroll(dxPts: 0, dyPts: dy)
                    }
                }
            } else if controlEnabled && isDragging && dragMode == .trackpad {
                let adjustedDelta = CGSize(width: dx / max(0.25, scale), height: dy / max(0.25, scale))
                controller?.sendTrackpadMove(viewDelta: adjustedDelta, videoRectSize: fittedRect.size)
                if let ctrl = controller {
                    cursorNormX = ctrl.localCursorNormX
                    cursorNormY = ctrl.localCursorNormY
                    followCursorIfZoomed()
                    updateCursorOverlayPosition()
                }
            } else if controlEnabled
                && (pointerMode == .trackpad || (controller?.mouseSwitchState ?? mouseSwitchState).hasHeldNonLeftButton)
                && (pointerMode == .trackpad || dragLocked || (controller?.mouseSwitchState ?? mouseSwitchState).hasBackgroundHeldLeftButton) {
                let adjustedDelta = CGSize(width: dx / max(0.25, scale), height: dy / max(0.25, scale))
                controller?.sendTrackpadMove(viewDelta: adjustedDelta, videoRectSize: fittedRect.size)
                if let ctrl = controller {
                    cursorNormX = ctrl.localCursorNormX
                    cursorNormY = ctrl.localCursorNormY
                    followCursorIfZoomed()
                    updateCursorOverlayPosition()
                }
            } else if controlEnabled && pointerMode == .direct && (isDragging || dragLocked || (controller?.mouseSwitchState ?? mouseSwitchState).hasBackgroundHeldLeftButton) {
                updateDirectEdgeAutoPan(touchPoint: loc, button: .left)
                let contentPoint = viewPointToContentPoint(loc)
                if let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) {
                    cursorNormX = norm.normX
                    cursorNormY = norm.normY
                    controller?.sendMouseDragMove(button: "left", normX: norm.normX, normY: norm.normY)
                    updateCursorOverlayPosition()
                }
            } else if scale > 1.01 || fittedRect.width * scale > bounds.width + 1.0 {
                translation.x += dx
                translation.y += dy
                clampTranslation()
                applyViewportTransform()
            }
        case .ended, .cancelled, .failed:
            stopDirectEdgeAutoPan()
            if isOneFingerStageScrolling {
                isOneFingerStageScrolling = false
                let finalAxis = oneFingerAxis
                let didMoveCamera = cameraPanMovedInStroke
                oneFingerAxis = .undecided
                cameraPanMovedInStroke = false
                if recognizer.state == .ended && controlEnabled {
                    let rawVel = recognizer.velocity(in: self)
                    if finalAxis == .horizontal && didMoveCamera {
                        emitAccumulatedScroll(dxPts: 0, dyPts: 0, phase: .ended, flushRemainder: true)
                        scrollSentBegan = false
                        startCameraHorizontalInertia(velocityX: rawVel.x)
                    } else {
                        let lockedVel = CGPoint(
                            x: finalAxis == .vertical ? 0 : rawVel.x,
                            y: finalAxis == .horizontal ? 0 : rawVel.y
                        )
                        finishScrollGestureWithMomentum(velocityPtsPerSec: lockedVel)
                    }
                } else {
                    emitAccumulatedScroll(dxPts: 0, dyPts: 0, phase: .cancelled, flushRemainder: true)
                    scrollSentBegan = false
                    pendingScrollX = 0
                    pendingScrollY = 0
                }
            } else if isDragging || panOwnsCanvasLeft {
                let mode = dragMode
                let releaseCanvasLeft = panOwnsCanvasLeft
                isDragging = false
                panOwnsCanvasLeft = false
                dragMode = nil
                if releaseCanvasLeft {
                    if mode == .direct,
                       let norm = RemoteDesktopInputGeometry.normalizePoint(viewPointToContentPoint(loc), in: fittedRect) {
                        cursorNormX = norm.normX
                        cursorNormY = norm.normY
                        controller?.setCanvasHeldButton(.left, pressed: false, normX: norm.normX, normY: norm.normY)
                    } else {
                        controller?.setCanvasHeldButton(.left, pressed: false)
                    }
                }
                syncCursorOverlayVisuals()
                updateCursorOverlayPosition()
            }
        default:
            break
        }
    }

    @objc private func handleTwoFingerPan(_ recognizer: UIPanGestureRecognizer) {
        defer {
            if recognizer.state != .changed {
                syncCanvasTouchActivity()
            }
        }
        let loc = recognizer.location(in: self)
        switch recognizer.state {
        case .began:
            cancelActiveScrollInertia(sendEndedIfOpen: true)
            scrollCoalesceTask?.cancel()
            scrollCoalesceTask = nil
            lastScrollEmitUptime = 0
            scrollSentBegan = false
            pendingScrollX = 0
            pendingScrollY = 0
            let anyHeldAtStart = !(controller?.mouseSwitchState ?? mouseSwitchState).heldButtons.isEmpty
            if pointerMode == .direct,
               !anyHeldAtStart,
               let norm = RemoteDesktopInputGeometry.normalizePoint(viewPointToContentPoint(loc), in: fittedRect) {
                scrollAnchorNormX = norm.normX
                scrollAnchorNormY = norm.normY
            } else {
                scrollAnchorNormX = nil
                scrollAnchorNormY = nil
            }
            lastTwoFingerPoint = loc
        case .changed:
            let dx = loc.x - lastTwoFingerPoint.x
            let dy = loc.y - lastTwoFingerPoint.y
            lastTwoFingerPoint = loc
            guard !isPinching else { return }
            let anyHeldNow = !(controller?.mouseSwitchState ?? mouseSwitchState).heldButtons.isEmpty
            if pointerMode == .direct,
               !anyHeldNow,
               let norm = RemoteDesktopInputGeometry.normalizePoint(viewPointToContentPoint(loc), in: fittedRect) {
                scrollAnchorNormX = norm.normX
                scrollAnchorNormY = norm.normY
            } else if anyHeldNow {
                scrollAnchorNormX = nil
                scrollAnchorNormY = nil
            }
            if controlEnabled {
                emitAccumulatedScroll(dxPts: dx, dyPts: dy)
            } else if scale > 1.01 {
                translation.x += dx
                translation.y += dy
                clampTranslation()
                applyViewportTransform()
            }
        case .ended:
            guard !isPinching, controlEnabled else {
                scrollCoalesceTask?.cancel()
                scrollCoalesceTask = nil
                lastScrollEmitUptime = 0
                scrollSentBegan = false
                return
            }
            finishScrollGestureWithMomentum(velocityPtsPerSec: recognizer.velocity(in: self))
        case .cancelled, .failed:
            emitAccumulatedScroll(dxPts: 0, dyPts: 0, phase: .cancelled, flushRemainder: true)
            scrollSentBegan = false
            pendingScrollX = 0
            pendingScrollY = 0
        default:
            break
        }
    }

    @objc private func handleSingleTap(_ recognizer: UITapGestureRecognizer) {
        guard recognizer.state == .ended, controlEnabled else { return }
        if wheelModeLocked {
            cancelActiveScrollInertia(sendEndedIfOpen: true)
            lastSingleTapTime = 0
            return
        }
        if dragLocked {
            OrbisHaptics.selectionChanged()
            lastSingleTapTime = 0
            controller?.setDragLocked(false)
            return
        }
        let loc = recognizer.location(in: self)
        let activeState = controller?.mouseSwitchState ?? mouseSwitchState
        if let armed = activeState.armedOneShot, activeState.backgroundHeldButtons.isEmpty {
            _ = controller?.consumeArmedOneShotButton()
            lastSingleTapTime = 0
            OrbisHaptics.selectionChanged()
            switch pointerMode {
            case .trackpad:
                onStageDirectTapNormY?(cursorNormY)
                controller?.sendTrackpadClick(button: armed.wireName)
            case .direct:
                let contentPoint = viewPointToContentPoint(loc)
                guard let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) else { return }
                onStageDirectTapNormY?(norm.normY)
                controller?.sendDirectTap(normX: norm.normX, normY: norm.normY, button: armed.wireName)
            }
            controller?.completeOneShotMouseGestureIfIdle()
            return
        }
        let now = ProcessInfo.processInfo.systemUptime
        let dist = hypot(loc.x - lastSingleTapLocation.x, loc.y - lastSingleTapLocation.y)
        let isDouble = (now - lastSingleTapTime) <= 0.34 && dist <= 32
        lastSingleTapTime = isDouble ? 0 : now
        lastSingleTapLocation = loc

        if activeState.hasHeldNonLeftButton || pointerMode == .trackpad {
            onStageDirectTapNormY?(cursorNormY)
            controller?.sendTrackpadClick(button: "left", doubleClick: isDouble)
            return
        }

        let contentPoint = viewPointToContentPoint(loc)
        guard let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) else { return }
        cursorNormX = norm.normX
        cursorNormY = norm.normY
        onStageDirectTapNormY?(norm.normY)
        controller?.sendDirectTap(normX: norm.normX, normY: norm.normY, button: "left", doubleClick: isDouble)
        updateCursorOverlayPosition()
    }

    @objc private func handleTwoFingerTap(_ recognizer: UITapGestureRecognizer) {
        guard recognizer.state == .ended, controlEnabled else { return }
        OrbisHaptics.selectionChanged()
        let chordHeld = (controller?.mouseSwitchState ?? mouseSwitchState).hasHeldNonLeftButton
        if pointerMode == .trackpad || chordHeld {
            controller?.sendTrackpadClick(button: "right")
        } else {
            let contentPoint = viewPointToContentPoint(recognizer.location(in: self))
            guard let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) else { return }
            controller?.sendDirectTap(normX: norm.normX, normY: norm.normY, button: "right")
        }
    }

    @objc private func handleThreeFingerTap(_ recognizer: UITapGestureRecognizer) {
        guard recognizer.state == .ended, controlEnabled else { return }
        OrbisHaptics.selectionChanged()
        let chordHeld = (controller?.mouseSwitchState ?? mouseSwitchState).hasHeldNonLeftButton
        if pointerMode == .trackpad || chordHeld {
            controller?.sendTrackpadClick(button: "middle")
        } else {
            let contentPoint = viewPointToContentPoint(recognizer.location(in: self))
            guard let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) else { return }
            controller?.sendDirectTap(normX: norm.normX, normY: norm.normY, button: "middle")
        }
    }

    @objc private func handleMultiFingerHold(_ recognizer: StageMultiFingerHoldGestureRecognizer) {
        defer {
            if recognizer.state != .changed {
                syncCanvasTouchActivity()
            }
        }
        let btn: RemoteDesktopMouseButton = recognizer.requiredTouches >= 3 ? .middle : .right
        if recognizer.state == .began {
            guard controlEnabled, !wheelModeLocked else { return }
        } else if multiHoldButton != btn {
            return
        }
        switch recognizer.state {
        case .began:
            let anyHeld = !(controller?.mouseSwitchState ?? mouseSwitchState).heldButtons.isEmpty
            let useRelative = (pointerMode == .trackpad) || anyHeld
            multiHoldButton = btn
            multiHoldDragBrokenOut = false
            multiHoldUsesRelative = useRelative
            var downNormX: Double? = nil
            var downNormY: Double? = nil
            if !useRelative,
               let norm = RemoteDesktopInputGeometry.normalizePoint(viewPointToContentPoint(recognizer.virtualLocation), in: fittedRect) {
                downNormX = norm.normX
                downNormY = norm.normY
                cursorNormX = norm.normX
                cursorNormY = norm.normY
            } else if let ctrl = controller {
                cursorNormX = ctrl.localCursorNormX
                cursorNormY = ctrl.localCursorNormY
            }
            lastSingleTapTime = 0
            OrbisHaptics.commit()
            onStageDirectTapNormY?(cursorNormY)
            controller?.setCanvasHeldButton(btn, pressed: true, normX: downNormX, normY: downNormY)
            syncCursorOverlayVisuals()
            updateCursorOverlayPosition()
        case .changed:
            guard multiHoldButton == btn else { return }
            let delta = recognizer.latestFrameDelta
            guard delta != .zero else { return }
            if !multiHoldDragBrokenOut
                && hypot(recognizer.accumulatedMovement.x, recognizer.accumulatedMovement.y) >= Self.stationaryHoldMoveSlopPt {
                multiHoldDragBrokenOut = true
                OrbisHaptics.selectionChanged()
            }
            if multiHoldDragBrokenOut {
                if multiHoldUsesRelative {
                    let adjustedDelta = CGSize(width: delta.x / max(0.25, scale), height: delta.y / max(0.25, scale))
                    controller?.sendTrackpadMove(viewDelta: adjustedDelta, videoRectSize: fittedRect.size)
                    if let ctrl = controller {
                        cursorNormX = ctrl.localCursorNormX
                        cursorNormY = ctrl.localCursorNormY
                        followCursorIfZoomed()
                        updateCursorOverlayPosition()
                    }
                } else {
                    let vLoc = recognizer.virtualLocation
                    updateDirectEdgeAutoPan(touchPoint: vLoc, button: btn)
                    let cp = viewPointToContentPoint(vLoc)
                    if let norm = RemoteDesktopInputGeometry.normalizePoint(cp, in: fittedRect) {
                        cursorNormX = norm.normX
                        cursorNormY = norm.normY
                        controller?.sendMouseDragMove(
                            button: btn.wireName,
                            normX: norm.normX,
                            normY: norm.normY
                        )
                        updateCursorOverlayPosition()
                    }
                }
            }
        case .ended, .cancelled, .failed:
            stopDirectEdgeAutoPan()
            guard multiHoldButton == btn else { return }
            multiHoldButton = nil
            multiHoldDragBrokenOut = false
            controller?.setCanvasHeldButton(btn, pressed: false)
            if let ctrl = controller {
                cursorNormX = ctrl.localCursorNormX
                cursorNormY = ctrl.localCursorNormY
            }
            syncCursorOverlayVisuals()
            updateCursorOverlayPosition()
        default:
            break
        }
    }

    @objc private func handleLongPress(_ recognizer: UILongPressGestureRecognizer) {
        defer {
            if recognizer.state != .changed {
                syncCanvasTouchActivity()
            }
        }
        let ownsActiveLongPress = longPressDragging || longPressOwnsCanvasLeft
        if recognizer.state == .began {
            guard controlEnabled, !wheelModeLocked else { return }
        } else if !ownsActiveLongPress {
            guard controlEnabled, !wheelModeLocked else { return }
        }
        let loc = recognizer.location(in: self)
        switch recognizer.state {
        case .began:
            longPressStartPoint = loc
            longPressLastPoint = loc
            longPressDragging = false
            longPressOwnsCanvasLeft = false
            longPressDragUsesRelativeChord = (controller?.mouseSwitchState ?? mouseSwitchState).hasHeldNonLeftButton
            OrbisHaptics.commit()
        case .changed:
            let liveHasHeldNonLeft = (controller?.mouseSwitchState ?? mouseSwitchState).hasHeldNonLeftButton
            let totalMove = hypot(loc.x - longPressStartPoint.x, loc.y - longPressStartPoint.y)
            if !longPressDragging && totalMove >= 12.0 {
                longPressDragging = true
                longPressDragUsesRelativeChord = longPressDragUsesRelativeChord || liveHasHeldNonLeft
                OrbisHaptics.selectionChanged()
                let switchHeldLeft = dragLocked || (controller?.mouseSwitchState ?? mouseSwitchState).hasBackgroundHeldLeftButton
                if !switchHeldLeft {
                    if pointerMode == .trackpad || longPressDragUsesRelativeChord {
                        longPressOwnsCanvasLeft = true
                        onStageDirectTapNormY?(cursorNormY)
                        controller?.setCanvasHeldButton(.left, pressed: true)
                    } else {
                        let contentPoint = viewPointToContentPoint(longPressStartPoint)
                        if let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) {
                            longPressOwnsCanvasLeft = true
                            cursorNormX = norm.normX
                            cursorNormY = norm.normY
                            onStageDirectTapNormY?(norm.normY)
                            controller?.setCanvasHeldButton(.left, pressed: true, normX: norm.normX, normY: norm.normY)
                        }
                    }
                }
                syncCursorOverlayVisuals()
                updateCursorOverlayPosition()
            }
            if longPressDragging {
                if liveHasHeldNonLeft {
                    longPressDragUsesRelativeChord = true
                }
                let dx = loc.x - longPressLastPoint.x
                let dy = loc.y - longPressLastPoint.y
                longPressLastPoint = loc
                if pointerMode == .trackpad || longPressDragUsesRelativeChord {
                    let adjustedDelta = CGSize(width: dx / max(1.0, scale), height: dy / max(1.0, scale))
                    controller?.sendTrackpadMove(viewDelta: adjustedDelta, videoRectSize: fittedRect.size)
                    if let ctrl = controller {
                        cursorNormX = ctrl.localCursorNormX
                        cursorNormY = ctrl.localCursorNormY
                        followCursorIfZoomed()
                        updateCursorOverlayPosition()
                    }
                } else {
                    updateDirectEdgeAutoPan(touchPoint: loc, button: .left)
                    let contentPoint = viewPointToContentPoint(loc)
                    if let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) {
                        cursorNormX = norm.normX
                        cursorNormY = norm.normY
                        controller?.sendMouseDragMove(button: "left", normX: norm.normX, normY: norm.normY)
                        updateCursorOverlayPosition()
                    }
                }
            }
        case .ended, .cancelled, .failed:
            stopDirectEdgeAutoPan()
            if longPressDragging || longPressOwnsCanvasLeft {
                let wasRelative = pointerMode == .trackpad || longPressDragUsesRelativeChord
                let releaseCanvasLeft = longPressOwnsCanvasLeft
                longPressDragging = false
                longPressOwnsCanvasLeft = false
                longPressDragUsesRelativeChord = false
                if releaseCanvasLeft {
                    if !wasRelative,
                       let norm = RemoteDesktopInputGeometry.normalizePoint(viewPointToContentPoint(loc), in: fittedRect) {
                        cursorNormX = norm.normX
                        cursorNormY = norm.normY
                        controller?.setCanvasHeldButton(.left, pressed: false, normX: norm.normX, normY: norm.normY)
                    } else {
                        controller?.setCanvasHeldButton(.left, pressed: false)
                    }
                }
                syncCursorOverlayVisuals()
                updateCursorOverlayPosition()
            } else if recognizer.state == .ended {
                if dragLocked {
                    OrbisHaptics.selectionChanged()
                    lastSingleTapTime = 0
                    controller?.setDragLocked(false)
                    return
                }
                lastSingleTapTime = 0
                if pointerMode == .trackpad || longPressDragUsesRelativeChord {
                    onStageDirectTapNormY?(cursorNormY)
                    controller?.sendTrackpadClick(button: "right")
                } else {
                    let contentPoint = viewPointToContentPoint(longPressStartPoint)
                    guard let norm = RemoteDesktopInputGeometry.normalizePoint(contentPoint, in: fittedRect) else { return }
                    onStageDirectTapNormY?(norm.normY)
                    controller?.sendDirectTap(normX: norm.normX, normY: norm.normY, button: "right")
                }
                longPressDragUsesRelativeChord = false
            }
        default:
            break
        }
    }
}

/// Multi-finger stationary hold recognizer (2-finger Right, 3-finger Middle) whose physical button ownership
/// survives staggered finger lifts until the LAST finger leaves, integrating motion solely across continuing touches.
private final class StageMultiFingerHoldGestureRecognizer: UIGestureRecognizer {
    let requiredTouches: Int
    var holdDuration: TimeInterval = 0.26
    var allowableMovement: CGFloat = 12.0

    private(set) var virtualLocation: CGPoint = .zero
    private(set) var accumulatedMovement: CGPoint = .zero
    private(set) var latestFrameDelta: CGPoint = .zero

    private var activeTouchesRef = NSHashTable<UITouch>.weakObjects()
    private var activePoints: [ObjectIdentifier: CGPoint] = [:]
    private var initialPoints: [ObjectIdentifier: CGPoint] = [:]
    private var holdWorkItem: DispatchWorkItem?

    init(target: Any?, action: Selector?, requiredTouches: Int) {
        self.requiredTouches = max(2, requiredTouches)
        super.init(target: target, action: action)
        cancelsTouchesInView = false
    }

    override func reset() {
        super.reset()
        holdWorkItem?.cancel()
        holdWorkItem = nil
        activeTouchesRef.removeAllObjects()
        activePoints.removeAll()
        initialPoints.removeAll()
        virtualLocation = .zero
        accumulatedMovement = .zero
        latestFrameDelta = .zero
    }

    private func scheduleHoldTimer() {
        holdWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self,
                  self.state == .possible,
                  self.activePoints.count == self.requiredTouches else {
                return
            }
            var sx: CGFloat = 0
            var sy: CGFloat = 0
            for pt in self.activePoints.values {
                sx += pt.x
                sy += pt.y
            }
            let count = CGFloat(self.activePoints.count)
            let centroid = CGPoint(x: sx / count, y: sy / count)
            self.virtualLocation = centroid
            self.accumulatedMovement = .zero
            self.latestFrameDelta = .zero
            self.state = .began
        }
        holdWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + holdDuration, execute: work)
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        guard let hostView = view else { return }
        for t in touches {
            let key = ObjectIdentifier(t)
            let pt = t.location(in: hostView)
            activeTouchesRef.add(t)
            activePoints[key] = pt
            if state == .possible {
                initialPoints[key] = pt
            }
        }
        if state == .possible {
            if activePoints.count == requiredTouches {
                initialPoints = activePoints
                scheduleHoldTimer()
            } else if activePoints.count > requiredTouches {
                holdWorkItem?.cancel()
                holdWorkItem = nil
                state = .failed
            }
        } else if state == .began || state == .changed {
            latestFrameDelta = .zero
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesMoved(touches, with: event)
        guard let hostView = view else { return }
        if state == .possible {
            for t in touches {
                let key = ObjectIdentifier(t)
                guard activePoints[key] != nil else { continue }
                let pt = t.location(in: hostView)
                activePoints[key] = pt
                if let p0 = initialPoints[key],
                   hypot(pt.x - p0.x, pt.y - p0.y) > allowableMovement {
                    holdWorkItem?.cancel()
                    holdWorkItem = nil
                    state = .failed
                    return
                }
            }
        } else if state == .began || state == .changed {
            var sumDx: CGFloat = 0
            var sumDy: CGFloat = 0
            var continuingCount: Int = 0
            let liveTouches = activeTouchesRef.allObjects.filter {
                $0.phase != .ended && $0.phase != .cancelled
            }
            for t in liveTouches {
                let key = ObjectIdentifier(t)
                let cur = t.location(in: hostView)
                if let prev = activePoints[key] {
                    sumDx += (cur.x - prev.x)
                    sumDy += (cur.y - prev.y)
                    continuingCount += 1
                }
                activePoints[key] = cur
            }
            let delta = continuingCount > 0
                ? CGPoint(x: sumDx / CGFloat(continuingCount), y: sumDy / CGFloat(continuingCount))
                : .zero
            latestFrameDelta = delta
            if delta != .zero {
                virtualLocation.x += delta.x
                virtualLocation.y += delta.y
                accumulatedMovement.x += delta.x
                accumulatedMovement.y += delta.y
                state = .changed
            }
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesEnded(touches, with: event)
        for t in touches {
            let key = ObjectIdentifier(t)
            activeTouchesRef.remove(t)
            activePoints.removeValue(forKey: key)
            initialPoints.removeValue(forKey: key)
        }
        latestFrameDelta = .zero
        if state == .possible {
            holdWorkItem?.cancel()
            holdWorkItem = nil
            state = .failed
        } else if state == .began || state == .changed {
            if activePoints.isEmpty {
                state = .ended
            }
        }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesCancelled(touches, with: event)
        for t in touches {
            let key = ObjectIdentifier(t)
            activeTouchesRef.remove(t)
            activePoints.removeValue(forKey: key)
            initialPoints.removeValue(forKey: key)
        }
        latestFrameDelta = .zero
        holdWorkItem?.cancel()
        holdWorkItem = nil
        if state == .possible {
            state = .failed
        } else if (state == .began || state == .changed) && activePoints.isEmpty {
            state = .cancelled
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

    var nonLeftHeld: Bool = false {
        didSet {
            if oldValue != nonLeftHeld {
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
            if nonLeftHeld {
                UIColor(red: 0.96, green: 0.62, blue: 0.07, alpha: 0.36).setFill()
                dragRing.fill()
                UIColor(red: 0.98, green: 0.75, blue: 0.18, alpha: 0.92).setStroke()
            } else {
                UIColor(red: 0.23, green: 0.51, blue: 0.96, alpha: 0.34).setFill()
                dragRing.fill()
                UIColor(red: 0.38, green: 0.65, blue: 0.98, alpha: 0.85).setStroke()
            }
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

/// Bespoke, optically balanced 24pt vector glyphs matching Android's RemoteDesktopSymbols 1:1.
private struct RemoteDesktopGlyph: View {
    enum Kind {
        case trackpad
        case directTouch
        case rightClick
        case dragLock
        case scrollWheel
    }

    let kind: Kind
    var size: CGFloat = 16

    var body: some View {
        Canvas { ctx, canvasSize in
            let s = min(canvasSize.width, canvasSize.height) / 24.0
            let ox = (canvasSize.width - 24.0 * s) / 2.0
            let oy = (canvasSize.height - 24.0 * s) / 2.0
            func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: ox + x * s, y: oy + y * s) }
            let strokeStyle = StrokeStyle(lineWidth: 1.85 * s, lineCap: .round, lineJoin: .round)

            switch kind {
            case .trackpad:
                var rect = Path(roundedRect: CGRect(x: ox + 2.5 * s, y: oy + 4.5 * s, width: 19 * s, height: 15 * s), cornerRadius: 2.5 * s)
                rect.move(to: pt(2.8, 15.2))
                rect.addLine(to: pt(21.2, 15.2))
                rect.move(to: pt(12, 15.2))
                rect.addLine(to: pt(12, 19.3))
                ctx.stroke(rect, with: .foreground, style: strokeStyle)
                let dot = Path(ellipseIn: CGRect(x: ox + 10.25 * s, y: oy + 8.2 * s, width: 3.5 * s, height: 3.5 * s))
                ctx.fill(dot, with: .foreground)

            case .directTouch:
                var arc = Path()
                arc.addArc(center: pt(12, 8.6), radius: 4.8 * s, startAngle: .degrees(200), endAngle: .degrees(340), clockwise: false)
                ctx.stroke(arc, with: .foreground, style: strokeStyle)
                var finger = Path()
                finger.move(to: pt(10.6, 15.2))
                finger.addLine(to: pt(10.6, 8.2))
                finger.addQuadCurve(to: pt(13.4, 8.2), control: pt(12, 6.4))
                finger.addLine(to: pt(13.4, 11.4))
                finger.addLine(to: pt(17.4, 12.7))
                finger.addQuadCurve(to: pt(18.6, 15.1), control: pt(19.0, 13.3))
                finger.addLine(to: pt(17.8, 18.7))
                finger.addQuadCurve(to: pt(15.4, 20.5), control: pt(17.4, 20.5))
                finger.addLine(to: pt(10.8, 20.5))
                finger.addQuadCurve(to: pt(8.2, 19.1), control: pt(9.2, 20.5))
                finger.addLine(to: pt(5.9, 15.7))
                finger.addQuadCurve(to: pt(8.1, 14.1), control: pt(6.4, 13.4))
                finger.addLine(to: pt(10.6, 15.8))
                ctx.stroke(finger, with: .foreground, style: strokeStyle)

            case .rightClick:
                var fillQuad = Path()
                fillQuad.move(to: pt(12.5, 3.1))
                fillQuad.addLine(to: pt(13.2, 3.1))
                fillQuad.addQuadCurve(to: pt(18.1, 8.4), control: pt(17.9, 3.5))
                fillQuad.addLine(to: pt(18.1, 10.3))
                fillQuad.addLine(to: pt(12.5, 10.3))
                fillQuad.closeSubpath()
                ctx.fill(fillQuad, with: .foreground)

                var body = Path(roundedRect: CGRect(x: ox + 5.8 * s, y: oy + 3.0 * s, width: 12.4 * s, height: 18.0 * s), cornerRadius: 6.2 * s)
                body.move(to: pt(12, 3.2))
                body.addLine(to: pt(12, 10.5))
                body.move(to: pt(6.1, 10.5))
                body.addLine(to: pt(17.9, 10.5))
                ctx.stroke(body, with: .foreground, style: strokeStyle)

            case .dragLock:
                var frame = Path()
                frame.move(to: pt(3.5, 8.0))
                frame.addLine(to: pt(3.5, 5.2))
                frame.addQuadCurve(to: pt(5.2, 3.5), control: pt(3.5, 3.5))
                frame.addLine(to: pt(8.0, 3.5))
                frame.move(to: pt(12.5, 3.5))
                frame.addLine(to: pt(15.3, 3.5))
                frame.addQuadCurve(to: pt(17.0, 5.2), control: pt(17.0, 3.5))
                frame.addLine(to: pt(17.0, 8.0))
                frame.move(to: pt(3.5, 12.5))
                frame.addLine(to: pt(3.5, 15.3))
                frame.addQuadCurve(to: pt(5.2, 17.0), control: pt(3.5, 17.0))
                frame.addLine(to: pt(8.0, 17.0))
                ctx.stroke(frame, with: .foreground, style: strokeStyle)

                var arrow = Path()
                arrow.move(to: pt(11.8, 11.2))
                arrow.addLine(to: pt(12.4, 20.6))
                arrow.addLine(to: pt(15.1, 17.8))
                arrow.addLine(to: pt(17.6, 20.8))
                arrow.addLine(to: pt(19.3, 19.4))
                arrow.addLine(to: pt(16.8, 16.4))
                arrow.addLine(to: pt(20.6, 15.8))
                arrow.closeSubpath()
                ctx.fill(arrow, with: .foreground)

            case .scrollWheel:
                var p = Path()
                p.move(to: pt(9.5, 4.4))
                p.addLine(to: pt(12, 2.2))
                p.addLine(to: pt(14.5, 4.4))
                p.move(to: pt(9.5, 19.6))
                p.addLine(to: pt(12, 21.8))
                p.addLine(to: pt(14.5, 19.6))
                p.addRoundedRect(in: CGRect(x: ox + 7.8 * s, y: oy + 6.8 * s, width: 8.4 * s, height: 10.4 * s), cornerSize: CGSize(width: 4.2 * s, height: 4.2 * s))
                ctx.stroke(p, with: .foreground, style: strokeStyle)

                var wheel = Path()
                wheel.move(to: pt(12, 9.8))
                wheel.addLine(to: pt(12, 14.2))
                ctx.stroke(wheel, with: .foreground, style: StrokeStyle(lineWidth: 2.5 * s, lineCap: .round))
            }
        }
        .frame(width: size, height: size)
    }
}

// MARK: - RD-VOICE-01: Immediate Touch Surface & Floating Voice Capsule

struct OrbisLiveVoiceWaveView: View {
    @Environment(\.orbisReduceMotion) private var reduceMotion
    let level: Float
    let tint: Color
    var barCount: Int = 24
    var barWidth: CGFloat = 3.0
    var barSpacing: CGFloat = 2.6
    var height: CGFloat = 28
    @State private var history: [Double] = Array(repeating: 0, count: 16)
    @State private var lastShiftTime: TimeInterval = 0
    @State private var smoothedIn: Double = 0

    var body: some View {
        let safeCount = min(max(barCount, 6), 32)
        let halfSlots = (safeCount + 1) / 2
        let totalWidth = barWidth * CGFloat(safeCount) + barSpacing * CGFloat(safeCount - 1)
        let clampedLevel = Double(min(max(level, 0), 1))

        TimelineView(.animation(minimumInterval: 1.0 / 60.0, paused: reduceMotion)) { timeline in
            let nowSec = reduceMotion ? 0.0 : timeline.date.timeIntervalSinceReferenceDate
            Canvas { context, size in
                let maxH = size.height
                let minH = max(barWidth, maxH * 0.14)
                let center = Double(safeCount - 1) * 0.5
                let maxDist = max(1.0, center)

                // Pure Living Ink capsule bars ("彩色只上墨", ADR-0125 Hard Invariant #1)
                for i in 0..<safeCount {
                    let dist = abs(Double(i) - center)
                    let normDist = min(1.0, max(0.0, dist / maxDist))
                    let envelope = exp(-1.55 * normDist * normDist)
                    let slot = min(halfSlots - 1, max(0, Int(dist)))

                    let fraction: Double
                    if reduceMotion {
                        fraction = min(1.0, max(0.14, 0.16 + clampedLevel * envelope * 0.80))
                    } else {
                        let histVal = slot < history.count ? history[slot] : 0.0
                        let formantVariance = 0.82 + 0.18 * cos(nowSec * 14.0 + Double(i) * 1.37)
                        let idleBreath = 0.14 + 0.045 * envelope * (0.5 + 0.5 * sin(nowSec * 2.8 - normDist * 2.2))
                        let voiceRidge = histVal * envelope * formantVariance * 0.96
                        fraction = min(1.0, max(0.14, idleBreath + voiceRidge))
                    }

                    let barH = min(maxH, max(minH, minH + (maxH - minH) * CGFloat(fraction)))
                    let x = CGFloat(i) * (barWidth + barSpacing)
                    let y = (maxH - barH) * 0.5
                    let rect = CGRect(x: x, y: y, width: barWidth, height: barH)
                    let alpha = min(1.0, max(0.36, 0.38 + 0.62 * fraction))
                    context.fill(
                        Path(roundedRect: rect, cornerRadius: barWidth * 0.5),
                        with: .color(tint.opacity(alpha))
                    )
                }
            }
            .frame(width: totalWidth, height: height)
            .onChange(of: timeline.date) { _, nextDate in
                guard !reduceMotion else { return }
                let t = nextDate.timeIntervalSinceReferenceDate
                let attack = clampedLevel > smoothedIn ? 0.56 : 0.22
                smoothedIn += (clampedLevel - smoothedIn) * attack
                if lastShiftTime == 0 || t - lastShiftTime >= 0.036 {
                    if history.count < halfSlots {
                        history = Array(repeating: 0, count: halfSlots)
                    }
                    for s in stride(from: halfSlots - 1, through: 1, by: -1) {
                        history[s] = history[s - 1] * 0.94
                    }
                    let formant = smoothedIn > 0.06
                        ? min(1.0, max(0.0, smoothedIn * (0.76 + 0.24 * sin(t * 19.5) * cos(t * 11.3))))
                        : 0.0
                    history[0] = formant
                    lastShiftTime = t
                }
            }
        }
        .accessibilityHidden(true)
    }
}

struct OrbisVoiceWaveformBars: View {
    @Environment(\.orbisReduceMotion) private var reduceMotion
    let level: Float
    let tint: Color
    var isFinishing: Bool = false

    private static let weights: [CGFloat] = [0.52, 1.0, 0.76, 0.44]

    var body: some View {
        let clamped = CGFloat(min(max(level, 0), 1))
        HStack(alignment: .center, spacing: 2.5) {
            ForEach(0..<4, id: \.self) { idx in
                let activeFraction = reduceMotion
                    ? (isFinishing ? 0.35 : 0.6)
                    : (isFinishing ? 0.32 : max(0.22, min(1.0, 0.22 + clamped * Self.weights[idx] * 0.88)))
                RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                    .fill(tint)
                    .frame(width: 2.6, height: 4.5 + 10.5 * activeFraction)
            }
        }
        .frame(width: 18, height: 16)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.09), value: clamped)
        .accessibilityHidden(true)
    }
}

struct RemoteDesktopVoiceTouchOverlay: UIViewRepresentable {
    let accessibilityLabel: String
    let accessibilityIdentifier: String
    let isSelected: Bool
    let onPressStart: () -> Void
    let onPressDrag: (CGFloat, CGFloat) -> Void
    let onPressRelease: (Int, CGFloat, CGFloat, CGFloat) -> Void
    let onPressCancel: () -> Void
    let onAccessibilityActivate: () -> Void

    final class TouchControlView: UIView {
        var onActivateHandler: (() -> Void)?

        override func accessibilityActivate() -> Bool {
            onActivateHandler?()
            return true
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var parent: RemoteDesktopVoiceTouchOverlay
        private var startPoint: CGPoint = .zero
        private var startTime: CFTimeInterval = 0
        private var maxDistance: CGFloat = 0

        init(parent: RemoteDesktopVoiceTouchOverlay) {
            self.parent = parent
        }

        @objc func handleGesture(_ gesture: UILongPressGestureRecognizer) {
            let refView = gesture.view?.window ?? gesture.view
            let loc = gesture.location(in: refView)
            switch gesture.state {
            case .began:
                startPoint = loc
                startTime = CACurrentMediaTime()
                maxDistance = 0
                parent.onPressStart()
            case .changed:
                let dx = loc.x - startPoint.x
                let dy = loc.y - startPoint.y
                let dist = hypot(dx, dy)
                if dist > maxDistance { maxDistance = dist }
                parent.onPressDrag(dx, dy)
            case .ended:
                let dx = loc.x - startPoint.x
                let dy = loc.y - startPoint.y
                let dist = hypot(dx, dy)
                if dist > maxDistance { maxDistance = dist }
                let elapsedMs = max(0, Int((CACurrentMediaTime() - startTime) * 1000.0))
                parent.onPressRelease(elapsedMs, maxDistance, dx, dy)
            case .cancelled, .failed:
                parent.onPressCancel()
            default:
                break
            }
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
        ) -> Bool {
            otherGestureRecognizer is UIPanGestureRecognizer
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> TouchControlView {
        let view = TouchControlView(frame: .zero)
        view.backgroundColor = .clear
        view.isAccessibilityElement = true
        view.accessibilityTraits = .button
        view.onActivateHandler = onAccessibilityActivate

        let recognizer = UILongPressGestureRecognizer(
            target: context.coordinator,
            action: #selector(Coordinator.handleGesture(_:))
        )
        recognizer.minimumPressDuration = 0
        recognizer.allowableMovement = .greatestFiniteMagnitude
        recognizer.cancelsTouchesInView = true
        recognizer.delegate = context.coordinator
        view.addGestureRecognizer(recognizer)
        return view
    }

    func updateUIView(_ uiView: TouchControlView, context: Context) {
        context.coordinator.parent = self
        uiView.onActivateHandler = onAccessibilityActivate
        uiView.accessibilityLabel = accessibilityLabel
        uiView.accessibilityIdentifier = accessibilityIdentifier
        uiView.accessibilityTraits = isSelected ? [.button, .selected] : [.button]
    }
}

private struct RemoteDesktopStripKeyButton: View {
    let label: String
    let accessibilityLabel: String
    let selected: Bool
    let locked: Bool
    let accent: Bool
    let repeatable: Bool
    let palette: OrbisPalette
    let darkHud: OrbisPalette
    let darkGlass: Bool
    let compact: Bool
    let id: String
    let onLongPress: (() -> Void)?
    let action: () -> Void

    @State private var repeatTask: Task<Void, Never>?
    @State private var holdStartedInTouch = false
    @State private var suppressTap = false
    @GestureState private var isHoldDragging = false

    private func stopRepeat(markEnded: Bool) {
        let wasActive = holdStartedInTouch || repeatTask != nil
        repeatTask?.cancel()
        repeatTask = nil
        holdStartedInTouch = false
        if markEnded && wasActive {
            DispatchQueue.main.async {
                suppressTap = false
            }
        } else {
            suppressTap = false
        }
    }

    private var scrollFriendlyHoldGesture: some Gesture {
        LongPressGesture(minimumDuration: repeatable ? 0.30 : 0.34)
            .sequenced(
                before: DragGesture(minimumDistance: 0)
                    .updating($isHoldDragging) { _, state, _ in state = true }
            )
            .onChanged { value in
                guard repeatable || onLongPress != nil else { return }
                if case .second(true, _) = value, !holdStartedInTouch {
                    holdStartedInTouch = true
                    suppressTap = true
                    if repeatable {
                        OrbisHaptics.selectionChanged()
                        action()
                        repeatTask?.cancel()
                        repeatTask = Task { @MainActor in
                            var elapsed = remoteDesktopProgressiveRepeatDelayMs(holdElapsedMs: 0)
                            while !Task.isCancelled {
                                let stepDelay = remoteDesktopProgressiveRepeatDelayMs(holdElapsedMs: elapsed)
                                try? await Task.sleep(for: .milliseconds(stepDelay))
                                guard !Task.isCancelled else { break }
                                elapsed += stepDelay
                                OrbisHaptics.selectionChanged()
                                action()
                            }
                        }
                    } else {
                        onLongPress?()
                    }
                }
            }
            .onEnded { _ in
                stopRepeat(markEnded: true)
            }
    }

    private func handleTap() {
        if suppressTap {
            suppressTap = false
            return
        }
        OrbisHaptics.selectionChanged()
        action()
    }

    var body: some View {
        let minW: CGFloat = compact ? 34 : 44
        let minH: CGFloat = compact ? 31 : 44
        let hPad: CGFloat = compact ? 8 : 11
        if darkGlass {
            Button(action: handleTap) {
                ZStack(alignment: .bottom) {
                    Text(label)
                        .font(.orbisCaption(.semibold, mono: label.count <= 5 && label.allSatisfy(\.isASCII)))
                        .foregroundStyle(selected ? darkHud.onAccent : darkHud.text)
                        .lineLimit(1)
                        .padding(.horizontal, hPad)
                        .frame(minWidth: minW, minHeight: minH)
                    if locked {
                        Capsule()
                            .fill(selected ? darkHud.onAccent : darkHud.text)
                            .frame(width: 12, height: 2.5)
                            .padding(.bottom, 3)
                    }
                }
                .background(selected ? darkHud.accent : darkHud.lift.opacity(0.76), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .simultaneousGesture(scrollFriendlyHoldGesture)
            .onChange(of: isHoldDragging) { _, holding in
                if !holding && holdStartedInTouch {
                    stopRepeat(markEnded: true)
                }
            }
            .onDisappear { stopRepeat(markEnded: false) }
            .accessibilityLabel(accessibilityLabel)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityIdentifier(id)
        } else {
            Button(action: handleTap) {
                ZStack(alignment: .bottom) {
                    Text(label)
                        .font(.orbisCaption(.semibold, mono: label.count <= 5 && label.allSatisfy(\.isASCII)))
                        .foregroundStyle(accent ? palette.accent : palette.text)
                        .lineLimit(1)
                        .padding(.horizontal, 11)
                        .frame(minWidth: 44, minHeight: 44)
                    if locked {
                        Capsule()
                            .fill(accent ? palette.accent : palette.text)
                            .frame(width: 12, height: 2.5)
                            .padding(.bottom, 3)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(NeuButtonStyle(selected: selected, radius: 8))
            .simultaneousGesture(scrollFriendlyHoldGesture)
            .onChange(of: isHoldDragging) { _, holding in
                if !holding && holdStartedInTouch {
                    stopRepeat(markEnded: true)
                }
            }
            .onDisappear { stopRepeat(markEnded: false) }
            .accessibilityLabel(accessibilityLabel)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityIdentifier(id)
        }
    }
}

private struct RemoteDesktopProgressiveRepeatChip: View {
    let label: String
    let minWidth: CGFloat
    let minHeight: CGFloat
    let fontSize: CGFloat
    let cornerRadius: CGFloat
    let highlighted: Bool
    let accent: Bool
    let darkHud: OrbisPalette
    let accessibilityLabel: String
    let id: String
    var onPressStart: (() -> Void)? = nil
    var onRelease: (() -> Void)? = nil
    let onStep: () -> Void

    @State private var isPressed = false
    @State private var repeatTask: Task<Void, Never>?
    @GestureState private var isTouching = false

    private func stopRepeating(notifyRelease: Bool) {
        let hadPress = isPressed
        isPressed = false
        repeatTask?.cancel()
        repeatTask = nil
        if notifyRelease && hadPress {
            onRelease?()
        }
    }

    var body: some View {
        let bg: Color = {
            if accent { return darkHud.accent }
            if highlighted { return Color.white.opacity(isPressed ? 0.34 : 0.24) }
            return Color.white.opacity(isPressed ? 0.24 : 0.13)
        }()
        let fg: Color = accent ? darkHud.onAccent : .white
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)

        Text(label)
            .font(.system(size: fontSize, weight: .semibold))
            .foregroundStyle(fg)
            .padding(.horizontal, 10)
            .frame(minWidth: minWidth, minHeight: minHeight)
            .background(bg, in: shape)
            .contentShape(shape)
            .gesture(
                DragGesture(minimumDistance: 0)
                    .updating($isTouching) { _, state, _ in state = true }
                    .onChanged { _ in
                        guard !isPressed else { return }
                        isPressed = true
                        onPressStart?()
                        onStep()
                        repeatTask?.cancel()
                        repeatTask = Task { @MainActor in
                            let initialDelay = remoteDesktopProgressiveRepeatDelayMs(holdElapsedMs: 0)
                            try? await Task.sleep(for: .milliseconds(initialDelay))
                            var elapsed = initialDelay
                            while !Task.isCancelled {
                                onStep()
                                let stepDelay = remoteDesktopProgressiveRepeatDelayMs(holdElapsedMs: elapsed)
                                try? await Task.sleep(for: .milliseconds(stepDelay))
                                elapsed += stepDelay
                            }
                        }
                    }
                    .onEnded { _ in stopRepeating(notifyRelease: true) }
            )
            .onChange(of: isTouching) { _, down in
                if !down { stopRepeating(notifyRelease: true) }
            }
            .onDisappear { stopRepeating(notifyRelease: false) }
            .accessibilityElement()
            .accessibilityLabel(accessibilityLabel)
            .accessibilityAddTraits(.isButton)
            .accessibilityAction {
                onPressStart?()
                onStep()
                onRelease?()
            }
            .accessibilityIdentifier(id)
    }
}

private struct RemoteDesktopMiniEditBarView: View {
    let palette: OrbisPalette
    let darkHud: OrbisPalette
    @Binding var offset: CGSize
    let maxHorizontalOffset: CGFloat
    let maxUpwardOffset: CGFloat
    let onStepKey: (String) -> Void
    let onClose: () -> Void

    @State private var dragStartOffset: CGSize? = nil

    var body: some View {
        HStack(spacing: 6) {
            Capsule()
                .fill(Color.white.opacity(0.34))
                .frame(width: 3.5, height: 16)
                .frame(width: 16, height: 36)
                .contentShape(Rectangle())
                .gesture(
                    DragGesture(minimumDistance: 2)
                        .onChanged { value in
                            let base = dragStartOffset ?? offset
                            if dragStartOffset == nil {
                                dragStartOffset = offset
                            }
                            let nextW = min(maxHorizontalOffset, max(-maxHorizontalOffset, base.width + value.translation.width))
                            let nextH = min(20, max(-maxUpwardOffset, base.height + value.translation.height))
                            offset = CGSize(width: nextW, height: nextH)
                        }
                        .onEnded { _ in
                            dragStartOffset = nil
                        }
                )
                .accessibilityHidden(true)

            RemoteDesktopProgressiveRepeatChip(
                label: "←",
                minWidth: 44,
                minHeight: 38,
                fontSize: 15,
                cornerRadius: 11,
                highlighted: false,
                accent: false,
                darkHud: darkHud,
                accessibilityLabel: L10n.tr("光标左移"),
                id: "remote-desktop-mini-left",
                onStep: { onStepKey("ArrowLeft") }
            )

            RemoteDesktopProgressiveRepeatChip(
                label: "→",
                minWidth: 44,
                minHeight: 38,
                fontSize: 15,
                cornerRadius: 11,
                highlighted: false,
                accent: false,
                darkHud: darkHud,
                accessibilityLabel: L10n.tr("光标右移"),
                id: "remote-desktop-mini-right",
                onStep: { onStepKey("ArrowRight") }
            )

            RemoteDesktopProgressiveRepeatChip(
                label: "⌫",
                minWidth: 48,
                minHeight: 38,
                fontSize: 15,
                cornerRadius: 11,
                highlighted: true,
                accent: false,
                darkHud: darkHud,
                accessibilityLabel: L10n.tr("退格"),
                id: "remote-desktop-mini-backspace",
                onStep: { onStepKey("Backspace") }
            )

            Button {
                onStepKey("Enter")
            } label: {
                Text("↵")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(palette.onAccent)
                    .padding(.horizontal, 10)
                    .frame(minWidth: 46, minHeight: 38)
                    .background(palette.accent, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.tr("回车"))
            .accessibilityIdentifier("remote-desktop-mini-enter")

            RoundedRectangle(cornerRadius: 1)
                .fill(RemoteDesktopGlassTokens.hudDivider)
                .frame(width: 1, height: 20)
                .padding(.horizontal, 1)
                .accessibilityHidden(true)

            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(RemoteDesktopGlassTokens.hudOnDarkMuted)
                    .frame(width: 34, height: 38)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.tr("收起编辑条"))
            .accessibilityIdentifier("remote-desktop-mini-close")
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(RemoteDesktopGlassTokens.hudDockFill, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(RemoteDesktopGlassTokens.hudGlassBorder, lineWidth: 0.85)
        )
        .shadow(color: .black.opacity(0.40), radius: 12, y: 4)
        .offset(offset)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L10n.tr("迷你编辑条"))
        .accessibilityIdentifier("remote-desktop-mini-edit-bar")
    }
}

private struct RemoteDesktopVoiceCapsuleView: View {
    let palette: OrbisPalette
    let darkHud: OrbisPalette
    let isActive: Bool
    let isFinishing: Bool
    let captureMode: RemoteDesktopVoiceCaptureMode
    let holdIntent: RemoteDesktopVoiceCommitIntent
    var audioLevel: Float = 0
    let language: OrbisVoiceLanguage
    let liveText: String
    let receipt: RemoteDesktopVoiceUndoReceipt?
    var fromThumbPad: Bool = true
    var thumbPadSide: Int = 1
    var onCycleLanguage: () -> Void = {}
    let onHandsFreeCommit: (RemoteDesktopVoiceCommitIntent) -> Void
    var onHandsFreeBackspaceStart: (() -> Void)? = nil
    var onHandsFreeBackspaceStep: () -> Void = {}
    let onUndoReceipt: (RemoteDesktopVoiceUndoReceipt) -> Void
    let onAppendEnter: () -> Void
    let onCopyReceiptToHost: (RemoteDesktopVoiceUndoReceipt) -> Void
    var onReceiptBackspaceStep: () -> Void = {}
    var onReceiptBackspaceRelease: (() -> Void)? = nil
    let onDismissReceipt: () -> Void

    var body: some View {
        let isHandsFree = captureMode == .handsFree
        let cancelArmed = !isHandsFree && holdIntent == .cancel
        let waveColor: Color = cancelArmed
            ? RemoteDesktopGlassTokens.hudDanger
            : (isFinishing ? palette.accent : Color(hex: 0x38BDF8))

        if isActive {
            VStack(spacing: 6) {
                if !liveText.isEmpty {
                    if isHandsFree && !isFinishing {
                        Button {
                            onHandsFreeCommit(.stageInQuickText)
                        } label: {
                            Text(liveText)
                                .font(.orbisCaption(.medium))
                                .foregroundStyle(RemoteDesktopGlassTokens.hudOnDark)
                                .lineLimit(3)
                                .frame(maxWidth: 320, alignment: .leading)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                        }
                        .buttonStyle(.plain)
                    } else {
                        Text(liveText)
                            .font(.orbisCaption(.medium))
                            .foregroundStyle(RemoteDesktopGlassTokens.hudOnDark)
                            .lineLimit(3)
                            .frame(maxWidth: 320, alignment: .leading)
                            .padding(.horizontal, 4)
                    }
                }

                HStack(spacing: 10) {
                    if isHandsFree {
                        Button {
                            onHandsFreeCommit(.cancel)
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 13, weight: .bold))
                                .foregroundStyle(RemoteDesktopGlassTokens.hudDanger)
                                .frame(width: 32, height: 32)
                                .background(RemoteDesktopGlassTokens.hudDanger.opacity(0.20), in: Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.tr("取消"))
                        .accessibilityIdentifier("remote-desktop-voice-cancel")

                        capsuleChip(
                            label: language.badge,
                            accessibilityLabel: L10n.tr(language.accessibilityKey),
                            id: "remote-desktop-voice-lang",
                            action: !isFinishing ? onCycleLanguage : nil
                        )

                        if isFinishing {
                            Text(L10n.tr("正在整理语音"))
                                .font(.orbisCaption())
                                .foregroundStyle(RemoteDesktopGlassTokens.hudOnDarkMuted)
                                .padding(.horizontal, 12)
                        } else {
                            OrbisLiveVoiceWaveView(level: audioLevel, tint: waveColor, barCount: 14, height: 24)
                                .padding(.horizontal, 4)
                        }

                        Button {
                            onHandsFreeCommit(.inject)
                        } label: {
                            Image(systemName: "checkmark")
                                .font(.system(size: 13, weight: .bold))
                                .foregroundStyle(palette.onAccent)
                                .frame(width: 32, height: 32)
                                .background(palette.accent, in: Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.tr("完成"))
                        .accessibilityIdentifier("remote-desktop-voice-inject")
                    } else {
                        let enterArmed = holdIntent == .injectAndEnter
                        let cancelLabel = L10n.tr(
                            cancelArmed ? "松开取消" : (fromThumbPad ? (thumbPadSide < 0 ? "右滑取消" : "左滑取消") : "松开取消")
                        )
                        VStack(spacing: 8) {
                            if isFinishing {
                                Text(L10n.tr("正在整理语音"))
                                    .font(.orbisCaption())
                                    .foregroundStyle(RemoteDesktopGlassTokens.hudOnDarkMuted)
                                    .padding(.horizontal, 12)
                            } else {
                                OrbisLiveVoiceWaveView(
                                    level: cancelArmed ? audioLevel * 0.22 : audioLevel,
                                    tint: waveColor,
                                    barCount: 24,
                                    height: 26
                                )
                                .padding(.horizontal, 4)
                            }

                            HStack(spacing: 10) {
                                HStack(spacing: 3) {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 10, weight: .bold))
                                    Text(cancelLabel)
                                        .font(.system(size: 11, weight: .semibold))
                                }
                                .foregroundStyle(cancelArmed ? Color.white : RemoteDesktopGlassTokens.hudOnDarkMuted)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(
                                    cancelArmed ? RemoteDesktopGlassTokens.hudDanger : Color.white.opacity(0.10),
                                    in: Capsule()
                                )

                                Spacer(minLength: 6)

                                Text(L10n.tr(cancelArmed ? "松开取消" : enterArmed ? "松手并回车" : "松手上屏"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(
                                        cancelArmed ? RemoteDesktopGlassTokens.hudDanger :
                                            enterArmed ? Color(hex: 0x38BDF8) : RemoteDesktopGlassTokens.hudOnDark
                                    )
                                    .lineLimit(1)

                                if fromThumbPad {
                                    Spacer(minLength: 6)
                                    Text("↑ " + L10n.tr(enterArmed ? "松手并回车" : "上滑回车"))
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(enterArmed ? Color(hex: 0x082F49) : RemoteDesktopGlassTokens.hudOnDarkMuted)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 4)
                                        .background(
                                            enterArmed ? Color(hex: 0x38BDF8) : Color.white.opacity(0.10),
                                            in: Capsule()
                                        )
                                }
                            }
                        }
                        .frame(minWidth: 230, maxWidth: 340)
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(RemoteDesktopGlassTokens.hudDockFill, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 24, style: .continuous)
                    .strokeBorder(
                        cancelArmed ? RemoteDesktopGlassTokens.hudDanger.opacity(0.55) : RemoteDesktopGlassTokens.hudGlassBorder,
                        lineWidth: 0.95
                    )
            )
            .shadow(color: .black.opacity(0.38), radius: 14, y: 4)
            .allowsHitTesting(isHandsFree)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("remote-desktop-voice-capsule")
        }
    }

    @ViewBuilder
    private func capsuleChip(
        label: String,
        highlighted: Bool = false,
        accent: Bool = false,
        danger: Bool = false,
        accessibilityLabel: String? = nil,
        id: String? = nil,
        action: (() -> Void)?
    ) -> some View {
        let bg: Color = {
            if highlighted && danger { return RemoteDesktopGlassTokens.hudDanger }
            if highlighted && accent { return palette.accent }
            if highlighted { return RemoteDesktopGlassTokens.hudButtonActiveFill }
            return RemoteDesktopGlassTokens.hudButtonFill
        }()
        let fg: Color = {
            if highlighted && danger { return .white }
            if highlighted && accent { return palette.onAccent }
            if highlighted { return .white }
            if danger { return Color(hex: 0xFCA5A5) }
            return RemoteDesktopGlassTokens.hudOnDarkMuted
        }()

        if let action {
            Button(action: action) {
                Text(label)
                    .font(.system(size: 11.5, weight: highlighted ? .semibold : .medium))
                    .foregroundStyle(fg)
                    .padding(.horizontal, 8)
                    .frame(minHeight: 28)
                    .background(bg, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(accessibilityLabel ?? label)
            .accessibilityIdentifier(id ?? "")
        } else {
            Text(label)
                .font(.system(size: 11, weight: highlighted ? .semibold : .medium))
                .foregroundStyle(fg)
                .padding(.horizontal, 7)
                .frame(minHeight: 26)
                .background(bg, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
    }
}

private struct RemoteDesktopThumbHoldPadView: View {
    let isListening: Bool
    let isFinishing: Bool
    let holdIntent: RemoteDesktopVoiceCommitIntent
    let audioLevel: Float
    let language: OrbisVoiceLanguage
    let dockSide: Int
    let bottomOffset: CGFloat
    let onBottomOffsetChange: (CGFloat) -> Void
    let onFlipSide: () -> Void
    let onCycleLanguage: () -> Void
    let onClose: () -> Void
    let onPressStart: () -> Void
    let onPressDrag: (CGFloat, CGFloat) -> Void
    let onPressRelease: () -> Void
    let onPressCancel: () -> Void
    let onAccessibilityActivate: () -> Void

    @State private var dragStartOffset: CGFloat? = nil
    @State private var didFlipInDrag = false

    private var isCancelling: Bool { isListening && holdIntent == .cancel }
    private var isEnterArmed: Bool { isListening && holdIntent == .injectAndEnter }

    private var pedalLabel: String {
        L10n.tr(
            isFinishing ? "正在整理语音" :
                isCancelling ? "松开 取消" :
                isEnterArmed ? "松手 并回车" :
                isListening ? "松手上屏" : "按住 说话"
        )
    }

    private var pedalColor: Color {
        if isCancelling { return Color(hex: 0xF87171) }
        if isEnterArmed { return Color(hex: 0x7DD3FC) }
        return RemoteDesktopGlassTokens.hudOnDark
    }

    @ViewBuilder
    private var gripHandle: some View {
        Button {
            if !isListening { onFlipSide() }
        } label: {
            VStack(spacing: 3) {
                ForEach(0..<3, id: \.self) { _ in
                    Circle()
                        .fill(Color.white.opacity(0.42))
                        .frame(width: 3.5, height: 3.5)
                }
            }
            .frame(width: 22, height: 40)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(L10n.tr("拖动调高度，点击切换左右手"))
        .simultaneousGesture(
            DragGesture(minimumDistance: 5)
                .onChanged { value in
                    if dragStartOffset == nil {
                        dragStartOffset = bottomOffset
                        didFlipInDrag = false
                    }
                    let base = dragStartOffset ?? bottomOffset
                    onBottomOffsetChange(min(220, max(0, base - value.translation.height)))
                    if !didFlipInDrag {
                        if dockSide >= 0 && value.translation.width <= -62 {
                            didFlipInDrag = true
                            onFlipSide()
                        } else if dockSide < 0 && value.translation.width >= 62 {
                            didFlipInDrag = true
                            onFlipSide()
                        }
                    }
                }
                .onEnded { _ in
                    dragStartOffset = nil
                    didFlipInDrag = false
                }
        )
    }

    @ViewBuilder
    private var closeButton: some View {
        Button(action: onClose) {
            Image(systemName: "xmark")
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(RemoteDesktopGlassTokens.hudOnDarkMuted)
                .frame(width: 30, height: 30)
                .background(Color.white.opacity(0.10), in: Circle())
        }
        .buttonStyle(.plain)
        .disabled(isListening)
        .accessibilityLabel(L10n.tr("关闭"))
    }

    @ViewBuilder
    private var langChip: some View {
        Button(action: onCycleLanguage) {
            Text(language.badge)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(RemoteDesktopGlassTokens.hudOnDark)
                .padding(.horizontal, 8)
                .frame(minHeight: 28)
                .background(RemoteDesktopGlassTokens.hudButtonFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(isListening)
        .accessibilityLabel(L10n.tr(language.accessibilityKey))
        .accessibilityIdentifier("remote-desktop-hold-lang")
    }

    @ViewBuilder
    private var holdPedal: some View {
        let waveLevel: Float = isCancelling ? audioLevel * 0.22 : audioLevel
        ZStack {
            HStack(spacing: 6) {
                if isListening {
                    OrbisVoiceWaveformBars(level: waveLevel, tint: pedalColor)
                } else {
                    Image(systemName: "mic.fill")
                        .font(.system(size: 14, weight: .semibold))
                }
                Text(pedalLabel)
                    .font(.system(size: 13.5, weight: .semibold))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                if isListening {
                    OrbisVoiceWaveformBars(level: waveLevel, tint: pedalColor)
                }
            }
            .foregroundStyle(pedalColor)
            .padding(.horizontal, 14)
            .frame(minWidth: 114, minHeight: 44)
            .background(
                isCancelling ? RemoteDesktopGlassTokens.hudDanger.opacity(0.30) :
                    isEnterArmed ? Color(hex: 0x38BDF8).opacity(0.34) :
                    isListening ? Color(hex: 0x38BDF8).opacity(0.24) : Color.white.opacity(0.15),
                in: Capsule()
            )
            .overlay(
                Capsule()
                    .strokeBorder(
                        isCancelling ? RemoteDesktopGlassTokens.hudDanger.opacity(0.62) :
                            isListening ? Color(hex: 0x38BDF8).opacity(0.62) : Color.white.opacity(0.24),
                        lineWidth: 1
                    )
            )

            if !isFinishing {
                RemoteDesktopVoiceTouchOverlay(
                    accessibilityLabel: pedalLabel,
                    accessibilityIdentifier: "remote-desktop-voice-hold-pedal",
                    isSelected: isListening,
                    onPressStart: onPressStart,
                    onPressDrag: onPressDrag,
                    onPressRelease: { _, _, _, _ in onPressRelease() },
                    onPressCancel: onPressCancel,
                    onAccessibilityActivate: onAccessibilityActivate
                )
            }
        }
        .fixedSize(horizontal: true, vertical: false)
        .frame(height: 44)
    }

    var body: some View {
        HStack(spacing: 6) {
            if dockSide < 0 {
                holdPedal
                langChip
                closeButton
                gripHandle
            } else {
                gripHandle
                closeButton
                langChip
                holdPedal
            }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 5)
        .background(RemoteDesktopGlassTokens.hudDockFill, in: Capsule())
        .overlay(Capsule().strokeBorder(RemoteDesktopGlassTokens.hudGlassBorder, lineWidth: 1))
        .shadow(color: .black.opacity(0.38), radius: 14, y: 4)
        .offset(y: -bottomOffset)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("remote-desktop-voice-hold-bar")
    }
}

private struct RemoteDesktopCameraPicker: UIViewControllerRepresentable {
    let onCapture: (UIImage) -> Void
    let onCancel: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onCapture: onCapture, onCancel: onCancel)
    }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.cameraCaptureMode = .photo
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        let onCapture: (UIImage) -> Void
        let onCancel: () -> Void

        init(onCapture: @escaping (UIImage) -> Void, onCancel: @escaping () -> Void) {
            self.onCapture = onCapture
            self.onCancel = onCancel
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            onCancel()
        }

        func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            if let image = info[.originalImage] as? UIImage {
                onCapture(image)
            } else {
                onCancel()
            }
        }
    }
}
#endif
