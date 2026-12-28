import SwiftUI

private enum RootTab: String, CaseIterable {
    case chat, bot, providers, settings
    var title: String {
        switch self {
        case .chat: L10n.tr("聊天")
        case .bot: "Bot"
        case .providers: "Agent"
        case .settings: L10n.tr("设置")
        }
    }
    var symbol: String {
        switch self {
        case .chat: "bubble.left"
        case .bot: "cpu"
        case .providers: "slider.horizontal.3"
        case .settings: "gearshape"
        }
    }
}

private enum AppPage: Hashable { case chat, sessions, pairing, status, providers, resources, remoteDesktop, history, downloads, filePreview(UUID), downloadedFile(String) }

/// YUN-05. The system symbol always measures the slot. Only the ink moves;
/// badges, accessibility labels and the recessed key have independent lifetimes.
private struct RootTabGlyph: View {
    let tab: RootTab
    let selected: Bool
    let size: CGFloat
    var body: some View {
        CloudBeat(signal: selected, duration: CloudFeedback.tabMs) { progress, _ in
            let moving = selected && progress < 1
            switch tab {
            case .bot: OrbisBotGlyph(filled: selected, size: size + 1)
            case .chat:
                Image(systemName: selected && !moving ? "bubble.left.fill" : tab.symbol)
                    .overlay {
                        if moving {
                            Image(systemName: "bubble.left.fill").mask(alignment: .bottom) {
                                Rectangle().scaleEffect(x: 1, y: cloudEase(progress / 0.88), anchor: .bottom)
                            }.accessibilityHidden(true)
                        }
                    }
            case .settings:
                Image(systemName: selected ? "gearshape.fill" : tab.symbol)
                    .rotationEffect(.degrees(moving ? -45 * pow(1 - progress, 3) * (1 + 2 * progress) : 0))
            case .providers:
                Image(systemName: tab.symbol).opacity(moving ? 0 : 1).overlay {
                    if moving {
                        Canvas { c, bounds in
                            c.scaleBy(x: bounds.width / 22, y: bounds.height / 18)
                            for i in 0..<3 {
                                let ms = progress * Double(CloudFeedback.tabMs) - Double(i * CloudFeedback.sliderStepMs)
                                let t = min(1, max(0, ms / Double(CloudFeedback.sliderTravelMs)))
                                let travel = pow(abs(sin(.pi * pow(t, 0.81))), 1.45)
                                let x = 11.0 + (i == 1 ? -1.0 : 1.0) * (3.65 - 6.3 * travel)
                                let y = 2.4 + Double(i) * 6.6
                                var rail = Path()
                                rail.move(to: CGPoint(x: 1, y: y)); rail.addLine(to: CGPoint(x: x - 3, y: y))
                                rail.move(to: CGPoint(x: x + 3, y: y)); rail.addLine(to: CGPoint(x: 21, y: y))
                                c.stroke(rail, with: .foreground, style: StrokeStyle(lineWidth: 1.7, lineCap: .round))
                                c.stroke(Path(roundedRect: CGRect(x: x - 2.9, y: y - 1.9, width: 5.8, height: 3.8), cornerRadius: 1.9),
                                         with: .foreground, lineWidth: 1.35)
                            }
                        }
                    }
                }
            }
        }.font(.system(size: size)).allowsHitTesting(false)
    }
}

/// The legacy Hub may still publish for other pages; this wrapper does no page construction.
struct ContentView: View {
    @EnvironmentObject private var store: OrbisStore
    var body: some View { NavigationRoot(store: store).equatable().environment(\.orbisStoreReference, store) }
}

private struct NavigationRoot: View, Equatable {
    let store: OrbisStore
    private var facts: NavigationScreenSnapshot { store.chatScreens.navigation }
    static func == (lhs: Self, rhs: Self) -> Bool { lhs.store === rhs.store }
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var visualStyle
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    @Environment(\.orbisReduceMotion) private var reduceMotion
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @StateObject private var navigation = OrbisPageStack<AppPage>()
    @State private var homeSelecting = false
    @State private var startupPending = true
    @State private var offerStartupRetry = false
    @State private var rootTab: RootTab = .chat
    @State private var botPage: BotWorkspacePage? = .chat
    @State private var pendingBotOpen: BotWorkspaceOpen?
    @State private var displayedRoot: RootTab = .chat
    @State private var rootOpacity = 1.0
    @State private var rootOffset: CGFloat = 0
    @State private var rootTransition = 0
    @State private var persistentDirectory = false
    @State private var foldClosed = false
    @State private var hasVerticalEdge = false
    @State private var drawerOpen = false
    @State private var directoryState = SessionDirectoryState()
    @State private var newSessionOpen = false
    @State private var draftCloseRequest = 0
    @State private var newSessionCwd: String?
    @State private var remoteDesktopMiniWindowOpen = false
    @State private var stageOverlayMounted = false
    @State private var stageOverlayVisible = false
    @Namespace private var rootTabRecessNamespace
    @StateObject private var overlay = OrbisOverlay()
    @StateObject private var externalImports = ExternalImportInboxModel()
    #if DEBUG
    @State private var previewListOperationCount = 0
    #endif

    init(store: OrbisStore) {
        self.store = store
        let allowPreviewBot = ProcessInfo.processInfo.arguments.contains("--preview-host-bot")
        #if DEBUG
        let hasPreview = ProcessInfo.processInfo.arguments.contains { $0.hasPrefix("--preview-") }
        #else
        let hasPreview = false
        #endif
        let nav = store.chatScreens.navigation
        if (allowPreviewBot || !hasPreview),
           resolveEffectiveBotMode(
               storedMode: OrbisAppModePreference.shared.mode.rawValue,
               supportsHostBot: nav.supportsHostBot,
               botSnapshot: nav.botSnapshot,
               capabilitiesKnown: nav.capabilitiesKnown,
               lastConfirmedBotAvailability: nav.lastConfirmedBotAvailability
           ) {
            _rootTab = State(initialValue: .bot)
            _displayedRoot = State(initialValue: .bot)
        }
        #if DEBUG
        let preview = ProcessInfo.processInfo.arguments.first { $0.hasPrefix("--preview-screen=") }?.split(separator: "=").last.map(String.init)
        switch preview {
        case "chat", "slash", "approval", "tool", "queue", "notices", "interactions", "truncated", "viewport", "changes": _navigation = StateObject(wrappedValue: OrbisPageStack([.chat]))
        case "status": _rootTab = State(initialValue: .settings); _displayedRoot = State(initialValue: .settings)
        case "providers": _rootTab = State(initialValue: .providers); _displayedRoot = State(initialValue: .providers)
        case "downloads": _navigation = StateObject(wrappedValue: OrbisPageStack([.downloads]))
        case "remote-desktop": _navigation = StateObject(wrappedValue: OrbisPageStack([.remoteDesktop]))
        case "history": _navigation = StateObject(wrappedValue: OrbisPageStack([.chat, .history]))
        case "drawer": _drawerOpen = State(initialValue: true)
        case "new-session": _newSessionOpen = State(initialValue: true)
        default: break
        }
        #endif
    }

    private var visibleBanner: FeedbackNotice? {
        navigation.pages.last == .pairing ? nil : facts.feedback.banner
    }

    private var activeToastAnchorScope: FeedbackAnchorScope? {
        switch navigation.pages.last {
        case .chat: return .chat
        case .history: return .history
        case nil: return displayedRoot == .bot && botPage != .workbench && isEmbeddedBotSelection ? .chat : .root
        case .sessions, .downloads, .pairing, .status, .providers, .resources, .remoteDesktop, .filePreview, .downloadedFile: return nil
        }
    }

    // Separate type-checking boundaries keep this modifier chain within older
    // CI compilers' limits while preserving the view tree and modifier order.
    private var rootSurface: some View {
        ZStack {
            if !facts.pairingInventoryConfirmed {
                Color.clear
                    .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
                        store.retryPairingInventory()
                    }
            } else if facts.pairings.isEmpty {
                PairingEntryView(onCancel: nil, onCode: store.pair)
                    .frame(maxWidth: 720)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(OrbisPalette(scheme).base.ignoresSafeArea())
            } else {
                // The root and every full page stay mounted under the page above them, so a
                // return reveals the real source (ADR-0054 / M14).
                // Store changes wait while a page moves, so no whole-page update lands between the
                // transition's frames (PERF-10). Each phase re-arms the safety limit; a finger drag
                // always ends in a release or cancel, so it may hold longer.
                VStack(spacing: 0) {
                    if let notice = visibleBanner, navigation.pages.last != .remoteDesktop {
                        feedbackNotice(notice, error: true)
                            .padding(.horizontal, 16).padding(.vertical, 6)
                            .frame(maxWidth: 720)
                            .frame(maxWidth: .infinity)
                            .background(OrbisPalette(scheme).base.ignoresSafeArea(edges: .top))
                            .transition(reduceMotion ? .identity : InteractionMotion.banner)
                            .task(id: notice.id) { announceFeedback(notice.text) }
                            .zIndex(1)
                    }
                    OrbisPageHost(stack: navigation, rootCovered: drawerOpen && !persistentDirectory,
                                  shiftsRoot: !usesSystemVerticalBar,
                                  rootScrimIgnoresSafeArea: !hasVerticalEdge,
                                  onFlight: { [store] phase in
                                      if phase == .dragging { LiveActivityCoordinator.shared.cancelQueuedOpen() }
                                      store.holdScreenPublications(phase != nil, limit: phase == .dragging ? .seconds(5) : .seconds(1))
                                  }) {
                        rootPages
                    } page: { page in
                        pageView(page)
                            .frame(maxWidth: page == .remoteDesktop ? .infinity : 720).frame(maxWidth: .infinity, maxHeight: .infinity)
                            .foregroundStyle(OrbisPalette(scheme).text)
                            .background(OrbisPalette(scheme).base.ignoresSafeArea())
                    }
                }
                .overlayPreferenceValue(FeedbackBottomAnchorKey.self) { anchors in
                    GeometryReader { geometry in
                        if let notice = facts.feedback.toast {
                            let scope = activeToastAnchorScope
                            let approval = anchors.contains { $0.scope == scope && $0.approval }
                            let topmostMinY = anchors.compactMap { entry -> CGFloat? in
                                guard entry.scope == scope else { return nil }
                                let rect = geometry[entry.bounds]
                                return rect.height > 0.5 ? rect.minY : nil
                            }.min()
                            let rawBottom = topmostMinY.map { max(12, geometry.size.height - $0 + 8) } ?? 12
                            let clampedBottom = min(rawBottom, max(12, geometry.size.height - 96))
                            feedbackNotice(notice, error: false)
                                .padding(.horizontal, 16)
                                .frame(maxWidth: 720)
                                .padding(.bottom, clampedBottom)
                                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                                .transition(reduceMotion ? .identity : (approval ? .opacity : InteractionMotion.notice))
                                .task(id: notice.id) { announceFeedback(notice.text) }
                        }
                    }
                }
                .animation(reduceMotion ? nil : InteractionMotion.panel, value: visibleBanner?.id)
                .animation(reduceMotion ? nil : InteractionMotion.panel, value: facts.feedback.toast?.id)
            }
        }
        .background(OrbisPalette(scheme).base.ignoresSafeArea())
        .environment(\.orbisImportInbox, externalImports)
        .environmentObject(facts.source.transfers)
        .environment(\.orbisFileActions, facts.source.transfers)
        .environmentObject(facts.source.toolInventories)
        .environmentObject(facts.source.hostState)
        .environmentObject(facts.source.notifications)
        .environmentObject(facts.source.agentState)
        .tint(OrbisPalette(scheme).accent)
        .foregroundStyle(OrbisPalette(scheme).text)
        .background(OrbisPalette(scheme).base.ignoresSafeArea())
        .environment(\.orbisSystemVerticalBar, usesSystemVerticalBar)
        .environment(\.orbisSystemRootActions, usesSystemVerticalBar && (hasVerticalEdge || (navigation.pages.isEmpty && (!drawerOpen || persistentDirectory))))
        .environment(\.orbisPersistentDirectory, persistentDirectory)
        .animation(reduceMotion ? nil : InteractionMotion.panel, value: visualStyle)
        .modifier(SessionDrawerModifier(isOpen: $drawerOpen,
                                        hasHost: !facts.pairings.isEmpty && navigation.pages.last != .remoteDesktop && !stageOverlayVisible,
                                        edgeSwipeEnabled: !stageOverlayVisible && navigation.pages.isEmpty && rootTab == primaryHomeTab &&
                                            (rootTab != .bot || botPage == .chat) && !facts.pairings.isEmpty && !facts.pairing,
                                        recessContent: effectiveBotMode,
                                        onPersistentChange: { persistentDirectory = $0 },
                                        onClosedChange: { foldClosed = $0 }) {
            drawer
        })
        .overlay {
            // ADR-0139 SC-08: Mounted outside SessionDrawerModifier so Stage fills full screen
            // edge-to-edge in both portrait and landscape with zero FOLD-04 safe-area margins.
            if stageOverlayMounted {
                let stagePalette = OrbisPalette(scheme, appearance: .mist)
                ZStack {
                    (store.remoteDesktop.isStageModeActive ? stagePalette.base : Color(hex: 0x050506))
                        .ignoresSafeArea(.all)
                    RemoteDesktopView(
                        onBack: {
                            stageOverlayVisible = false
                            stageOverlayMounted = false
                        },
                        onSwitchToChat: {
                            stageOverlayVisible = false
                        },
                        isStageForegroundVisible: stageOverlayVisible
                    )
                }
                .environment(\.orbisImportInbox, externalImports)
                .environmentObject(facts.source.transfers)
                .environment(\.orbisFileActions, facts.source.transfers)
                .environmentObject(facts.source.toolInventories)
                .environmentObject(facts.source.hostState)
                .environmentObject(facts.source.notifications)
                .environmentObject(facts.source.agentState)
                .opacity(stageOverlayVisible ? 1 : 0)
                .allowsHitTesting(stageOverlayVisible)
                .accessibilityHidden(!stageOverlayVisible)
            }
        }
        .overlay {
            if stageOverlayMounted && !stageOverlayVisible && store.remoteDesktop.activeSessionId != nil {
                let pillPalette = OrbisPalette(scheme, appearance: .mist)
                let desktop = store.remoteDesktop
                VStack {
                    Spacer()
                    HStack {
                        Spacer()
                        Button {
                            OrbisHaptics.selectionChanged()
                            stageOverlayVisible = true
                        } label: {
                            HStack(spacing: 7) {
                                OrbisStatusDot(
                                    tone: pillPalette.success,
                                    working: desktop.isStarting && !desktop.isStreaming,
                                    hollow: !desktop.isStreaming && !desktop.isStarting
                                )
                                if desktop.isStageModeActive {
                                    StageAppIconBadge(
                                        appId: desktop.currentStageAppId,
                                        bundleId: desktop.currentStageBundleId,
                                        appName: desktop.currentStageAppName,
                                        iconPngBase64: desktop.stageSwitchingTarget?.iconPngBase64 ?? desktop.activeStageWindow?.iconPngBase64,
                                        size: 18,
                                        cornerRadius: 5
                                    )
                                } else {
                                    Image(systemName: "macwindow")
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(pillPalette.accent)
                                }
                                Text(L10n.tr("切回桌面"))
                                    .font(.orbisLabel(.semibold))
                                    .foregroundStyle(pillPalette.text)
                                    .lineLimit(1)
                            }
                            .padding(.leading, 9)
                            .padding(.trailing, 14)
                            .frame(minHeight: 40)
                            .stageFrostedCapsule(palette: pillPalette)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("stage-return-desktop-pill")
                        .padding(.trailing, 16)
                        .padding(.bottom, 108)
                    }
                }
                .transition(.scale(scale: 0.92).combined(with: .opacity))
            }
        }
        .orbisCeramicGrain()
        .orbisWindowBackdrop(color: resolvedBackdropColor)
        .modifier(VerticalBarObserver(hasVerticalEdge: $hasVerticalEdge))
        .onChange(of: stageOverlayMounted && stageOverlayVisible, initial: true) { _, active in
            if OrbisDisplaySettings.shared.stageForegroundVisible != active {
                OrbisDisplaySettings.shared.stageForegroundVisible = active
            }
        }
        .onChange(of: store.remoteDesktop.activeSessionId) { _, nextSessionId in
            if stageOverlayMounted,
               !stageOverlayVisible,
               nextSessionId == nil,
               !store.remoteDesktop.hasActiveOrPendingSession,
               !store.remoteDesktop.isBackgroundSuspended {
                stageOverlayMounted = false
            }
        }
        .onDisappear {
            if OrbisDisplaySettings.shared.stageForegroundVisible {
                OrbisDisplaySettings.shared.stageForegroundVisible = false
            }
        }
    }

    private var resolvedBackdropColor: UIColor {
        if stageOverlayMounted && stageOverlayVisible {
            if store.remoteDesktop.isStageModeActive {
                return UIColor(OrbisPalette(scheme, appearance: .mist).base)
            }
            return UIColor(red: 5.0 / 255.0, green: 5.0 / 255.0, blue: 6.0 / 255.0, alpha: 1.0)
        }
        return UIColor(OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: visualStyle) ?? .mist).base)
    }

    private var rootWithNotices: some View {
        rootSurface
        #if DEBUG
        .overlay(alignment: .topTrailing) {
            if ProcessInfo.processInfo.arguments.contains("--preview-viewport-controls") {
                HStack(spacing: 2) {
                    ForEach(["insert", "promote", "remove"], id: \.self) { operation in
                        Button {
                            guard let change = PreviewViewportUpdates.changeList else { return }
                            change(operation)
                            previewListOperationCount += 1
                        } label: {
                            Text(operation).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                        }
                            .accessibilityIdentifier("preview-list-" + operation)
                            .accessibilityValue(String(previewListOperationCount))
                    }
                }.buttonStyle(.plain).font(.system(size: 10)).padding(.top, 60).padding(.trailing, 12)
            }
            if ProcessInfo.processInfo.arguments.contains("--preview-home-refresh-probe") {
                PreviewHomeRefreshReport()
            }
        }
        #endif
    }

    private func feedbackNotice(_ notice: FeedbackNotice, error: Bool) -> some View {
        OrbisNotice(text: notice.text, error: error, trailing: AnyView(HStack(alignment: .center, spacing: 8) {
            if let action = notice.action {
                OrbisTextButton(title: feedbackActionTitle(action), tint: error ? OrbisPalette(scheme).error : nil) {
                    if !error { store.dismissFeedbackToast() }
                    switch action {
                    case .pair: push(.pairing)
                    case .reconnect: store.reconnectSelectedHost()
                    case .settings:
                        if effectiveBotMode { push(.status) }
                        else { selectRoot(.settings); navigation.replace(with: []) }
                    case .update: AppUpdateCoordinator.shared.performOneClickUpdate { openURL($0) }
                    case .restoreDraft:
                        LiveActivityCoordinator.shared.cancelQueuedOpen()
                        store.stopFollowingLaunch()
                        withAnimation(reduceMotion ? nil : .orbisCollapse) { newSessionOpen = true }
                    }
                }.orbisNested()
            }
            OrbisIconButton(symbol: "xmark", label: L10n.tr("关闭提示"), size: 28) {
                if error { store.dismissFeedbackBanner() } else { store.dismissFeedbackToast() }
            }.orbisNested()
        })).accessibilityElement(children: .contain)
            .accessibilityIdentifier(error ? "feedback-f4" : "feedback-f3")
    }
    private func feedbackActionTitle(_ action: FeedbackAction) -> String {
        switch action {
        case .pair: L10n.tr("重新配对")
        case .reconnect: L10n.tr("重新连接")
        case .settings: L10n.tr("设置")
        case .update: L10n.tr("更新")
        case .restoreDraft: L10n.tr("继续编辑")
        }
    }
    private func announceFeedback(_ text: String) {
        UIAccessibility.post(notification: .announcement, argument: text)
    }

    private var rootWithNavigationUpdates: some View {
        rootWithNotices
        .onChange(of: rootTab) { _, next in
            LiveActivityCoordinator.shared.cancelQueuedOpen()
            switchRoot(next)
        }
        .onChange(of: facts.selectedHostId) { _, host in
            botPage = .chat
            if stageOverlayMounted {
                stageOverlayVisible = false
                stageOverlayMounted = false
            }
            if pendingBotOpen?.hostId != host { pendingBotOpen = nil }
            resolveBotOpen()
            LiveActivityCoordinator.shared.navigationSelectionChanged()
            store.setFeedbackPage(downloads: navigation.pages.last == .downloads, chat: navigation.pages.last == .chat)
            store.hostState.setCatalogQuery(directoryState.networkQuery)
            store.hostState.setCatalogVisible((drawerOpen || persistentDirectory) && scenePhase == .active)
            overlay.dismissMenu()
        }
        .onChange(of: facts.botSnapshot?.botId) { _, _ in resolveBotOpen() }
        .onChange(of: persistentDirectory) { _, visible in
            store.hostState.setCatalogVisible((drawerOpen || visible) && scenePhase == .active)
        }
        .onChange(of: facts.pairings) { _, pairings in
            overlay.dismissMenu()
            if pairings.isEmpty && stageOverlayMounted {
                stageOverlayVisible = false
                stageOverlayMounted = false
            }
        }
        .onChange(of: botPage) { _, next in
            guard navigation.pages.isEmpty, displayedRoot == .bot else { return }
            let chatting = next != .workbench && isEmbeddedBotSelection
            store.setFeedbackPage(downloads: false, chat: chatting)
            store.setHistoryWindowVisible(scenePhase == .active && chatting)
        }
        .onChange(of: navigation.pages) { _, pages in
            let embeddedBotChat = pages.isEmpty && displayedRoot == .bot && botPage != .workbench && isEmbeddedBotSelection
            store.setFeedbackPage(downloads: pages.last == .downloads, chat: pages.last == .chat || embeddedBotChat)
            store.setHistoryWindowVisible(scenePhase == .active && (pages.last == .chat || embeddedBotChat))
            overlay.dismissMenu()
            // ADR-0049 §6.8：离开启动页不取消启动，成功后也不把用户拉回。
            if !pages.contains(.chat) && !embeddedBotChat {
                store.stopFollowingLaunch()
                if pages.isEmpty && rootTab == .bot, let botRt = activeBotMainRuntime, store.selectedRuntimeId != botRt.runtimeId {
                    store.selectRuntime(botRt.runtimeId)
                }
            }
        }
        .onChange(of: effectiveBotMode, initial: true) { _, botMode in
            if botMode {
                if rootTab != .bot {
                    selectRoot(.bot)
                }
            } else {
                if navigation.pages.contains(.sessions) {
                    navigation.replace(with: [])
                }
                if rootTab == .bot {
                    selectRoot(.chat)
                }
            }
        }
        .onChange(of: drawerOpen) { _, open in
            if open { LiveActivityCoordinator.shared.cancelQueuedOpen() }
            store.hostState.setCatalogQuery(directoryState.networkQuery)
            store.hostState.setCatalogVisible((open || persistentDirectory) && scenePhase == .active)
            overlay.dismissMenu()
        }
        .onChange(of: newSessionOpen) { _, open in
            if open { LiveActivityCoordinator.shared.cancelQueuedOpen() }
        }
        .onChange(of: facts.activationRevision) { _, _ in
            // A recovered native launch may finish before Bot binding. Its ledger
            // still settles, but it must not push a second chat over the Bot root.
            guard !(effectiveBotMode && !facts.capabilitiesKnown) else { return }
            setDrawer(false); newSessionOpen = false
            if facts.runtime != nil && !(rootTab == .bot && isEmbeddedBotSelection) {
                navigation.replace(with: navigation.pages.contains(.sessions) ? [.sessions, .chat] : [.chat])
            }
        }
        .onChange(of: facts.selectedRuntimeId) { old, next in
            if navigation.pages.isEmpty && displayedRoot == .bot {
                let chatting = botPage != .workbench && isEmbeddedBotSelection
                store.setFeedbackPage(downloads: false, chat: chatting)
                store.setHistoryWindowVisible(scenePhase == .active && chatting)
            }
            if old != nil && next == nil && navigation.pages.contains(.chat) { navigation.replace(with: []) }
        }
        .onChange(of: facts.pairing) { old, active in
            if old && !active && facts.error == nil && facts.selectedHost != nil { navigation.replace(with: []) }
        }
    }

    private var rootWithSceneUpdates: some View {
        rootWithNavigationUpdates
        .onOpenURL { url in
            if url.isFileURL { externalImports.openDocument(url) }
            else { LiveActivityCoordinator.shared.receive(url) }
        }
        .onReceive(LiveActivityCoordinator.shared.navigation) { target in
            guard let target else { return }
            LiveActivityCoordinator.shared.navigation.send(nil)
            guard store.pairings.contains(where: { $0.hostId == target.hostId }) else { return }
            if effectiveBotMode {
                store.connect(hostId: target.hostId)
                routeBotOpen(BotWorkspaceOpen(hostId: target.hostId, runtimeId: target.runtimeId))
                selectRoot(.bot)
                navigation.replace(with: [])
            } else {
                rootTab = .chat; displayedRoot = .chat
                navigation.replace(with: target.runtimeId == nil ? [] : [.chat])
            }
        }
        .onReceive(ReplyCompletionNotifications.remoteOpens.publisher) { target in
            guard let target else { return }
            ReplyCompletionNotifications.remoteOpens.consume()
            let pairing = store.pairings.first { $0.hostId == target.hostId }
            let connection = store.connection(for: target.hostId)
            guard let destination = target.destination(currentPairingKey: pairing.map { PushNotificationIdentity.pairingKey($0) },
                sessions: connection?.runtimes.map { ($0.runtimeId, $0.sessionId) } ?? [],
                confirmed: connection?.connection == .secured && connection?.homeRuntimesUpdating == false) else { return }
            LiveActivityCoordinator.shared.cancelQueuedOpen()
            store.connect(hostId: target.hostId)
            if target.openRemoteDesktop {
                if store.canOpenRemoteDesktop {
                    openRemoteDesktop(fromChat: false)
                }
            } else if effectiveBotMode {
                routeBotOpen(BotWorkspaceOpen(hostId: target.hostId, sessionId: target.sessionId))
                selectRoot(.bot)
                navigation.replace(with: [])
            } else {
                rootTab = .chat; displayedRoot = .chat
                switch destination {
                case .home: navigation.replace(with: [])
                case .runtime(let runtimeId):
                    store.selectRuntime(hostId: target.hostId, runtimeId: runtimeId)
                    navigation.replace(with: [.chat])
                }
            }
        }
        .task(id: scenePhase) {
            store.setFeedbackForeground(scenePhase == .active)
            let embeddedBotChat = navigation.pages.isEmpty && displayedRoot == .bot && botPage != .workbench && isEmbeddedBotSelection
            store.setFeedbackPage(downloads: navigation.pages.last == .downloads, chat: navigation.pages.last == .chat || embeddedBotChat)
            store.hostState.setCatalogQuery(directoryState.networkQuery)
            store.hostState.setCatalogVisible((drawerOpen || persistentDirectory) && scenePhase == .active)
            store.setHistoryWindowVisible(scenePhase == .active && (navigation.pages.last == .chat || embeddedBotChat))
            guard scenePhase == .active else { return }
            externalImports.refresh()
            while !Task.isCancelled {
                store.reconcileCatalog()
                store.reconcileHistoryWindow()
                do { try await Task.sleep(nanoseconds: 60_000_000_000) } catch { return }
            }
        }
        .onChange(of: scenePhase) { old, new in
            // OI-08: the Share Extension can only offer Sessions Orbis saw as it left the foreground.
            if old == .active && new != .active { externalImports.saveTargets(store.hosts.flatMap { $0.connection.externalImportChoices() }) }
            if new == .background {
                LiveActivityCoordinator.shared.cancelQueuedOpen()
                store.enterBackgroundGrace()
            }
            if new != .active { store.toolContent.close() }
            if new == .active {
                store.activateForeground()
                if stageOverlayMounted,
                   !stageOverlayVisible,
                   !store.remoteDesktop.hasActiveOrPendingSession {
                    stageOverlayMounted = false
                }
            }
        }
    }

    // Only hold the launch cover while local pairing inventory (Keychain) is
    // still unconfirmed. Network/Host handshake never blocks the main shell.
    private var waitingForStartup: Bool {
        guard startupPending else { return false }
        #if DEBUG
        if hasPreviewOverride { return false }
        #endif
        let destination = resolveAppStartupDestination(
            paired: facts.pairingInventoryConfirmed ? !facts.pairings.isEmpty : nil,
            mode: OrbisAppModePreference.shared.mode, capabilitiesKnown: facts.capabilitiesKnown,
            supportsHostBot: facts.supportsHostBot, botSnapshot: facts.botSnapshot
        )
        switch destination {
        case .loading: return true
        case .pairing: return false
        case .classic: return displayedRoot == .bot || rootTab == .bot
        case .bot: return displayedRoot != .bot || rootTab != .bot
        }
    }

    private var startupCover: some View {
        ZStack {
            OrbisPalette(scheme).base.ignoresSafeArea()
            ProgressView().accessibilityLabel(L10n.tr("正在加载会话…")).accessibilityIdentifier("bot-startup")
            if offerStartupRetry {
                Button(L10n.tr("重试")) {
                    store.retryPairingInventory()
                }.offset(y: 56)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isModal)
        .transition(.identity)
        .task {
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
            offerStartupRetry = true
        }
    }

    var body: some View {
        #if DEBUG
        let _ = ChatUpdateProbe.shared.rendered(.navigation)
        #endif
        let waiting = waitingForStartup
        rootWithSceneUpdates
        .overlay {
            if facts.pairing {
                ZStack {
                    OrbisPalette(scheme).scrim.opacity(0.25).ignoresSafeArea()
                    VStack(spacing: 14) {
                        ProgressView()
                        Text(L10n.tr("正在安全配对…")).font(.orbisBody(.medium))
                    }.orbisModalSurface(radius: OrbisRadius.dialog, padding: 30)
                }.accessibilityAddTraits(.updatesFrequently)
            }
        }
        .orbisBottomSheet(isPresented: $externalImports.isOpen) {
            ExternalImportInboxView(model: externalImports, store: store, onOpenSession: openImportedSession).orbisSheet([.large])
        }
        .background { AppUpdateOverlayBridge(overlay: overlay, suppress: facts.pairing) }
        .orbisOverlayHost(overlay)
        .modifier(OrbisInputModality())
        .allowsHitTesting(!waiting)
        .orbisAccessibilitySubtree(hidden: waiting)
        .overlay { if waiting { startupCover } }
        .onChange(of: waiting, initial: true) { _, waiting in
            if !waiting { startupPending = false }
        }
        #if DEBUG
        .overlay(alignment: .topLeading) { if ChatEntryProbe.enabled { ChatEntryReport() } }
        .overlay(alignment: .bottomLeading) { if PageReturnProbe.enabled { PageReturnReport() } }
        .overlay(alignment: .bottom) { if PageMotionProbe.enabled { PageMotionReport() } }
        .overlay(alignment: .bottomTrailing) { if AccessibilityReachProbe.enabled { AccessibilityReachReport() } }
        #endif
    }

    /// Posture changes update bar visibility within the same tab container.
    private var usesSystemVerticalBar: Bool {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--preview-fold-closed") { return true }
        #endif
        return foldClosed || hasVerticalEdge
    }

    private var hasPreviewOverride: Bool {
        #if DEBUG
        return ProcessInfo.processInfo.arguments.contains { $0.hasPrefix("--preview-") }
        #else
        return false
        #endif
    }

    private var showBotTab: Bool {
        facts.supportsHostBot && facts.botSnapshot?.enabled != false
    }

    private var effectiveBotMode: Bool {
        let allowPreviewBot = ProcessInfo.processInfo.arguments.contains("--preview-host-bot")
        guard allowPreviewBot || !hasPreviewOverride else { return false }
        return resolveEffectiveBotMode(
            storedMode: OrbisAppModePreference.shared.mode.rawValue,
            supportsHostBot: facts.supportsHostBot,
            botSnapshot: facts.botSnapshot,
            capabilitiesKnown: facts.capabilitiesKnown,
            lastConfirmedBotAvailability: facts.lastConfirmedBotAvailability
        )
    }

    private var primaryHomeTab: RootTab {
        effectiveBotMode ? .bot : .chat
    }

    private var visibleRootTabs: [RootTab] {
        effectiveBotMode ? [.bot, .providers, .settings] : [.chat, .providers, .settings]
    }

    private var activeBotMainRuntime: RuntimeSummary? {
        resolveEffectiveBotRuntime(runtimes: store.runtimes, snapshot: facts.botSnapshot)
    }

    private var isEmbeddedBotSelection: Bool {
        if let botRt = activeBotMainRuntime, facts.selectedRuntimeId == botRt.runtimeId {
            return true
        }
        if let rid = facts.selectedRuntimeId, (rid == "orbis-bot" || rid.hasPrefix("orbis-bot:")) {
            return true
        }
        if let rt = store.selectedRuntime, isAnyBotMainRuntime(rt, snapshot: facts.botSnapshot) {
            return true
        }
        return false
    }

    private var rootPages: some View {
        let compactHeight = verticalSizeClass == .compact
        let botBadge = botTabBadgeTone(facts.botSnapshot)
        return VStack(spacing: 0) {
            // FOLD-06: system containers own the shared vertical sidebar on Duo;
            // keep TabView unboxed so UIKit and SwiftUI backgrounds bleed through safe areas.
            TabView(selection: Binding(get: { displayedRoot }, set: { tab in
                if !navigation.pages.isEmpty { navigation.replace(with: []) }
                guard tab != rootTab else { return }
                OrbisHaptics.selectionChanged(); selectRoot(tab)
            })) {
                if !effectiveBotMode {
                    rootContent(.chat) { home }
                }
                if effectiveBotMode {
                    rootContent(.bot) {
                        OrbisBotWorkspaceView(
                            store: store,
                            onHistory: { push(.history) },
                            onDownloads: { if navigation.pages.last != .downloads { push(.downloads) } },
                            onRemoteDesktop: { openRemoteDesktop(fromChat: botPage != .workbench) },
                            onOpenFilePreview: { id in push(.filePreview(id)) },
                            onOpenWorkerItem: { item in openBotWorkerItem(item) },
                            onOpenDirectRuntime: { rt in openRuntime(rt) },
                            onOpenDrawer: effectiveBotMode ? { setDrawer(!drawerOpen) } : nil,
                            showDrawerButton: effectiveBotMode && !persistentDirectory,
                            pageCovered: !navigation.pages.isEmpty, page: $botPage
                        )
                    }
                }
                if !effectiveBotMode {
                    rootContent(.providers) { AgentProvidersView(root: true, onBack: { selectRoot(primaryHomeTab) }) }
                    rootContent(.settings) { ConnectionStatusView(root: true, onBack: { selectRoot(primaryHomeTab) }, onOpenAgent: { selectRoot(.providers) }, onOpenResources: { push(.resources) }, onOpenRemoteDesktop: { openRemoteDesktop(fromChat: false) }) }
                }
            }
            .orbisConfigureVerticalTabBar()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            if !effectiveBotMode && !homeSelecting && !(newSessionOpen && displayedRoot == .chat) && !usesSystemVerticalBar { HStack(spacing: 12) {
                ForEach(visibleRootTabs, id: \.self) { tab in
                    OrbisMotionButton {
                        guard tab != rootTab else { return }
                        OrbisHaptics.selectionChanged()
                        if reduceMotion {
                            selectRoot(tab)
                        } else {
                            withAnimation(InteractionMotion.springKeycap) { selectRoot(tab) }
                        }
                    } label: {
                        VStack(spacing: 2) {
                            RootTabGlyph(tab: tab, selected: rootTab == tab, size: compactHeight ? 20 : 22)
                                .overlay(alignment: .topTrailing) {
                                    if tab == .bot, let botBadge {
                                        Circle()
                                            .fill(botBadge == "warning" ? OrbisPalette(scheme).warning : OrbisPalette(scheme).accent)
                                            .frame(width: 8, height: 8)
                                            .offset(x: 3, y: -2)
                                            .accessibilityIdentifier("root-tab-bot-dot")
                                            .accessibilityHidden(true)
                                    }
                                    if tab == .settings { SettingsTabUpdateBadge() }
                                }
                            Text(tab.title).font(.orbisLabel(rootTab == tab ? .semibold : .regular))
                        }.foregroundStyle(rootTab == tab ? OrbisPalette(scheme).accent : OrbisPalette(scheme).secondary)
                            .frame(maxWidth: .infinity, minHeight: compactHeight ? 48 : 56)
                            .background {
                                if rootTab == tab && !reduceMotion {
                                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                                        .fill(.clear)
                                        .neuSurface(inset: true, radius: 16, intensity: 0.4, concentric: false)
                                        .matchedGeometryEffect(id: "root-tab-recess", in: rootTabRecessNamespace)
                                }
                            }
                    }.buttonStyle(NeuButtonStyle(selected: reduceMotion && rootTab == tab, radius: 16))
                        .accessibilityIdentifier("root-tab-" + tab.rawValue)
                        .accessibilityAddTraits(rootTab == tab ? .isSelected : [])
                }
            }.padding(.horizontal, 20).padding(.top, compactHeight ? 4 : 8).padding(.bottom, compactHeight ? 4 : 12)
                .frame(maxWidth: 720).frame(maxWidth: .infinity)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("root-bottom-navigation")
                .anchorPreference(key: FeedbackBottomAnchorKey.self, value: .bounds) { [.init(scope: .root, bounds: $0)] } }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(OrbisPalette(scheme).base.ignoresSafeArea())
    }

    @ViewBuilder private func pageView(_ page: AppPage) -> some View {
        switch page {
        case .sessions:
            sessionsPage
        case .chat:
            let entry = navigation.entries.last(where: { $0.page == .chat })?.id
            if facts.runtime != nil,
               let chat = ChatView(model: store.chatScreens, onBack: back, onHistory: { push(.history) },
                   onDownloads: { push(.downloads) }, onReturnToNewSession: { openRecoveredSessionDraft(from: entry) },
                   onRemoteDesktop: { openRemoteDesktop(fromChat: true) }) {
                chat
                    .environment(\.openChatFilePreview, { id in push(.filePreview(id)) })
                    .id(facts.target.pageIdentity)
            } else { OrbisEmptyState(symbol: "desktopcomputer", title: L10n.tr("会话已离线")) }
        case .pairing: PairingEntryView(onCancel: back, onCode: store.pair)
        case .status: ConnectionStatusView(onBack: back, onOpenAgent: { push(.providers) }, onOpenResources: { push(.resources) }, onOpenRemoteDesktop: { openRemoteDesktop(fromChat: false) })
        case .resources: ResourceManagerView(onBack: back, onOpenSession: { rid in store.selectRuntime(rid); selectRoot(.chat); navigation.replace(with: [.chat]) })
        case .remoteDesktop:
            let canShowChatMini = facts.runtime != nil || effectiveBotMode
            RemoteDesktopView(
                onBack: {
                    remoteDesktopMiniWindowOpen = false
                    back()
                },
                miniWindowOpen: canShowChatMini ? $remoteDesktopMiniWindowOpen : nil,
                miniWindowContent: canShowChatMini ? {
                    AnyView(Group {
                        if facts.runtime != nil,
                           let chat = ChatView(
                               model: store.chatScreens,
                               onBack: { remoteDesktopMiniWindowOpen = false },
                               onHistory: { remoteDesktopMiniWindowOpen = false; back(); push(.history) },
                               onDownloads: { remoteDesktopMiniWindowOpen = false; back(); push(.downloads) },
                               onReturnToNewSession: {},
                               onRemoteDesktop: nil
                           ) {
                            chat
                                .environment(\.openChatFilePreview, { id in remoteDesktopMiniWindowOpen = false; back(); push(.filePreview(id)) })
                                .id(facts.target.pageIdentity)
                        } else if effectiveBotMode {
                            OrbisBotWorkspaceView(
                                store: store,
                                onHistory: { remoteDesktopMiniWindowOpen = false; back(); push(.history) },
                                onDownloads: { remoteDesktopMiniWindowOpen = false; back(); push(.downloads) },
                                onRemoteDesktop: nil,
                                onOpenFilePreview: { id in remoteDesktopMiniWindowOpen = false; back(); push(.filePreview(id)) },
                                onOpenWorkerItem: { item in remoteDesktopMiniWindowOpen = false; back(); openBotWorkerItem(item) },
                                onOpenDirectRuntime: { rt in remoteDesktopMiniWindowOpen = false; back(); openRuntime(rt) },
                                onOpenDrawer: nil,
                                showDrawerButton: false,
                                pageCovered: false,
                                page: .constant(.chat)
                            )
                        }
                    })
                } : nil
            )
        case .providers: AgentProvidersView(onBack: back)
        case .history: HistoryBranchView(onBack: back)
        case .downloads: DownloadsView(onBack: back, onOpen: { push(.downloadedFile($0)) })
        case .downloadedFile(let id): DownloadedFilePage(task: facts.source.transfers.completedLocalDownload(id), transfers: facts.source.transfers, back: back)
        case .filePreview(let id):
            ChatFilePreviewPage(preview: facts.source.transfers.browserPreview, id: id) {
                if navigation.pages.last == .filePreview(id) { back() }
            }
        }
    }

    private var sessionsPage: some View {
        HomeView(store: store, updates: store.homeUpdates, pageCovered: navigation.pages.last != .sessions,
                 draftOpen: newSessionOpen, draftCwd: newSessionCwd, draftCloseRequest: draftCloseRequest, onDraft: {
            LiveActivityCoordinator.shared.cancelQueuedOpen()
            if newSessionOpen {
                draftCloseRequest += 1
            } else {
                store.stopFollowingLaunch()
                withAnimation(reduceMotion ? nil : .orbisCollapse) { newSessionOpen = true }
            }
        }, onDraftCancelled: { retained in
            withAnimation(reduceMotion ? nil : .orbisCollapse) { newSessionOpen = false }
            if retained { store.presentFeedback(.toast, L10n.tr("草稿已保留"), action: .restoreDraft) }
        }, onDraftSubmitted: { _, origin in
            LiveActivityCoordinator.shared.cancelQueuedOpen()
            if store.selectedRuntime != nil {
                navigation.replace(with: [.sessions, .chat], entrance: .expand(origin)) { newSessionOpen = false }
            } else {
                newSessionOpen = false
            }
        }, onSelection: { _ in }, onBack: back, onDirectory: {}, onSettings: { push(.status) },
                 onDownloads: { if navigation.pages.last != .downloads { push(.downloads) } },
                 onRemoteDesktop: { openRemoteDesktop(fromChat: false) },
                 onOpenRuntime: { hostId, runtime in
                     store.selectHost(hostId)
                     openRuntime(runtime)
                 })
    }

    private func openRemoteDesktop(fromChat: Bool) {
        setDrawer(false)
        if store.supportsDesktopStage || stageOverlayMounted {
            stageOverlayMounted = true
            stageOverlayVisible = true
            return
        }
        let windowBounds = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first(where: { $0.activationState == .foregroundActive })?.windows.first?.bounds
        let inTinySplitPane = (windowBounds.map { $0.width < 460 && $0.height < 520 && UIDevice.current.userInterfaceIdiom == .pad }) ?? false
        remoteDesktopMiniWindowOpen = fromChat && !inTinySplitPane
        if navigation.pages.last != .remoteDesktop {
            push(.remoteDesktop)
        }
    }

    private func rootContent<Content: View>(_ tab: RootTab, @ViewBuilder content: () -> Content) -> some View {
        let active = displayedRoot == tab
        // On real Duo (`hasVerticalEdge == true`), keep the shared vertical sidebar and
        // navigation bar visibility constant across pushes so the system bar and status
        // bar never switch axis or reflow safe areas mid-transition.
        let tabBarVisible = !effectiveBotMode && usesSystemVerticalBar && (hasVerticalEdge || (!homeSelecting && navigation.pages.isEmpty && !drawerOpen))
        let navBarVisible = usesSystemVerticalBar
        // The page host already withdraws a covered root; a tab only narrows that further.
        return NavigationStack {
            content()
                .frame(maxWidth: 720)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(OrbisPalette(scheme).base.ignoresSafeArea())
                .orbisWindowBackdrop(color: resolvedBackdropColor)
                .orbisSystemNavigationBarChrome(visible: navBarVisible)
        }
        .modifier(RootTabVisibility(active: active))
        .opacity(active ? 1 : 0)
        .opacity(rootOpacity).offset(x: rootOffset)
        .allowsHitTesting(active && rootOpacity == 1)
        .orbisAccessibilitySubtree(hidden: !active)
        .tabItem { Label(tab.title, systemImage: tab.symbol) }
        .tag(tab)
        .orbisSystemTabBarVisible(tabBarVisible)
    }

    private func switchRoot(_ next: RootTab) {
        overlay.dismissMenu(); setDrawer(false)
        rootTransition += 1
        let token = rootTransition
        if startupPending || reduceMotion || usesSystemVerticalBar { displayedRoot = next; rootOpacity = 1; rootOffset = 0; return }
        withAnimation(.timingCurve(0.4, 0, 1, 1, duration: 0.09)) { rootOpacity = 0 }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.09) {
            guard token == rootTransition else { return }
            let order = RootTab.allCases
            let direction = (order.firstIndex(of: next) ?? 0) - (order.firstIndex(of: displayedRoot) ?? 0)
            displayedRoot = next; rootOffset = CGFloat(direction.signum() * CloudFeedback.pageShift)
            withAnimation(.timingCurve(0, 0, 0.2, 1, duration: 0.21)) { rootOpacity = 1; rootOffset = 0 }
        }
    }

    private func selectRoot(_ tab: RootTab) {
        LiveActivityCoordinator.shared.cancelQueuedOpen()
        if rootTab == .bot && tab != .bot && isEmbeddedBotSelection {
            store.clearRuntimeSelection()
        }
        if tab == .bot, let botRt = activeBotMainRuntime, store.selectedRuntimeId != botRt.runtimeId {
            store.selectRuntime(botRt.runtimeId)
        }
        rootTab = tab
        store.setHistoryWindowVisible(scenePhase == .active && (navigation.pages.last == .chat || (navigation.pages.isEmpty && tab == .bot && botPage != .workbench && isEmbeddedBotSelection)))
    }

    private func routeBotOpen(_ target: BotWorkspaceOpen) {
        botPage = .chat
        pendingBotOpen = target
        resolveBotOpen()
    }

    private func resolveBotOpen() {
        guard let page = pendingBotOpen?.page(host: facts.selectedHostId, snapshot: facts.botSnapshot) else { return }
        botPage = page
        pendingBotOpen = nil
    }

    private func openBotWorkerItem(_ item: BotDispatchItemUi) {
        switch store.workbenchTarget(runtimeId: item.runtimeId, sessionId: item.sessionId) {
        case .live(let runtime):
            openRuntime(runtime)
        case .saved(let sid):
            LiveActivityCoordinator.shared.cancelQueuedOpen()
            if let existing = store.sessions.first(where: { $0.sessionId == sid }) {
                if store.connection == .secured {
                    store.activate(existing)
                } else if openCachedSession(existing) {
                    navigation.replace(with: [.chat])
                }
            } else if store.connection == .secured {
                let synthetic = SessionSummary(sessionId: sid, name: item.title, cwd: item.cwd, createdAt: item.createdAt, modifiedAt: item.updatedAt, messageCount: 0, agentKind: item.agentKind, hostname: nil)
                store.activate(synthetic)
            }
        case nil:
            return
        }
    }

    private var home: some View {
        HomeView(store: store, updates: store.homeUpdates, pageCovered: !navigation.pages.isEmpty,
                 draftOpen: newSessionOpen, draftCwd: newSessionCwd, draftCloseRequest: draftCloseRequest, onDraft: {
            LiveActivityCoordinator.shared.cancelQueuedOpen()
            if !navigation.pages.isEmpty {
                navigation.replace(with: [])
                selectRoot(.chat)
                store.stopFollowingLaunch()
                withAnimation(reduceMotion ? nil : .orbisCollapse) { newSessionOpen = true }
            } else if newSessionOpen {
                draftCloseRequest += 1
            } else {
                store.stopFollowingLaunch()
                withAnimation(reduceMotion ? nil : .orbisCollapse) { newSessionOpen = true }
            }
        }, onDraftCancelled: { retained in
            withAnimation(reduceMotion ? nil : .orbisCollapse) { newSessionOpen = false }
            if retained { store.presentFeedback(.toast, L10n.tr("草稿已保留"), action: .restoreDraft) }
        }, onDraftSubmitted: { launch, origin in
            LiveActivityCoordinator.shared.cancelQueuedOpen()
            // The card stays in the live home until the growing page has covered it, so the
            // list outside the rectangle does not move while the page expands (S35 / M27).
            if store.selectedRuntime != nil {
                #if DEBUG
                ChatSchedulingTrace.pageOpenRequested(target: "new-session")
                #endif
                navigation.replace(with: [.chat], entrance: .expand(origin)) { newSessionOpen = false }
            } else {
                newSessionOpen = false
            }
        }, onSelection: { homeSelecting = $0 },
                 onDirectory: { if navigation.pages.isEmpty { setDrawer(true) } else { setDrawer(!drawerOpen) } },
                 onSettings: { selectRoot(.settings) },
                 onDownloads: { if navigation.pages.last != .downloads { push(.downloads) } },
                 onRemoteDesktop: { openRemoteDesktop(fromChat: false) },
                 onOpenRuntime: { hostId, runtime in
                     store.selectHost(hostId)
                     openRuntime(runtime)
                 }).equatable()
    }

    @ViewBuilder private var drawer: some View {
        if effectiveBotMode {
            OrbisBotDrawerView(
                store: store,
                persistent: persistentDirectory,
                onClose: { setDrawer(false) },
                onSelectBot: { botId in
                    store.selectHostBot(botId)
                    setDrawer(false)
                },
                onAddHost: { setDrawer(false); push(.pairing) },
                onUnpair: { confirmUnpair($0) },
                onOpenRuntime: { rt in setDrawer(false); openRuntime(rt) },
                onOpenSessions: { setDrawer(false); push(.sessions) },
                onOpenProviders: { setDrawer(false); push(.providers) },
                onOpenSettings: { setDrawer(false); push(.status) },
                onOpenRemoteDesktop: { openRemoteDesktop(fromChat: false) }
            )
        } else {
            SessionDrawerView(store: store, updates: store.directoryUpdates, renderedState: directoryState, state: $directoryState, onClose: { setDrawer(false) },
                              onOpenSession: { session in
                                  if session.archived != true, let runtime = store.runtimes.first(where: { $0.directorySessionId == session.sessionId }) { openRuntime(runtime) }
                                  else if store.connection == .secured, session.sessionId.hasPrefix("codex-history:"),
                                          !store.activeConnection.cachedSessionIds.contains(session.sessionId), session.archived != true {
                                      let modes = store.activeConnection.codexResumeModes(session)
                                      if modes.count == 1 { store.activate(session, codexLaunchMode: modes[0]); setDrawer(false) }
                                      else if !modes.isEmpty {
                                          overlay.showDialog(L10n.tr("启动方式"), actions: modes.map { mode in
                                              OrbisDialogAction(title: mode.title) { store.activate(session, codexLaunchMode: mode); setDrawer(false) }
                                          } + [OrbisDialogAction(title: L10n.tr("返回"), role: .cancel)])
                                      } else if openCachedSession(session) { setDrawer(false); navigation.replace(with: [.chat]) }
                                  }
                                  else if openCachedSession(session) { setDrawer(false); navigation.replace(with: [.chat]) }
                                  else {
                                      overlay.showDialog(L10n.tr("本机尚无缓存"), actions: [OrbisDialogAction(title: L10n.tr("返回"), role: .cancel)] + (store.connection == .secured ? [OrbisDialogAction(title: L10n.tr("在电脑继续会话")) { store.activate(session) }] : []))
                                  }
                              },
                              onOpenHistory: { session in
                                  if openCachedSession(session) { setDrawer(false); navigation.replace(with: [.chat]) }
                              },
                              onNewSession: { cwd in
                                  navigation.replace(with: [])
                                  newSessionCwd = cwd; setDrawer(false); selectRoot(.chat)
                                  store.stopFollowingLaunch()
                                  withAnimation(reduceMotion ? nil : .orbisCollapse) { newSessionOpen = true }
                              }, onAddHost: { setDrawer(false); push(.pairing) },
                              onProviders: { selectRoot(.providers); navigation.replace(with: []); setDrawer(false) },
                              onUnpair: { confirmUnpair($0) }).equatable()
        }
    }

    private func openRecoveredSessionDraft(from entry: UUID?) {
        guard let entry, navigation.entries.last?.id == entry, navigation.motion.phase == .idle else { return }
        LiveActivityCoordinator.shared.cancelQueuedOpen()
        navigation.replace(with: [])
        selectRoot(.chat)
        newSessionCwd = nil
        store.stopFollowingLaunch()
        withAnimation(reduceMotion ? nil : .orbisCollapse) { newSessionOpen = true }
    }
    /// A page's own back control runs the same slide as a released swipe and reveals the same source.
    private func back() { LiveActivityCoordinator.shared.cancelQueuedOpen(); navigation.requestBack() }
    private func push(_ page: AppPage) { LiveActivityCoordinator.shared.cancelQueuedOpen(); navigation.push(page) }
    private func setDrawer(_ open: Bool) {
        if open { LiveActivityCoordinator.shared.cancelQueuedOpen() }
        withAnimation(reduceMotion ? nil : .orbisDrag) { drawerOpen = open }
    }
    private func confirmUnpair(_ host: HostPairing?) {
        guard let host else { return }
        overlay.showDialog(L10n.tr("取消配对这台电脑？"), message: L10n.tr("将移除本机配对与草稿"), actions: [
            OrbisDialogAction(title: L10n.tr("返回"), role: .cancel),
            OrbisDialogAction(title: L10n.tr("取消配对 {0}", host.hostName), role: .destructive) {
                store.unpair(hostId: host.hostId); navigation.replace(with: []); setDrawer(false)
            }
        ])
    }
    private func openRuntime(_ runtime: RuntimeSummary) {
        LiveActivityCoordinator.shared.cancelQueuedOpen()
        #if DEBUG
        ChatSchedulingTrace.pageOpenRequested(target: runtime.runtimeId)
        #endif
        store.selectRuntime(runtime.runtimeId); setDrawer(false)
        navigation.replace(with: navigation.pages.contains(.sessions) ? [.sessions, .chat] : [.chat])
    }
    /// OI-08: after a confirmed import the user can continue in that exact Session; nothing else is selected for them.
    private func openImportedSession(_ target: ExternalImportTarget) {
        guard let runtime = store.connection(for: target.hostId)?.runtimes.first(where: { $0.sessionId == target.sessionId }) else { return }
        LiveActivityCoordinator.shared.cancelQueuedOpen()
        rootTab = .chat; displayedRoot = .chat
        store.selectRuntime(hostId: target.hostId, runtimeId: runtime.runtimeId)
        setDrawer(false); navigation.replace(with: [.chat])
    }
    private func openCachedSession(_ session: SessionSummary) -> Bool {
        LiveActivityCoordinator.shared.cancelQueuedOpen()
        #if DEBUG
        ChatSchedulingTrace.pageOpenRequested(target: session.sessionId)
        #endif
        return store.openCachedSession(session)
    }
}

/// A root tab animates only while it is the displayed tab of a root the page host shows.
private struct RootTabVisibility: ViewModifier {
    @Environment(\.orbisVisible) private var shown
    let active: Bool
    func body(content: Content) -> some View { content.environment(\.orbisVisible, shown && active) }
}

/// 会话目录抽屉。关闭时在主页左侧（左 40% 宽度内）起手向右横拖即把抽屉拉出；打开时在抽屉
/// 或遮罩上向左拖动即推回。拖动过程中抽屉与遮罩跟随手指，松手按位置与速度吸附到打开或关闭。
/// 拉出手势挂在页面内容上与之同时识别，并按第一段位移锁定方向，竖向滚动主页时不会带出抽屉。
private struct FoldReadingKey: EnvironmentKey { static let defaultValue = false }
private struct OpenSessionDirectoryKey: EnvironmentKey { static let defaultValue: () -> Void = {} }
extension EnvironmentValues {
    var orbisFoldReading: Bool {
        get { self[FoldReadingKey.self] }
        set { self[FoldReadingKey.self] = newValue }
    }
    var orbisOpenSessionDirectory: () -> Void {
        get { self[OpenSessionDirectoryKey.self] }
        set { self[OpenSessionDirectoryKey.self] = newValue }
    }
}

private struct FoldHingeObserver: ViewModifier {
    @Binding var partiallyOpen: Bool
    @Binding var hasHinge: Bool
    var onClosedChange: (Bool) -> Void = { _ in }
    func body(content: Content) -> some View {
        #if compiler(>=6.4)
        if #available(iOS 27.1, *) {
            content.onHingeChange { _, context in
                hasHinge = hasHinge || context.hinge != nil
                partiallyOpen = context.hinge?.status == .partiallyOpen
                onClosedChange(context.hinge?.status == .closed)
            }
        } else { content }
        #else
        content
        #endif
    }
}

private struct VerticalBarObserver: ViewModifier {
    @Binding var hasVerticalEdge: Bool
    func body(content: Content) -> some View {
        #if compiler(>=6.4)
        if #available(iOS 27.1, *) {
            content.modifier(VerticalBarEdgeReader(hasVerticalEdge: $hasVerticalEdge))
        } else { content }
        #else
        content
        #endif
    }
}

#if compiler(>=6.4)
@available(iOS 27.1, *)
private struct VerticalBarEdgeReader: ViewModifier {
    @Environment(\.toolbarVerticalEdge) private var edge
    @Binding var hasVerticalEdge: Bool
    func body(content: Content) -> some View {
        content.onChange(of: edge != nil, initial: true) { _, active in
            if hasVerticalEdge != active { hasVerticalEdge = active }
        }
    }
}
#endif

private struct SessionDrawerModifier<Drawer: View>: ViewModifier {
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var visualStyle
    @Environment(\.orbisReduceMotion) private var reduceMotion
    @Binding var isOpen: Bool
    let hasHost: Bool
    let edgeSwipeEnabled: Bool
    var recessContent: Bool = false
    var onPersistentChange: (Bool) -> Void = { _ in }
    var onClosedChange: (Bool) -> Void = { _ in }
    @ViewBuilder let drawer: Drawer
    /// 拖动中抽屉相对完全打开位置的水平偏移，范围 [-width, 0]；nil 表示没有在拖动。
    @State private var offset: CGFloat?
    /// 按第一段位移锁定方向：true 横向带动抽屉，false 交给滚动等其他手势。
    @State private var horizontalDrag: Bool?
    /// 横拖抽屉期间停用手指下的按钮：从会话卡片或目录行上起手拖动时，松手不能再触发它们。
    @State private var suppressTaps = false
    @State private var partiallyOpen = false
    @State private var hasHinge = false

    private var isPartiallyOpen: Bool {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--preview-fold-reading") ||
            ProcessInfo.processInfo.arguments.contains("--preview-partially-open") { return true }
        #endif
        return partiallyOpen
    }

    func body(content: Content) -> some View {
        GeometryReader { geometry in
            let layout = SessionShellGeometry(size: geometry.size, divisionFrame: drawerDivision(geometry),
                hasHost: hasHost, compactHeight: verticalSizeClass == .compact,
                partiallyOpen: isPartiallyOpen, hasHinge: hasHinge)
            let width = min(320, geometry.size.width * 0.85)
            ordinaryContent(content, layout: layout, containerWidth: geometry.size.width, drawerWidth: width)
                .overlay { drawerOverlay(persistent: layout.showsDirectory, width: width, containerWidth: geometry.size.width) }
                .onChange(of: layout.showsDirectory, initial: true) { old, next in
                    if !old && next {
                        isOpen = false
                        offset = nil
                        horizontalDrag = nil
                        suppressTaps = false
                    }
                    onPersistentChange(next)
                }
        }
        // FOLD-04: the shell owns the base behind centered panes, hinge gaps and
        // outer safe areas; pane-local backgrounds leave these regions transparent.
        .background(OrbisPalette(scheme).base.ignoresSafeArea())
        .modifier(FoldHingeObserver(partiallyOpen: $partiallyOpen, hasHinge: $hasHinge, onClosedChange: onClosedChange))
    }

    private func drawerOverlay(persistent: Bool, width: CGFloat, containerWidth: CGFloat) -> some View {
        let visible = !persistent && (isOpen || offset != nil)
        let progress = visible ? max(0, min(1, 1 + (offset ?? 0) / width)) : 0
        return ZStack(alignment: .leading) {
            if visible {
                OrbisPalette(scheme).scrim.opacity(0.34 * progress).ignoresSafeArea()
                    .allowsHitTesting(false).accessibilityHidden(true)
                    .transition(.opacity)
                // The close target occupies only the exposed scrim. A full-window
                // accessibility button would cover the drawer's own hit targets.
                HStack(spacing: 0) {
                    Color.clear.frame(width: max(0, width + (offset ?? 0))).allowsHitTesting(false)
                    Button(action: close) { Color.clear.contentShape(Rectangle()) }
                        .buttonStyle(.plain).accessibilityLabel(L10n.tr("关闭会话目录"))
                }.ignoresSafeArea()
                drawer
                    .disabled(suppressTaps)
                    .frame(width: width)
                    .frame(maxHeight: .infinity)
                    .orbisNested()
                    .background {
                        // The panel owns the material; its contents use flat tonal layers.
                        // Extend only the shell into safe areas, keeping controls in place.
                        Color.clear
                            .orbisModalSurface(radius: OrbisRadius.card)
                            .ignoresSafeArea()
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                    .overlay(alignment: .trailing) { PorcelainSeam(distance: width * progress, trailing: true) }
                    .offset(x: offset ?? 0)
                    .transition(.move(edge: .leading))
                    .accessibilityElement(children: .contain)
            }
            // 紧贴屏幕左缘起手时，挂在内容上的同时手势会被系统边缘手势拦下，这里单独接住。
            // 拉出过程中这条窄带必须一直存在，否则手势会随视图移除而被取消。
            if edgeSwipeEnabled && !isOpen && !persistent {
                Color.clear.frame(width: 20).frame(maxHeight: .infinity)
                    .contentShape(Rectangle())
                    .gesture(openGesture(containerWidth: containerWidth, width: width))
                    .accessibilityHidden(true)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(visible ? [.isModal] : [])
        .accessibilityHidden(!visible)
        .simultaneousGesture(isOpen && !persistent ? closeGesture(width: width) : nil)
    }

    // FOLD-08: the directory slot and the original page keep their structural
    // identities. Both get explicit widths before the expanded frame is drawn.
    private func ordinaryContent(_ content: Content, layout: SessionShellGeometry,
                                 containerWidth: CGFloat, drawerWidth: CGFloat) -> some View {
        let visible = !layout.showsDirectory && (isOpen || offset != nil)
        let progress: CGFloat = (recessContent && !reduceMotion && visible)
            ? max(0, min(1, 1 + (offset ?? 0) / max(1, drawerWidth)))
            : 0
        return HStack(spacing: 0) {
            ZStack {
                if layout.showsDirectory {
                    directoryPanel(width: min(320, layout.directory.width))
                        .frame(width: layout.directory.width)
                }
            }
            .frame(width: layout.showsDirectory ? layout.content.minX : 0, alignment: .leading)
            .frame(maxHeight: .infinity)
            .background {
                if layout.showsDirectory {
                    OrbisPalette(scheme).base.ignoresSafeArea(edges: [.top, .bottom, .leading])
                }
            }
            content.disabled(suppressTaps)
                .environment(\.orbisFoldReading, layout.reading)
                .environment(\.orbisOpenSessionDirectory, {
                    withAnimation(reduceMotion ? nil : .orbisDrag) { isOpen = true }
                })
                .simultaneousGesture(edgeSwipeEnabled && !isOpen && !layout.showsDirectory
                    ? openGesture(containerWidth: containerWidth, width: drawerWidth) : nil)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .clipShape(RoundedRectangle(cornerRadius: 24 * progress, style: .continuous))
                .scaleEffect(1 - 0.055 * progress)
                .offset(x: 18 * progress)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private func drawerDivision(_ geometry: GeometryProxy) -> CGRect? {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--preview-fold-reading") {
            return CGRect(x: 0, y: 420, width: geometry.size.width, height: 1)
        }
        #endif
        #if compiler(>=6.4)
        if #available(iOS 27.1, *) {
            return geometry.reservedRegions(kind: .division, options: .includeInactive).first?.frame
        }
        #endif
        return nil
    }

    private func directoryPanel(width: CGFloat) -> some View {
        drawer.frame(width: width).frame(maxHeight: .infinity)
            .orbisNested().background(OrbisPalette(scheme).base.ignoresSafeArea(edges: [.top, .bottom, .leading]))
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("persistent-session-directory")
    }

    private func openGesture(containerWidth: CGFloat, width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 12, coordinateSpace: .global)
            .onChanged { value in
                if horizontalDrag == nil {
                    horizontalDrag = value.startLocation.x < containerWidth * 0.4 &&
                        value.translation.width > abs(value.translation.height) * 1.5
                }
                guard horizontalDrag == true else { return }
                suppressTaps = true
                offset = min(0, max(-width, value.translation.width - width))
            }
            .onEnded { value in
                let horizontal = horizontalDrag == true
                horizontalDrag = nil
                guard horizontal else { return }
                releaseTaps()
                settle(open: value.predictedEndTranslation.width > width / 2, width: width)
            }
    }

    private func closeGesture(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 12, coordinateSpace: .global)
            .onChanged { value in
                if horizontalDrag == nil {
                    horizontalDrag = abs(value.translation.width) > abs(value.translation.height)
                }
                guard horizontalDrag == true else { return }
                suppressTaps = true
                offset = min(0, max(-width, value.translation.width))
            }
            .onEnded { value in
                let horizontal = horizontalDrag == true
                horizontalDrag = nil
                guard horizontal else { return }
                releaseTaps()
                settle(open: value.predictedEndTranslation.width > -width / 2, width: width)
            }
    }

    /// 等同一次松手里按钮的动作判定过去，再恢复按钮。
    private func releaseTaps() {
        DispatchQueue.main.async { suppressTaps = false }
    }

    private func settle(open: Bool, width: CGFloat) {
        let animation: Animation? = reduceMotion ? nil : .orbisDrag
        if open {
            withAnimation(animation) { isOpen = true; offset = nil }
        } else if offset == nil {
            withAnimation(animation) { isOpen = false }
        } else {
            // 先把抽屉滑到屏幕外，再移除，避免移除转场从完全打开的位置重新开始。
            withAnimation(animation) { offset = -width } completion: {
                isOpen = false; offset = nil
            }
        }
    }

    private func close() {
        withAnimation(reduceMotion ? nil : .orbisDrag) { isOpen = false; offset = nil }
    }
}


struct HomeView: View, Equatable {
    let store: OrbisStore
    @ObservedObject var updates: ScreenPublication
    var pageCovered = false
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.store === rhs.store && lhs.draftOpen == rhs.draftOpen && lhs.draftCwd == rhs.draftCwd &&
            lhs.draftCloseRequest == rhs.draftCloseRequest && lhs.pageCovered == rhs.pageCovered &&
            (lhs.onBack == nil) == (rhs.onBack == nil) &&
            (lhs.onRemoteDesktop == nil) == (rhs.onRemoteDesktop == nil)
    }

    @EnvironmentObject private var overlay: OrbisOverlay
    @Environment(\.orbisReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var visualStyle
    @Environment(\.orbisSystemVerticalBar) private var systemVerticalBar
    @Environment(\.orbisSystemRootActions) private var systemRootActions
    @Environment(\.orbisPersistentDirectory) private var persistentDirectory
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @State private var selectedRuntimeIds: Set<String> = []
    @State private var selectionAnchor: CGRect?
    @State private var swipeTranslations: [String: CGFloat] = [:]
    private struct ExitingCard {
        let card: HomeRuntimeCard
        let index: Int
        let token = UUID()
    }
    @State private var exitingCards: [String: ExitingCard] = [:]
    @State private var armedCloseRuntimeIds: Set<String> = []
    @State private var swipingRuntimeIds: Set<String> = []
    @State private var runtimeCardFrames: [String: CGRect] = [:]
    @State private var homeListGeometry = HomeListGeometry()
    @State private var cloudPull = OrbisCloudPull()
    private struct CloseSwipeTarget {
        let hostId: String
        let card: HomeRuntimeCard
    }
    @State private var closeSwipeTarget: CloseSwipeTarget?
    @State private var closeSwipeDirectionDecided = false
    @GestureState private var closeSwipeActive = false
    var draftOpen = false
    var draftCwd: String? = nil
    var draftCloseRequest = 0
    var onDraft: () -> Void = {}
    var onDraftCancelled: (Bool) -> Void = { _ in }
    var onDraftSubmitted: (HostConnection.LaunchState, CGRect) -> Void = { _, _ in }
    var onSelection: (Bool) -> Void = { _ in }
    var onBack: (() -> Void)? = nil
    let onDirectory: () -> Void
    let onSettings: () -> Void
    let onDownloads: () -> Void
    var onRemoteDesktop: (() -> Void)? = nil
    let onOpenRuntime: (String, RuntimeSummary) -> Void

    // Only gesture hit testing reads the moving origin. Updating it must not invalidate
    // every card on each native scroll frame; card frames stay in content coordinates.
    private final class HomeListGeometry {
        var contentOrigin: CGPoint = .zero
    }

    private var homeHeader: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: visualStyle) ?? .mist)
        let hasRemoteDesktop = store.canOpenRemoteDesktop && onRemoteDesktop != nil
        let actionDiscSize: CGFloat = hasRemoteDesktop ? 38 : 40
        let actionHitWidth: CGFloat? = hasRemoteDesktop ? 44 : nil
        return OrbisHeader(spacing: 6) {
            if let onBack {
                OrbisIconButton(symbol: selecting ? "xmark" : "arrow.left",
                                label: selecting ? L10n.tr("退出多选") : L10n.tr("返回"), morphFrom: "arrow.left") {
                    if selecting { selectedRuntimeIds = [] } else { onBack() }
                }
            } else {
                OrbisIconButton(symbol: selecting ? "xmark" : "line.3.horizontal",
                                label: selecting ? L10n.tr("退出多选") : L10n.tr("打开会话目录"), morphFrom: "line.3.horizontal") {
                    if selecting { selectedRuntimeIds = [] } else { onDirectory() }
                }
            }
        } title: {
            if selecting {
                OrbisMotionText(L10n.tr("已选择 {0} 项", selectedRuntimeIds.count)).font(.orbisTitle())
            } else if onBack != nil {
                Text(L10n.tr("普通会话")).font(.orbisTitle())
                    .foregroundStyle(palette.text)
            } else {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 0) {
                        Text("Orbis").font(.orbisTitle())
                            .foregroundStyle(palette.text)
                            .shadow(color: palette.light, radius: 0, x: 1, y: 1)
                            .layoutPriority(1)
                        Color.clear.frame(maxWidth: 93).frame(height: 0)
                            .overlay {
                                OrbisCloudFinial(pull: cloudPull)
                                    .frame(height: 30)
                                    .offset(y: -2)
                                    .padding(.leading, 6)
                            }
                    }
                    Text("Nothing But the Remote")
                        .font(.orbisCaption(.medium))
                        .tracking(0.2)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                        .allowsTightening(true)
                        .minimumScaleFactor(0.68)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        } trailing: {
            OrbisSelectionToolbar(selecting: selecting) { progress in
                HStack(spacing: 0) {
                    ExternalImportInboxButton(size: actionDiscSize, targetWidth: actionHitWidth)
                    if store.canOpenRemoteDesktop, let onRemoteDesktop {
                        OrbisRemoteDesktopIconButton(
                            label: L10n.tr("远程桌面"),
                            size: actionDiscSize,
                            targetWidth: actionHitWidth,
                            action: onRemoteDesktop
                        )
                        .offset(x: 24 * progress)
                        .accessibilityIdentifier("home-remote-desktop")
                    }
                    OrbisIconButton(
                        symbol: "arrow.down.to.line",
                        label: L10n.tr("下载"),
                        size: actionDiscSize,
                        targetWidth: actionHitWidth,
                        action: onDownloads
                    )
                    .offset(x: 24 * progress)
                    .accessibilityIdentifier("home-downloads")
                    OrbisIconButton(
                        symbol: draftOpen ? "xmark" : "plus",
                        label: draftOpen ? L10n.tr("收起新会话") : L10n.tr("新建会话"),
                        size: actionDiscSize,
                        targetWidth: actionHitWidth,
                        morphFrom: "plus",
                        action: onDraft
                    )
                    .offset(x: -24 * progress)
                    .accessibilityIdentifier("home-new-session")
                }
            } selected: {
                Button(L10n.tr("关闭")) { closeSelectedRuntimes() }
                    .font(.orbisLabel(.semibold)).foregroundStyle(palette.error)
                    .buttonStyle(NeuButtonStyle(padding: 12))
                    .accessibilityLabel(L10n.tr("关闭选中会话")).disabled(store.connection != .secured)
            }
        }
    }

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: visualStyle) ?? .mist)
        VStack(spacing: 0) {
            if !systemVerticalBar {
                homeHeader
            }
            if !(draftOpen && verticalSizeClass == .compact) {
                // One fixed row: which computer this page shows, how it is connected and, once the
                // list is published, whether it is still syncing. Retry joins the row without moving the cards.
                // The capsule only reports state; settings open from the gear (ADR-0046 §5).
                HStack(spacing: 10) {
                    hostSwitcher
                    Spacer(minLength: 8)
                    ConnectionPill(connection: store.connection, path: store.activePath, sync: backgroundSync)
                        .accessibilityIdentifier("home-connection-pill")
                    if case .failed(let error) = backgroundSync {
                        OrbisIconButton(symbol: "arrow.clockwise", label: retryLabel, tint: palette.error,
                                        compact: true, action: store.refresh)
                            .accessibilityHint(error)
                    }
                }.frame(height: 48).padding(.horizontal, 20).padding(.bottom, 2)
            }
            homeSessionList
                .cloudScroll(cloudPull)
                .orbisCloudRhythm(.sessions, pull: selecting ? nil : cloudPull, quiet: selecting)
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(palette.base.ignoresSafeArea())
            .modifier(HomeSystemToolbarModifier(
                enabled: systemVerticalBar,
                showActions: systemRootActions,
                selecting: selecting,
                selectedCount: selectedRuntimeIds.count,
                persistentDirectory: persistentDirectory,
                draftOpen: draftOpen,
                canCloseSelected: store.connection == .secured,
                palette: palette,
                onBack: onBack,
                onExitSelection: { selectedRuntimeIds = [] },
                onDirectory: onDirectory,
                onDownloads: onDownloads,
                onRemoteDesktop: store.canOpenRemoteDesktop ? onRemoteDesktop : nil,
                onDraft: onDraft,
                onCloseSelected: closeSelectedRuntimes
            ))
            .onChange(of: store.selectedHostId) { _, _ in
                selectedRuntimeIds = []
                exitingCards = [:]
                resetCloseSwipes()
            }
            .onChange(of: selecting) { _, active in onSelection(active); if active { resetCloseSwipes() } }
            .onChange(of: closeSwipeActive) { _, active in
                // Opening the directory can cancel this simultaneous gesture without onEnded.
                if !active && closeSwipeDirectionDecided {
                    withAnimation(reduceMotion ? .easeOut(duration: 0.12) : .spring(response: 0.28, dampingFraction: 0.82)) {
                        resetCloseSwipes()
                    }
                }
            }
            .onChange(of: selectableRuntimeIds) { _, ids in
                selectedRuntimeIds.formIntersection(ids)
                if let active = closeSwipeTarget, !ids.contains(active.card.id) { resetCloseSwipes() }
            }
            .onChange(of: closableRuntimeIds) { _, ids in
                armedCloseRuntimeIds.formIntersection(ids)
            }
            .onChange(of: pageCovered) { _, covered in
                if covered { selectedRuntimeIds = []; exitingCards = [:]; resetCloseSwipes(); onSelection(false) }
            }
            .onChange(of: currentHost?.homeCards.map(\.id) ?? []) { _, ids in
                for id in ids where exitingCards[id] != nil || (swipeTranslations[id] ?? 0) < 0 {
                    // A rejected/expired close is authoritative: cancel the departure and restore this key.
                    guard currentHost?.connection.closingRuntimeIds.contains(id) != true, !swipingRuntimeIds.contains(id) else { continue }
                    exitingCards[id] = nil
                    withAnimation(reduceMotion ? nil : .orbisDrag) { swipeTranslations[id] = 0 }
                }
            }
            .onDisappear { selectedRuntimeIds = []; exitingCards = [:]; resetCloseSwipes(); onSelection(false) }
    }

    private var homeSessionList: some View {
        // Only the current computer's sessions: several paired computers never share one list (ADR-0030 修订).
        ScrollViewReader { proxy in ScrollView {
            LazyVStack(spacing: 12) {
                if let host = currentHost {
                    if draftOpen {
                        SessionDraftView(owner: store.activeConnection, presetCwd: draftCwd, closeRequest: draftCloseRequest, onSubmitted: onDraftSubmitted, onCancel: onDraftCancelled)
                            .id(store.selectedHostId).id("home-draft").transition(.opacity.combined(with: .offset(y: 4)))
                    }
                    ForEach(presentedCards(host)) { card in
                        // ADR-0049 §5：提交关闭后卡片沿滑动方向退场；电脑拒绝时再回到原位置。
                        runtimeCard(card, host: host)
                            .transition(.opacity)
                            .allowsHitTesting(exitingCards[card.id] == nil && !draftOpen)
                            .opacity(draftOpen ? 0.4 : 1)
                            .accessibilityHidden(exitingCards[card.id] != nil)
                    }
                    if host.connection.homeRuntimesLoading {
                        firstLoadStatus(host.connection.preparedHomeSync)
                    } else if presentedCards(host).isEmpty {
                        OrbisEmptyState(symbol: "desktopcomputer", title: L10n.tr("暂无在线会话"))
                            .frame(minHeight: 180).accessibilityIdentifier("home-session-empty")
                        if store.canOpenRemoteDesktop, let onRemoteDesktop {
                            Button(action: onRemoteDesktop) {
                                HStack(spacing: 8) {
                                    OrbisRemoteDesktopGlyph(size: 18)
                                    OrbisMotionText(L10n.tr("远程桌面"))
                                }
                                .font(.orbisBody(.semibold))
                                .foregroundStyle(OrbisPalette(scheme).accent)
                                .frame(maxWidth: .infinity, minHeight: 56)
                                .padding(.horizontal, 16)
                            }
                            .buttonStyle(NeuButtonStyle())
                            .accessibilityIdentifier("home-empty-remote-desktop")
                        }
                        if onBack == nil {
                            OrbisActionButton(title: L10n.tr("查看会话目录"), symbol: "folder", action: onDirectory)
                        }
                    }
                }
            }.padding(.horizontal, 20).padding(.top, 12).padding(.bottom, 28)
                .background(HomePullRefresh(identity: store.selectedHostId, enabled: !selecting,
                                            tint: UIColor(OrbisPalette(scheme).secondary),
                                            refresh: store.refresh))
                .coordinateSpace(name: "home-session-content")
                .onGeometryChange(for: CGFloat.self) {
                    min(1.3, max(0, $0.frame(in: .scrollView).minY / HomePullRefreshGesture.threshold))
                } action: { cloudPull.fraction = $0 }
                .onGeometryChange(for: CGPoint.self) { $0.frame(in: .global).origin } action: {
                    homeListGeometry.contentOrigin = $0
                }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
            // Recognize alongside the scroll view itself. A child DragGesture can win
            // recognition before its direction guard runs and prevent native scrolling.
            .simultaneousGesture(closeSwipeGesture)
            .accessibilityAction(named: L10n.tr("刷新会话")) { if !selecting { store.refresh() } }
            .accessibilityIdentifier("home-session-list")
            .onChange(of: draftOpen) { _, open in if open { withAnimation(reduceMotion ? nil : .orbisCollapse) { proxy.scrollTo("home-draft", anchor: .top) } } }
        }
    }

    private var currentHost: HostSnapshot? { store.hosts.first { $0.hostId == store.selectedHostId } }
    private var selectableRuntimeIds: Set<String> {
        guard let host = currentHost else { return [] }
        return host.connection.homeSelectableRuntimeIds
    }
    private var closableRuntimeIds: Set<String> {
        guard let host = currentHost else { return [] }
        return host.connection.homeClosableRuntimeIds
    }

    private var selecting: Bool { !selectedRuntimeIds.isEmpty }

    /// Sync progress after the first snapshot is published; before that the list area reports it.
    private var backgroundSync: HomeSyncStatus {
        guard let connection = currentHost?.connection, !connection.homeRuntimesLoading else { return .idle }
        return connection.preparedHomeSync
    }

    private var retryLabel: String {
        store.connection == .secured ? L10n.tr("重新加载会话") : L10n.tr("重新连接")
    }

    /// Before the first complete snapshot the list is empty, so its own area says why:
    /// loading and failure take the empty state's place and never sit above cards.
    private func firstLoadStatus(_ sync: HomeSyncStatus) -> some View {
        let p = OrbisPalette(scheme)
        return VStack(spacing: 14) {
            if case .failed(let error) = sync {
                Image(systemName: "exclamationmark.circle").font(.system(size: 40)).foregroundStyle(p.error)
                Text(error).font(.orbisBody(.semibold)).multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity)
                OrbisActionButton(title: store.connection == .secured ? L10n.tr("重新加载") : L10n.tr("重新连接"),
                                  symbol: "arrow.clockwise", action: store.refresh)
                    .accessibilityLabel(retryLabel)
                    .padding(.top, 6)
            } else {
                VStack(spacing: 12) {
                    ForEach(0..<3) { _ in
                        HStack(alignment: .top, spacing: 12) {
                            OrbisSkeleton(width: 48, height: 48, radius: 16)
                            VStack(alignment: .leading, spacing: 8) {
                                OrbisSkeleton(height: 16, radius: 6)
                                OrbisSkeleton(width: 180, height: 12, radius: 4)
                                OrbisSkeleton(width: 112, height: 12, radius: 4)
                            }
                        }.padding(16).neuSurface(inset: true, radius: 24, intensity: 0.4)
                    }
                }.accessibilityElement(children: .ignore).accessibilityLabel(L10n.tr("正在加载会话…"))
                    .accessibilityIdentifier("home-loading-skeleton")
            }
        }.padding(.vertical, 24).frame(maxWidth: .infinity, minHeight: 180)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("home-session-status")
    }

    private func resetCloseSwipes() {
        swipeTranslations = swipeTranslations.filter { exitingCards[$0.key] != nil }
        armedCloseRuntimeIds = []
        swipingRuntimeIds = []
        closeSwipeTarget = nil
        closeSwipeDirectionDecided = false
    }

    private var closeSwipeGesture: some Gesture {
        DragGesture(minimumDistance: 8, coordinateSpace: .global)
            .updating($closeSwipeActive) { _, active, _ in active = true }
            .onChanged { value in
                guard !selecting, let host = currentHost else { return }
                if !closeSwipeDirectionDecided {
                    closeSwipeDirectionDecided = true
                    let start = CGPoint(x: value.startLocation.x - homeListGeometry.contentOrigin.x,
                                        y: value.startLocation.y - homeListGeometry.contentOrigin.y)
                    // Lock the initial direction: a vertical or rightward drag stays with
                    // scrolling / the directory, even if the finger later changes course.
                    guard CardCloseSwipe.starts(horizontal: value.translation.width, vertical: value.translation.height),
                          let card = host.homeCards.first(where: {
                              runtimeCardFrames[$0.id]?.contains(start) == true
                          }), host.connection.homeCardIsCurrent(card) else { return }
                    closeSwipeTarget = CloseSwipeTarget(hostId: host.hostId, card: card)
                }
                guard let target = closeSwipeTarget, target.hostId == host.hostId,
                      host.connection.homeCardIsCurrent(target.card) else { return }
                let id = target.card.id
                let width = runtimeCardFrames[id]?.width ?? 0
                let swipe = CardCloseSwipe(width: width, horizontal: value.translation.width)
                swipingRuntimeIds.insert(id)
                let wasArmed = armedCloseRuntimeIds.contains(id)
                let armed = host.connection.canCloseRuntime(id) && swipe.armed(previously: wasArmed)
                if armed && !wasArmed { OrbisHaptics.commit() }
                swipeTranslations[id] = swipe.offset
                if armed { armedCloseRuntimeIds.insert(id) }
                else { armedCloseRuntimeIds.remove(id) }
            }
            .onEnded { value in
                let target = closeSwipeTarget
                closeSwipeTarget = nil
                closeSwipeDirectionDecided = false
                guard !selecting, let target else { return }
                let id = target.card.id
                // Let this release's button action finish before accepting taps again.
                DispatchQueue.main.async { swipingRuntimeIds.remove(id) }
                let swipe = CardCloseSwipe(width: runtimeCardFrames[id]?.width ?? 0, horizontal: value.translation.width)
                var closing = false
                if let host = currentHost, host.hostId == target.hostId,
                   host.connection.homeCardIsCurrent(target.card), swipe.threshold > 0 {
                    let canClose = host.connection.canCloseRuntime(id)
                    let committed = swipe.commits(wasArmed: armedCloseRuntimeIds.contains(id))
                    // A deliberate blocked swipe reaches the same threshold, explains why,
                    // and rebounds without arming, hiding the card, or sending quit.
                    if committed || (!canClose && swipe.armed(previously: false)) {
                        closing = !beginClose([id], host: host).isEmpty
                    }
                }
                if !closing { armedCloseRuntimeIds.remove(id) }
                if !closing {
                    withAnimation(CardCloseReveal.rebound(reduceMotion)) {
                        swipeTranslations[id] = 0
                    }
                }
            }
    }

    private func toggleSelection(_ id: String) {
        guard selectableRuntimeIds.contains(id) else { return }
        OrbisHaptics.selectionChanged()
        if selectedRuntimeIds.contains(id) { selectedRuntimeIds.remove(id) }
        else { selectedRuntimeIds.insert(id) }
    }

    private func beginSelection(_ id: String) {
        guard selectableRuntimeIds.contains(id) else { return }
        if !selecting { selectionAnchor = runtimeCardFrames[id] }
        if !selectedRuntimeIds.contains(id) { OrbisHaptics.beginSelection() }
        selectedRuntimeIds.insert(id)
    }

    private func presentedCards(_ host: HostSnapshot) -> [HomeRuntimeCard] {
        let snap = store.botSnapshot
        var cards = host.homeCards.filter { !isBotOwnedRuntime($0.runtime, snapshot: snap) }
        for exit in exitingCards.values.sorted(by: { $0.index < $1.index }) where !isBotOwnedRuntime(exit.card.runtime, snapshot: snap) && !cards.contains(where: { $0.id == exit.card.id }) {
            cards.insert(exit.card, at: min(exit.index, cards.count))
        }
        return cards
    }

    @discardableResult private func beginClose(_ ids: Set<String>, host: HostSnapshot) -> Set<String> {
        let targets = ids.intersection(selectableRuntimeIds)
        let plan = host.connection.closePlan(targets)
        if plan.requiresConfirmation {
            overlay.confirmRuntimeClose(plan) {
                guard let current = currentHost, current.hostId == host.hostId, current.connection === host.connection else { return }
                // A changed selection must never broaden the dialog's original targets.
                let presented = Set(plan.entries.map(\.target.runtimeId))
                selectedRuntimeIds.subtract(submitClose(presented, host: current, plan: plan, confirmed: true))
            }
            return []
        }
        return submitClose(targets, host: host, plan: plan, confirmed: false)
    }

    private func submitClose(_ ids: Set<String>, host: HostSnapshot, plan: RuntimeClosePlan, confirmed: Bool) -> Set<String> {
        let cards = host.homeCards
        let submitted = store.closeRuntimes(hostId: host.hostId, runtimeIds: ids, plan: plan, confirmed: confirmed)
        for (index, card) in cards.enumerated() where submitted.contains(card.id) {
            let exit = ExitingCard(card: card, index: index)
            exitingCards[card.id] = exit
            withAnimation(reduceMotion ? nil : InteractionMotion.dismiss, completionCriteria: .removed) {
                swipeTranslations[card.id] = -(runtimeCardFrames[card.id]?.width ?? 0) - 40
            } completion: {
                guard store.selectedHostId == host.hostId, exitingCards[card.id]?.token == exit.token else { return }
                withAnimation(reduceMotion ? nil : InteractionMotion.state, completionCriteria: .removed) {
                    exitingCards[card.id] = nil
                } completion: {
                    if exitingCards[card.id] == nil { swipeTranslations[card.id] = nil }
                }
                armedCloseRuntimeIds.remove(card.id)
            }
        }
        return submitted
    }

    private func closeSelectedRuntimes() {
        guard let host = currentHost else { return }
        let currentIds = Set(host.homeCards.filter(host.connection.homeCardIsCurrent).map(\.id))
        selectedRuntimeIds.subtract(beginClose(selectedRuntimeIds.intersection(currentIds), host: host))
    }

    /// The current computer; with several paired computers it is also the switcher.
    @ViewBuilder private var hostSwitcher: some View {
        let p = OrbisPalette(scheme)
        let name = store.selectedHost?.hostName ?? L10n.tr("选择电脑")
        if store.pairings.count > 1 {
            OrbisMenuButton(accessibilityLabel: L10n.tr("切换电脑，当前 {0}", name), padding: 0,
                            items: { hostSwitchMenuItems(store) }) {
                HStack(spacing: 8) {
                    OrbisActionSymbol(systemName: "desktopcomputer").foregroundStyle(p.accent)
                    Text(name).font(.orbisLabel(.semibold)).lineLimit(1)
                    // A waiting approval on another computer; the menu names which one.
                    if store.hosts.contains(where: { $0.hostId != store.selectedHostId && hostHasPendingInteraction($0) }) {
                        Circle().fill(p.error).frame(width: 7, height: 7).accessibilityLabel(L10n.tr("其他电脑有待确认"))
                    }
                    OrbisActionSymbol(systemName: "chevron.up.chevron.down").imageScale(.small).foregroundStyle(p.secondary)
                }.padding(.horizontal, 12).frame(minHeight: 36)
            }
        } else {
            Label(name, systemImage: "desktopcomputer").font(.orbisLabel(.semibold)).lineLimit(1)
                .padding(.horizontal, 4)
        }
    }

    // The press already captured row geometry. No row-index scan or new layout pass.
    private func markerDistance(_ id: String) -> Int {
        guard selecting, let anchor = selectionAnchor, let frame = runtimeCardFrames[id] else { return 0 }
        return Int(min(4, (abs(frame.midY - anchor.midY) / max(1, anchor.height + 12)).rounded()))
    }

    private func runtimeCard(_ card: HomeRuntimeCard, host: HostSnapshot) -> some View {
        let runtime = card.runtime
        let cardInset = OrbisRadius.cardPadding + 4
        let selected = selectedRuntimeIds.contains(runtime.runtimeId)
        let translation = swipeTranslations[runtime.runtimeId] ?? 0
        let cardWidth = runtimeCardFrames[runtime.runtimeId]?.width ?? 0
        let canClose = host.connection.canCloseRuntime(runtime.runtimeId)
        let armed = (canClose && armedCloseRuntimeIds.contains(runtime.runtimeId)) || exitingCards[runtime.runtimeId] != nil
        let viewOnly = runtime.viewOnlyClose
        let closeLabel = canClose ? (viewOnly ? L10n.tr("退出视图") : L10n.tr("关闭")) : L10n.tr("暂不可关闭")
        let review = armed && exitingCards[runtime.runtimeId] == nil && host.connection.closeImpact(runtime.runtimeId)?.needsConfirmation == true
        let releaseLabel = review ? L10n.tr("松手确认") : viewOnly ? L10n.tr("松手退出") : L10n.tr("松手关闭")
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 0) {
                ZStack(alignment: .trailing) {
                    if !selecting {
                        CardCloseReveal(swipe: CardCloseSwipe(width: cardWidth, horizontal: translation),
                                        armed: armed, canClose: canClose, closeLabel: closeLabel, releaseLabel: releaseLabel)
                    }
                    Button {
                        guard !swipingRuntimeIds.contains(runtime.runtimeId) else { return }
                        if selecting { toggleSelection(runtime.runtimeId) }
                        else {
                            #if DEBUG
                            ChatEntryProbe.shared.begin()
                            #endif
                            onOpenRuntime(host.hostId, runtime)
                            #if DEBUG
                            ChatEntryProbe.shared.selected()
                            #endif
                        }
                    } label: {
                        HomeCardContent(card: card, selected: selected, selecting: selecting,
                                        distance: markerDistance(runtime.runtimeId)).equatable()
                            .background {
                                OrbisCardEngraving(kind: .init(card), selectionInset: selecting ? cardInset : nil,
                                    settling: runtime.presentationStatus == "idle" && card.error == nil && translation == 0 && !closeSwipeActive,
                                    session: runtime.sessionId ?? card.id, pull: cloudPull)
                                    .id(runtime.sessionId).id(host.hostId)
                                    .padding(-cardInset)
                            }
                    }.buttonStyle(OrbisSelectionButtonStyle(selected: selected, selecting: selecting, padding: cardInset,
                        glaze: !closeSwipeActive && translation == 0 && !swipingRuntimeIds.contains(runtime.runtimeId)))
                        .offset(x: translation)
                        .highPriorityGesture(LongPressGesture().onEnded { _ in beginSelection(runtime.runtimeId) })
                        .accessibilityIdentifier("home-runtime-\(runtime.runtimeId)")
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .accessibilityActions {
                            Button(L10n.tr("选择会话")) { beginSelection(runtime.runtimeId) }
                        }
                }
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .named("home-session-content")) } action: {
                    runtimeCardFrames[runtime.runtimeId] = $0
                }
            }
            if let error = card.error {
                HStack(alignment: .center, spacing: 8) {
                    Label(error, systemImage: "exclamationmark.circle")
                        .font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).error)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    OrbisIconButton(symbol: "xmark", label: L10n.tr("关闭错误提示"), size: 28) {
                        host.connection.clearObjectError(runtime.runtimeId)
                    }.orbisNested()
                }
                .padding(.horizontal, 12).padding(.vertical, 4)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("home-card-error-\(runtime.runtimeId)")
            }
        }.accessibilityElement(children: .contain)
            .disabled(!host.connection.homeCardIsCurrent(card))
    }

}

/// Card contents depend only on visible facts; chat/history updates cannot rebuild the label.
private struct HomeCardContent: View, Equatable {
    let card: HomeRuntimeCard
    let selected: Bool
    let selecting: Bool
    let distance: Int
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var visualStyle
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.card == rhs.card && lhs.selected == rhs.selected && lhs.selecting == rhs.selecting && lhs.distance == rhs.distance
    }
    var body: some View {
        let runtime = card.runtime, kind = card.agentKind, pending = card.hasPendingInteraction
        HStack(alignment: .top, spacing: 12) {
            AgentEmblem(kind: kind, size: 40)
            VStack(alignment: .leading, spacing: 2) {
                OrbisMotionText(card.title).font(.orbisBody(.semibold)).lineLimit(2)
                Text(runtime.cwd)
                    .font(.orbisCaption(mono: true)).foregroundStyle(OrbisPalette(scheme).secondary).lineLimit(1).truncationMode(.middle)
                HStack(spacing: 10) {
                    Text(agentTitle(kind)).font(.orbisCaption(.medium)).foregroundStyle(OrbisPalette(scheme).agent(kind))
                    // A pending interaction takes the status slot instead of adding a line to the card.
                    if pending {
                        Label(L10n.tr("待确认"), systemImage: "exclamationmark.circle").font(.orbisCaption(.semibold))
                            .foregroundStyle(OrbisPalette(scheme).error)
                    } else { RuntimeStatusLabel(status: runtime.presentationStatus, title: runtime.presentationTitle) }
                }
            }.frame(maxWidth: .infinity, alignment: .leading)
            OrbisSelectionIndicator(selected: selected, selecting: selecting, distance: distance)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Connection text stays stable while background synchronization breathes in the raised status dot.
struct ConnectionPill: View {
    let connection: ConnectionState
    let path: String?
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var visualStyle
    @Environment(\.orbisReduceMotion) private var reduceMotion
    var sync: HomeSyncStatus = .idle
    var stateLabel = false
    var body: some View {
        let p = OrbisPalette(scheme)
        let secured = connection == .secured
        let failed: Bool = { if case .failed = sync { return true }; return false }()
        let busy = connection == .connecting || connection == .online
        let tone = connection == .error || (secured && failed) ? p.error : secured ? p.success : p.warning
        // SC53: background reads keep the transport label and capsule geometry stable.
        let title = !secured ? connectionTitle(connection) : stateLabel ? L10n.tr("已连接") : failed ? L10n.tr("同步失败")
            : pathTitle(path ?? "relay")
        HStack(spacing: 6) {
            ZStack {
                if busy { ProgressView().controlSize(.mini).tint(tone).scaleEffect(0.8) }
                else {
                    OrbisStatusDot(tone: tone, working: secured && sync == .syncing)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(L10n.tr("连接状态"))
                        .accessibilityValue(secured && sync == .syncing ? L10n.tr("正在同步") : title)
                        .accessibilityIdentifier("home-connection-indicator")
                }
                }.frame(width: 16, height: 16)
            ZStack {
                // Route labels reserve the same space: a real LAN/Relay handoff
                // or background sync does not move the capsule's leading edge.
                if secured && !stateLabel && !failed {
                    Text(L10n.tr("局域网")).hidden().accessibilityHidden(true)
                    Text("P2P").hidden().accessibilityHidden(true)
                    Text(L10n.tr("中继")).hidden().accessibilityHidden(true)
                }
                OrbisMotionText(title).foregroundStyle(secured && failed ? p.error : p.secondary)
            }
            if secured { Image(systemName: "lock.shield").accessibilityLabel(L10n.tr("端到端加密")) }
        }.font(.orbisLabel()).foregroundStyle(tone).padding(.horizontal, 12).frame(minHeight: 32)
            .neuSurface(radius: 16, intensity: 0.4, concentric: false)
            .animation(reduceMotion ? nil : .orbisFade, value: title)
            // A status group, not a button: its texts stay readable one by one.
            .accessibilityElement(children: .contain)
    }
}

/// Status is ink: a matte dot, with an orbit only while work is in progress.
struct OrbisStatusDot: View {
    let tone: Color
    var working = false
    var hollow = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @Environment(\.orbisReduceMotion) private var reduced
    @Environment(\.orbisVisible) private var visible
    @Environment(\.scenePhase) private var scenePhase
    @State private var started = Date()
    var body: some View {
        let dot = Circle().fill(hollow ? .clear : tone).frame(width: working ? 6 : 8, height: working ? 6 : 8)
            .overlay {
                if hollow {
                    let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance))
                    Circle().strokeBorder(palette.controlOutline, lineWidth: OrbisIconLegibility.statusStroke)
                }
            }
        Group {
            if working {
                let animated = visible && !reduced && scenePhase == .active
                TimelineView(.animation(minimumInterval: 1.0 / 30, paused: !animated)) { context in
                    ZStack {
                        dot
                        Circle().trim(from: 0.10, to: 0.80)
                            .stroke(AngularGradient(colors: [tone.opacity(0), tone], center: .center), style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
                            .rotationEffect(.degrees(animated ? VitalityGeometry.organicOrbitDegrees(elapsed: context.date.timeIntervalSince(started)) : 0))
                    }
                }
            } else {
                dot
            }
        }.frame(width: 16, height: 16).accessibilityHidden(true)
    }
}

/// Shared by the home row and the drawer footer: pick another paired computer. Only the drawer's
/// computer menu adds or unpairs computers (ADR-0046 §5), so it passes those actions.
@MainActor
func hostSwitchMenuItems(_ store: OrbisStore, onAddHost: (() -> Void)? = nil, onUnpair: ((HostPairing) -> Void)? = nil) -> [OrbisMenuItem] {
    var items: [OrbisMenuItem] = store.pairings.map { host in
        let snapshot = store.hosts.first { $0.hostId == host.hostId }
        let state = snapshot.map { L10n.tr("，") + connectionTitle($0.connectionState) } ?? ""
        let pending = snapshot.map(hostHasPendingInteraction) == true ? L10n.tr("，有待确认") : ""
        return OrbisMenuItem(title: host.hostName + state + pending, symbol: "desktopcomputer", checked: host.hostId == store.selectedHostId) {
            if host.hostId != store.selectedHostId { store.connect(hostId: host.hostId) }
        }
    }
    if onAddHost != nil || onUnpair != nil {
        items = [OrbisMenuItem(title: L10n.tr("切换电脑"), symbol: "desktopcomputer", children: items)]
    }
    if let onAddHost {
        items.append(.divider)
        items.append(OrbisMenuItem(title: L10n.tr("添加电脑"), symbol: "plus", action: onAddHost))
    }
    if let onUnpair, let host = store.selectedHost {
        items.append(OrbisMenuItem(title: L10n.tr("取消配对 {0}", host.hostName), symbol: "link", destructive: true) { onUnpair(host) })
    }
    return items
}

/// Another computer's approvals stay visible from the switcher once the list shows only one computer.
@MainActor
func hostHasPendingInteraction(_ host: HostSnapshot) -> Bool { host.connection.interactions.values.contains { !$0.isEmpty } }

func connectionTitle(_ state: ConnectionState) -> String {
    switch state {
    case .offline: return L10n.tr("未连接")
    case .connecting: return L10n.tr("正在连接")
    case .online: return L10n.tr("正在建立安全通道")
    case .secured: return L10n.tr("端到端加密已连接")
    case .error: return L10n.tr("连接错误")
    }
}

enum FeedbackAnchorScope: Equatable { case root, chat, history }

struct FeedbackBottomAnchor {
    let scope: FeedbackAnchorScope
    let bounds: Anchor<CGRect>
    var approval = false
}

/// Active bottom chrome (root tab bar, chat composer + bottom overlays, history preview) reports its
/// bounds so F3 toasts sit cleanly above the topmost visible bottom element.
struct FeedbackBottomAnchorKey: PreferenceKey {
    static var defaultValue: [FeedbackBottomAnchor] { [] }
    static func reduce(value: inout [FeedbackBottomAnchor], nextValue: () -> [FeedbackBottomAnchor]) {
        value.append(contentsOf: nextValue())
    }
}

private struct HomeSystemToolbarModifier: ViewModifier {
    let enabled: Bool
    let showActions: Bool
    let selecting: Bool
    let selectedCount: Int
    let persistentDirectory: Bool
    let draftOpen: Bool
    let canCloseSelected: Bool
    let palette: OrbisPalette
    let onBack: (() -> Void)?
    let onExitSelection: () -> Void
    let onDirectory: () -> Void
    let onDownloads: () -> Void
    let onRemoteDesktop: (() -> Void)?
    let onDraft: () -> Void
    let onCloseSelected: () -> Void

    func body(content: Content) -> some View {
        if enabled {
            #if compiler(>=6.4)
            if #available(iOS 27.1, *) {
                content
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .principal) { principalTitle }
                        if showActions {
                            if selecting {
                                ToolbarItem(placement: .topBarLeading) { exitSelectionButton }
                                    .axisBehavior(.verticalPreferred)
                                ToolbarItem(placement: .topBarTrailing) { closeSelectedButton }
                                    .axisBehavior(.verticalPreferred)
                                    .visibilityPriority(.high)
                            } else {
                                if let onBack {
                                    ToolbarItem(placement: .topBarLeading) { backButton(onBack) }
                                        .axisBehavior(.verticalPreferred)
                                } else if !persistentDirectory {
                                    ToolbarItem(placement: .topBarLeading) { directoryButton }
                                        .axisBehavior(.verticalPreferred)
                                }
                                ToolbarItem(placement: .topBarTrailing) { ExternalImportInboxButton(native: true) }
                                    .axisBehavior(.verticalPreferred)
                                if let onRemoteDesktop {
                                    ToolbarItem(placement: .topBarTrailing) { remoteDesktopButton(onRemoteDesktop) }
                                        .axisBehavior(.verticalPreferred)
                                        .visibilityPriority(.high)
                                }
                                ToolbarItem(placement: .topBarTrailing) { downloadsButton }
                                    .axisBehavior(.verticalPreferred)
                                    .visibilityPriority(.high)
                                ToolbarItem(placement: .topBarTrailing) { newSessionButton }
                                    .axisBehavior(.verticalPreferred)
                                    .visibilityPriority(.high)
                            }
                        }
                    }
            } else {
                legacyToolbar(content)
            }
            #else
            legacyToolbar(content)
            #endif
        } else {
            content
        }
    }

    private func legacyToolbar(_ content: Content) -> some View {
        content
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) { principalTitle }
                if showActions {
                    if selecting {
                        ToolbarItem(placement: .topBarLeading) { exitSelectionButton }
                        ToolbarItem(placement: .topBarTrailing) { closeSelectedButton }
                    } else {
                        if let onBack {
                            ToolbarItem(placement: .topBarLeading) { backButton(onBack) }
                        } else if !persistentDirectory {
                            ToolbarItem(placement: .topBarLeading) { directoryButton }
                        }
                        ToolbarItem(placement: .topBarTrailing) { ExternalImportInboxButton(native: true) }
                        if let onRemoteDesktop {
                            ToolbarItem(placement: .topBarTrailing) { remoteDesktopButton(onRemoteDesktop) }
                        }
                        ToolbarItem(placement: .topBarTrailing) { downloadsButton }
                        ToolbarItem(placement: .topBarTrailing) { newSessionButton }
                    }
                }
            }
    }

    @ViewBuilder private var principalTitle: some View {
        if selecting {
            OrbisMotionText(L10n.tr("已选择 {0} 项", selectedCount))
                .font(.orbisTitle())
                .foregroundStyle(palette.text)
        } else if onBack != nil {
            Text(L10n.tr("普通会话")).font(.orbisBody(.semibold))
                .foregroundStyle(palette.text)
        } else {
            VStack(spacing: 0) {
                Text("Orbis").font(.orbisBody(.semibold))
                    .foregroundStyle(palette.secondary)
                Text("Nothing But the Remote").font(.system(size: 10, weight: .medium))
                    .tracking(0.25)
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)
                    .allowsTightening(true)
                    .minimumScaleFactor(0.72)
            }
        }
    }

    private var exitSelectionButton: some View {
        Button(action: onExitSelection) {
            Label(L10n.tr("退出多选"), systemImage: "xmark")
        }
        .accessibilityLabel(L10n.tr("退出多选"))
    }

    private func backButton(_ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(L10n.tr("返回"), systemImage: "arrow.left")
        }
        .accessibilityLabel(L10n.tr("返回"))
    }

    private var directoryButton: some View {
        Button(action: onDirectory) {
            Label(L10n.tr("打开会话目录"), systemImage: "line.3.horizontal")
        }
        .accessibilityLabel(L10n.tr("打开会话目录"))
    }

    private var downloadsButton: some View {
        Button(action: onDownloads) {
            Label(L10n.tr("下载"), systemImage: "arrow.down.to.line")
        }
        .accessibilityIdentifier("home-downloads")
        .accessibilityLabel(L10n.tr("下载"))
    }

    private func remoteDesktopButton(_ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            OrbisRemoteDesktopGlyph(size: 18)
        }
        .accessibilityIdentifier("home-remote-desktop")
        .accessibilityLabel(L10n.tr("远程桌面"))
    }

    private var newSessionButton: some View {
        Button(action: onDraft) {
            Label(draftOpen ? L10n.tr("收起新会话") : L10n.tr("新建会话"),
                  systemImage: draftOpen ? "xmark" : "plus")
        }
        .accessibilityIdentifier("home-new-session")
        .accessibilityLabel(draftOpen ? L10n.tr("收起新会话") : L10n.tr("新建会话"))
    }

    private var closeSelectedButton: some View {
        Button(L10n.tr("关闭"), action: onCloseSelected)
            .tint(palette.error)
            .disabled(!canCloseSelected)
            .accessibilityLabel(L10n.tr("关闭选中会话"))
    }
}

private struct SettingsTabUpdateBadge: View {
    @ObservedObject private var updates = AppUpdateCoordinator.shared
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        if updates.availableUpdate != nil {
            Circle()
                .fill(OrbisPalette(scheme).warning)
                .frame(width: 8, height: 8)
                .offset(x: 3, y: -2)
                .accessibilityIdentifier("root-tab-settings-update-dot")
                .accessibilityHidden(true)
        }
    }
}

private struct AppUpdateOverlayBridge: View {
    @ObservedObject private var updates = AppUpdateCoordinator.shared
    @ObservedObject var overlay: OrbisOverlay
    let suppress: Bool
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL

    var body: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .task(id: scenePhase) {
                guard scenePhase == .active else { return }
                await updates.checkAutoIfNeeded()
            }
            .onAppear { presentIfNeeded() }
            .onChange(of: updates.promptVisible) { _, _ in presentIfNeeded() }
            .onChange(of: suppress) { _, _ in presentIfNeeded() }
            .onChange(of: overlay.isPresenting) { _, _ in presentIfNeeded() }
    }

    private func presentIfNeeded() {
        guard updates.promptVisible,
              !suppress,
              !overlay.isPresenting,
              let candidate = updates.availableUpdate else {
            return
        }
        updates.markPromptPresented()
        overlay.showDialog(
            L10n.tr("发现新版本 {0}", candidate.versionTag),
            message: L10n.tr("当前版本 {0}，可升级至 {1}", "v\(updates.currentVersion)", candidate.versionTag),
            actions: [
                OrbisDialogAction(title: L10n.tr("稍后提醒"), role: .cancel) {
                    updates.snoozePrompt()
                },
                OrbisDialogAction(title: L10n.tr("立即更新"), role: .normal) {
                    updates.performOneClickUpdate { openURL($0) }
                },
            ]
        )
    }
}
