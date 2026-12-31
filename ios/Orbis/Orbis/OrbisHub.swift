import Foundation
import Combine
#if canImport(UIKit)
import UIKit
#endif

@MainActor
struct HostSnapshot: Identifiable {
    let pairing: HostPairing
    let connection: HostConnection
    nonisolated var id: String { pairing.hostId }
    var hostId: String { pairing.hostId }
    var name: String { pairing.hostName }
    var runtimes: [RuntimeSummary] { connection.runtimes }
    /// ADR-0049 §5：首页卡片不含已提交关闭的会话。
    var homeRuntimes: [RuntimeSummary] { connection.homeRuntimes }
    var homeCards: [HomeRuntimeCard] { connection.homeCards }
    var sessions: [SessionSummary] { connection.sessions }
    var connectionState: ConnectionState { connection.connection }
}

private struct HostMenuFact: Equatable {
    let id: String
    let name: String
    let connection: ConnectionState
    let pending: Bool
}

private struct HomeSurfaceKey: Equatable {
    let owner: ObjectIdentifier
    let host: String?
    let revision: Int
    let menu: Int
}
private struct DirectorySurfaceKey: Equatable {
    let host: String?
    let revision: Int
    let catalog: UUID
    let menu: Int
}

/// Each pairing retains its own authenticated paths, mirror, history reads and transfers.
/// Selecting a Host changes only the recipient of interactive operations (ADR-0030).
@MainActor
final class OrbisStore: ObservableObject {
    @Published private(set) var pairings: [HostPairing] = [] { didSet { hubFactsChanged() } }
    private(set) var pairingInventoryConfirmed: Bool
    @Published private(set) var selectedHostId: String? { didSet { hubFactsChanged() } }
    @Published private(set) var isPairing = false { didSet { hubFactsChanged() } }
    @Published private(set) var pairingError: String? { didSet { hubFactsChanged() } }
    private let secure: SecureStorage
    private let preferences: UserDefaults?
    private let deviceName: String
    private let root: URL
    private let localStores: HostLocalStores
    private let historyWorker: SessionHistoryWorker
    private let factory: (HostPairing) -> OrbisTransport
    private var connections: [String: HostConnection] = [:]
    private var observations: [String: AnyCancellable] = [:]
    private var started: Set<String> = []
    private let emptyConnection: HostConnection
    private var pairingTransport: OrbisTransport?
    let homeUpdates = ScreenPublication()
    let directoryUpdates = ScreenPublication()
    lazy var chatScreens = ChatScreenModel(store: self)
    private var changedHosts: Set<String> = []
    private var menuFacts: [HostMenuFact] = []
    private var menuRevision = 0
    private var homeSurfaceKey: HomeSurfaceKey?
    private var directorySurfaceKey: DirectorySurfaceKey?
    private var publicationScheduled = false
    private var screenPublicationsReady = false
    private var publicationsHeld = false
    private var publicationHoldLimit: Task<Void, Never>?
    private var cleanupTasks: [UUID: Task<Void, Never>] = [:]
    // FT-G12-RESUME-01: navigation/scene visibility belongs to the selected Host
    // projection and must follow it even when the chat view remains mounted.
    private var historyWindowVisible = false
    private let followsSharedDisplaySettings: Bool

    init(secure: SecureStorage = SecureStore.shared, transport: OrbisTransport? = nil, deviceName: String? = nil,
         autoConnect: Bool = true, preferences: UserDefaults? = .standard, transferRoot: URL? = nil,
         transportFactory: ((HostPairing) -> OrbisTransport)? = nil, localStores: HostLocalStores? = nil,
         historyWorker: SessionHistoryWorker? = nil, followsSharedDisplaySettings: Bool = false) {
        let stored = secure.confirmedPairings()
        self.secure = secure; self.preferences = preferences; pairingInventoryConfirmed = stored != nil
        self.followsSharedDisplaySettings = followsSharedDisplaySettings
        self.localStores = localStores ?? HostLocalStores()
        #if canImport(UIKit)
        self.deviceName = deviceName ?? UIDevice.current.name
        #else
        self.deviceName = deviceName ?? "Orbis"
        #endif
        root = transferRoot ?? (preferences == nil ? FileManager.default.temporaryDirectory.appendingPathComponent("orbis-preview-" + UUID().uuidString) :
            FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("Orbis"))
        self.historyWorker = historyWorker ?? SessionHistoryWorker(root: root.appendingPathComponent("SessionHistory", isDirectory: true))
        var supplied = transport
        factory = transportFactory ?? { _ in
            if let value = supplied { supplied = nil; return value }
            return RelayTransport()
        }
        emptyConnection = HostConnection(secure: secure, autoConnect: false, preferences: nil,
            transferRoot: root.appendingPathComponent("Unpaired"), isolated: true,
            followsSharedDisplaySettings: followsSharedDisplaySettings)
        if let stored { installInventory(stored, connect: autoConnect) }
        setFeedbackForeground(true)
        screenPublicationsReady = true
        refreshScreenPublications()
    }

    // A locked / unavailable keychain is not a first install. Retry on unlock or user request.
    func retryPairingInventory() {
        guard !pairingInventoryConfirmed, let stored = secure.confirmedPairings() else { return }
        installInventory(stored, connect: true)
        refreshScreenPublications()
    }

    private func installInventory(_ stored: [HostPairing], connect: Bool) {
        var inventory: [HostPairing] = []
        for pairing in stored {
            if let index = inventory.firstIndex(where: { $0.hostId == pairing.hostId }) { inventory[index] = pairing }
            else { inventory.append(pairing) }
        }
        for pairing in inventory { install(pairing, connect: connect) }
        // Changing the owner commits ChatScreenModel synchronously. Its very first
        // navigation snapshot must already contain the confirmed pairing list.
        pairingInventoryConfirmed = true
        pairings = inventory
        let saved = preferences?.string(forKey: "orbis.selectedHostId")
        selectedHostId = saved.flatMap { connections[$0] == nil ? nil : $0 } ?? inventory.first?.hostId
    }

    private func hubFactsChanged() {
        AgentCatalog.updateCustomAgents(activeConnection.customAgents)
        if screenPublicationsReady { chatScreens.refresh(); schedulePublication() }
    }

    var hosts: [HostSnapshot] { pairings.compactMap { host in connections[host.hostId].map { HostSnapshot(pairing: host, connection: $0) } } }
    var activeConnection: HostConnection { selectedHostId.flatMap { connections[$0] } ?? emptyConnection }
    func connection(for hostId: String) -> HostConnection? { connections[hostId] }

    private func install(_ pairing: HostPairing, connect: Bool) {
        observations.removeValue(forKey: pairing.hostId)?.cancel()
        if let prev = connections.removeValue(forKey: pairing.hostId) { prev.didChangeRuntimeSelection = nil; prev.shutdown() }
        started.remove(pairing.hostId)
        let connection = HostConnection(secure: secure, transport: factory(pairing), deviceName: deviceName,
            autoConnect: false, preferences: preferences, transferRoot: root, initialPairing: pairing, isolated: true, historyWorker: historyWorker, localStores: localStores, followsSharedDisplaySettings: followsSharedDisplaySettings)
        connection.didEvictHistory = { [weak self] evicted in
            guard let self else { return }
            for owner in self.connections.values { owner.forgetEvictedHistory(evicted) }
        }
        connection.didUpdatePairing = { [weak self] updated in self?.updatePairing(updated) }
        connection.didChangeRuntimeSelection = { [weak self, weak connection] in
            guard let self, self.screenPublicationsReady, let connection, self.activeConnection === connection else { return }
            self.chatScreens.refresh()
        }
        connection.didUpdateCustomAgents = { [weak self, weak connection] specs in
            guard let self, let connection, self.activeConnection === connection else { return }
            AgentCatalog.updateCustomAgents(specs)
        }
        connections[pairing.hostId] = connection
        connection.setFeedbackForeground(feedbackForeground && pairing.hostId == selectedHostId, appForeground: transportForeground)
        observations[pairing.hostId] = connection.objectWillChange.sink { [weak self] _ in self?.publishChanges(hostId: pairing.hostId) }
        if connect { started.insert(pairing.hostId); connection.connect(hostId: pairing.hostId) }
    }

    private func publishChanges(hostId: String) {
        changedHosts.insert(hostId)
        schedulePublication()
    }

    private func schedulePublication() {
        guard !publicationScheduled, !publicationsHeld else { return }
        publicationScheduled = true
        Task { [weak self] in
            // Published notifies before mutation; capture final, whole-event facts after yielding.
            await Task.yield()
            guard let self else { return }
            self.publicationScheduled = false
            // A hold that began meanwhile keeps the changes for its release.
            guard !self.publicationsHeld else { return }
            let changed = self.changedHosts; self.changedHosts = []
            let menuChanged = self.refreshScreenPublications()
            if menuChanged || self.selectedHostId.map(changed.contains) == true { self.objectWillChange.send() }
        }
    }

    /// PERF-10: while a full page moves, Host changes wait and publish once it rests. Each
    /// publication re-renders whole mounted pages, and one landing between the transition's
    /// frames stalls it. Facts are untouched, so a page built during the hold still reads current
    /// state. The limit releases a hold whose end was never reported; holding again while held
    /// starts a new limit, so each phase of one motion gets its own.
    func holdScreenPublications(_ hold: Bool, limit: Duration = .seconds(1)) {
        guard hold || publicationsHeld else { return }
        publicationsHeld = hold
        chatScreens.motionChanged(hold)
        publicationHoldLimit?.cancel(); publicationHoldLimit = nil
        if hold {
            publicationHoldLimit = Task { [weak self] in
                try? await Task.sleep(for: limit)
                guard !Task.isCancelled else { return }
                self?.holdScreenPublications(false)
            }
        } else if !changedHosts.isEmpty {
            schedulePublication()
        }
    }

    @discardableResult private func refreshScreenPublications() -> Bool {
        let menu = hosts.map { host in HostMenuFact(id: host.hostId, name: host.name,
            connection: host.connectionState, pending: host.connection.interactions.values.contains { !$0.isEmpty }) }
        let menuChanged = menuFacts != menu
        if menuChanged { menuFacts = menu; menuRevision &+= 1 }
        let active = activeConnection
        active.prepareScreenPublications()
        let home = HomeSurfaceKey(owner: ObjectIdentifier(active), host: selectedHostId, revision: active.homeViewRevision, menu: menuRevision)
        if homeSurfaceKey != home { homeSurfaceKey = home; homeUpdates.invalidate() }
        let directory = DirectorySurfaceKey(host: selectedHostId, revision: active.directoryViewRevision,
                                             catalog: active.directoryCatalog.revision, menu: menuRevision)
        if directorySurfaceKey != directory { directorySurfaceKey = directory; directoryUpdates.invalidate() }
        // Chat observes each business source directly; Hub's legacy forwarding must not
        // schedule a second capture of the same event. Hub-owned facts refresh in didSet.
        return menuChanged
    }

    private func updatePairing(_ updated: HostPairing) {
        guard let index = pairings.firstIndex(where: { $0.hostId == updated.hostId }),
              pairings[index].pskRoot == updated.pskRoot, pairings[index].hostPub == updated.hostPub else { return }
        var next = pairings; next[index] = updated
        do { try secure.savePairings(next); pairings = next }
        catch { pairingError = FeedbackText.reason(error.localizedDescription) }
        refreshScreenPublications()
    }

    func selectHost(_ hostId: String) {
        guard connections[hostId] != nil else { return }
        if selectedHostId != hostId { activeConnection.setHistoryWindowVisible(false); activeConnection.hostState.setCatalogVisible(false) }
        if selectedHostId != hostId {
            activeConnection.remoteDesktop.stopSession()
            activeConnection.cancelQueuedAgentDial()
            activeConnection.transfers.browserPreview.close()
            activeConnection.toolContent.close(); activeConnection.turnFileChanges.closeViewer()
            activeConnection.clearFeedbackScope(preservingConnectionConditions: true); activeConnection.setFeedbackForeground(false, appForeground: transportForeground)
            connections[hostId]?.clearFeedbackScope(preservingConnectionConditions: true)
        }
        selectedHostId = hostId; pairingError = nil
        activeConnection.setHistoryWindowVisible(historyWindowVisible)
        setFeedbackForeground(feedbackForeground)
        preferences?.set(hostId, forKey: "orbis.selectedHostId")
        refreshScreenPublications()
    }
    func connect(hostId: String) {
        selectHost(hostId)
        guard let connection = connections[hostId], !started.contains(hostId) else { return }
        started.insert(hostId); connection.connect(hostId: hostId)
    }
    func selectRuntime(hostId: String, runtimeId: String) { selectHost(hostId); let rev = chatScreens.captureRevision; connections[hostId]?.selectRuntime(runtimeId); if chatScreens.captureRevision == rev { chatScreens.refresh() } }
    func selectRuntime(_ runtimeId: String) { let rev = chatScreens.captureRevision; activeConnection.selectRuntime(runtimeId); if chatScreens.captureRevision == rev { chatScreens.refresh() } }
    func clearRuntimeSelection() { let rev = chatScreens.captureRevision; activeConnection.clearRuntimeSelection(); if chatScreens.captureRevision == rev { chatScreens.refresh() } }
    func reconnectSelectedHost() {
        guard let selectedHostId else { return }
        started.insert(selectedHostId); activeConnection.reconnectSelectedHost()
    }
    func unpair(hostId: String) {
        guard let connection = connections[hostId] else { return }
        let next = pairings.filter { $0.hostId != hostId }
        do { try secure.savePairings(next) } catch {
            pairingError = FeedbackText.reason(error.localizedDescription)
            // The confirmation closes its drawer; the paired computer keeps the F1 record.
            activeConnection.presentFeedback(.toast, pairingError ?? L10n.tr("操作未完成，请重试"), key: "unpair:" + hostId + ":" + UUID().uuidString)
            return
        }
        observations.removeValue(forKey: hostId)?.cancel(); started.remove(hostId)
        pairingInventoryConfirmed = true
        connection.remoteDesktop.stopSession()
        connection.purgeLocalData(); connections[hostId] = nil; pairings = next
        let cleanupId = UUID()
        cleanupTasks[cleanupId] = Task { [weak self] in
            await connection.waitForPendingEvents()
            self?.cleanupTasks[cleanupId] = nil
        }
        if selectedHostId == hostId {
            selectedHostId = next.first?.hostId
            activeConnection.setHistoryWindowVisible(historyWindowVisible)
        }
        if let selectedHostId { preferences?.set(selectedHostId, forKey: "orbis.selectedHostId") }
        else { preferences?.removeObject(forKey: "orbis.selectedHostId") }
        refreshScreenPublications()
    }
    func clearPairingError() {
        if pairingError != nil { pairingError = nil }
    }
    func pair(from rawQR: String) {
        guard !isPairing else { return }
        pairingError = nil
        do {
            let qr = try PairingQR.parse(rawQR.trimmingCharacters(in: .whitespacesAndNewlines))
            let identity = try secure.deviceIdentity(), transport = RelayTransport()
            isPairing = true; pairingTransport = transport
            transport.pair(qr: qr, deviceName: deviceName, identity: identity) { [weak self] result in
                guard let self else { return }
                self.isPairing = false; self.pairingTransport = nil
                switch result {
                case .success(let pairing):
                    var next = self.pairings
                    if let index = next.firstIndex(where: { $0.hostId == pairing.hostId }) { next[index] = pairing } else { next.append(pairing) }
                    do {
                        try self.secure.savePairings(next); self.pairingInventoryConfirmed = true; self.pairings = next
                        self.install(pairing, connect: true); self.selectHost(pairing.hostId)
                    } catch { self.pairingError = FeedbackText.reason(error.localizedDescription) }
                case .failure(let error): self.pairingError = FeedbackText.reason(error.localizedDescription)
                }
            }
        } catch { pairingError = FeedbackText.reason(error.localizedDescription) }
    }

    // Read-only selected-Host projection keeps single-Host screens and command semantics intact.
    var transfers: FileTransfers { activeConnection.transfers }
    var toolContent: ToolContentReader { activeConnection.toolContent }
    var turnFileChanges: TurnFileChanges { activeConnection.turnFileChanges }
    func changeAnchors(for ids: Set<String>) -> Set<String> { activeConnection.changeAnchors(for: ids) }
    var toolInventories: ToolInventories { activeConnection.toolInventories }
    var hostState: HostState { activeConnection.hostState }
    var agentState: AgentState { activeConnection.agentState }
    var notifications: RuntimeNotifications { activeConnection.notifications }
    var isViewingCachedSession: Bool { activeConnection.isViewingCachedSession }
    var cachedHistoryOptions: [RuntimeOption] { activeConnection.cachedHistoryOptions }
    var cachedSessionIds: Set<String> { activeConnection.cachedSessionIds }
    var turnTimings: [SessionTurnTiming] { activeConnection.turnTimings.values.sorted { $0.startedAt < $1.startedAt } }
    var runtimes: [RuntimeSummary] { activeConnection.runtimes }
    var sessions: [SessionSummary] { activeConnection.sessions }
    /// 目录抽屉显示的会话：叠加未结算的归档操作（ADR-0049 §6.4）。
    var visibleSessions: [SessionSummary] { activeConnection.visibleSessions }
    func isArchiving(_ sessionId: String) -> Bool { activeConnection.isArchiving(sessionId) }
    var messages: [ChatMessage] { activeConnection.messages }
    var chatTranscript: ChatTranscript { activeConnection.chatTranscript }
    var streamingMessageIds: Set<String> { activeConnection.streamingMessageIds }
    var selectedRuntimeId: String? { activeConnection.selectedRuntimeId }
    var connection: ConnectionState { activeConnection.connection }
    var activePath: String? { activeConnection.activePath }
    var errorMessage: String? { activeConnection.errorMessage }
    var feedback: FeedbackState { activeConnection.feedback }
    func presentFeedback(_ level: FeedbackLevel, _ message: String, condition: FeedbackCondition? = nil, key: String? = nil, action: FeedbackAction? = nil) {
        activeConnection.presentFeedback(level, message, condition: condition, key: key, action: action)
    }
    func setFeedbackPage(downloads: Bool, chat: Bool) {
        for (id, connection) in connections {
            connection.feedbackDownloadsVisible = id == selectedHostId && downloads
            connection.feedbackChatVisible = id == selectedHostId && chat
        }
    }
    func dismissFeedbackBanner() { activeConnection.dismissFeedbackBanner() }
    func dismissFeedbackToast() { activeConnection.dismissFeedbackToast() }
    private var feedbackForeground = true
    private var transportForeground = true
    private var wasAppBackgrounded = false
    var monotonicUptime: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    private var backgroundEnteredAtUptime: TimeInterval = 0
    private var activeBackgroundGraceSeconds: Double = 28.0
    private var backgroundGraceExpired = false
    private var backgroundGraceTask: Task<Void, Never>?
    #if canImport(UIKit)
    private var backgroundTaskId: UIBackgroundTaskIdentifier = .invalid
    #endif
    func setFeedbackForeground(_ active: Bool) {
        feedbackForeground = active
        for (id, connection) in connections { connection.setFeedbackForeground(active && id == selectedHostId, appForeground: transportForeground) }
        emptyConnection.setFeedbackForeground(active && selectedHostId == nil, appForeground: transportForeground)
    }
    func enterBackgroundGrace(graceSeconds: Double = 28.0) {
        let effectiveGrace = max(1.0, graceSeconds)
        wasAppBackgrounded = true
        backgroundEnteredAtUptime = monotonicUptime()
        activeBackgroundGraceSeconds = effectiveGrace
        backgroundGraceExpired = false
        for connection in connections.values where connection.remoteDesktop.hasActiveOrPendingSession {
            connection.remoteDesktop.enterBackgroundGrace(graceSeconds: effectiveGrace)
        }
        beginSystemBackgroundLease()
        backgroundGraceTask?.cancel()
        backgroundGraceTask = Task { @MainActor [weak self] in
            let ns = UInt64(effectiveGrace * 1_000_000_000)
            do { try await Task.sleep(nanoseconds: ns) } catch { return }
            self?.expireBackgroundGrace()
        }
    }
    func activateForeground() {
        backgroundGraceTask?.cancel()
        backgroundGraceTask = nil
        endSystemBackgroundLease()
        let returningFromBackground = wasAppBackgrounded
        let elapsed = (returningFromBackground && backgroundEnteredAtUptime > 0)
            ? max(0, monotonicUptime() - backgroundEnteredAtUptime)
            : 0
        let graceExpired = returningFromBackground && (backgroundGraceExpired || elapsed >= activeBackgroundGraceSeconds)
        wasAppBackgrounded = false
        backgroundEnteredAtUptime = 0
        backgroundGraceExpired = false
        transportForeground = true
        // Wake or force-reconnect transports BEFORE resuming Remote Desktop / Stage so
        // probing flags or socket teardown take effect before any wake keyframe request runs.
        for (id, connection) in connections {
            connection.setTransportForeground(true)
            if returningFromBackground, started.contains(id), id != selectedHostId {
                connection.wakeTransportOnForeground(
                    probeExistingSocket: !graceExpired,
                    forceReconnect: graceExpired
                )
            }
        }
        emptyConnection.setTransportForeground(true)
        if returningFromBackground {
            resumeForeground(forceReconnect: graceExpired)
        }
        for connection in connections.values {
            connection.remoteDesktop.resumeFromBackground(forceExpired: graceExpired)
        }
    }
    private func expireBackgroundGrace() {
        backgroundGraceTask?.cancel()
        backgroundGraceTask = nil
        if wasAppBackgrounded {
            backgroundGraceExpired = true
            transportForeground = false
            for connection in connections.values {
                connection.remoteDesktop.flushBackgroundStop()
                connection.setTransportForeground(false)
            }
            emptyConnection.setTransportForeground(false)
        }
        endSystemBackgroundLease()
    }
    private func beginSystemBackgroundLease() {
        #if canImport(UIKit)
        endSystemBackgroundLease()
        backgroundTaskId = UIApplication.shared.beginBackgroundTask(withName: "OrbisConnectionKeepAlive") { [weak self] in
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    self?.expireBackgroundGrace()
                }
            } else {
                DispatchQueue.main.sync {
                    MainActor.assumeIsolated {
                        self?.expireBackgroundGrace()
                    }
                }
            }
        }
        #endif
    }
    private func endSystemBackgroundLease() {
        #if canImport(UIKit)
        guard backgroundTaskId != .invalid else { return }
        let id = backgroundTaskId
        backgroundTaskId = .invalid
        UIApplication.shared.endBackgroundTask(id)
        #endif
    }
    var isSyncing: Bool { activeConnection.isSyncing }
    var activatingSessionId: String? { activeConnection.activatingSessionId }
    var browse: DirectoryBrowse? { activeConnection.browse }
    var commands: [String: [SlashCommand]] { activeConnection.commands }
    var supportedAgents: [String]? { activeConnection.supportedAgents }
    var sessionConfigurationSupported: Bool { activeConnection.sessionConfigurationSupported }
    var openClawNegotiated: Bool { activeConnection.openClawNegotiated }
    var agyNegotiated: Bool { activeConnection.agyNegotiated }
    var agyDesktopNegotiated: Bool { activeConnection.agyDesktopNegotiated }
    var agyDesktopArchiveNegotiated: Bool { activeConnection.agyDesktopArchiveNegotiated }
    var geminiWebNegotiated: Bool { activeConnection.geminiWebNegotiated }
    var extAgentsNegotiated: Bool { activeConnection.extAgentsNegotiated }
    var customAgents: [AgentCatalog.CustomAgentSpec] { activeConnection.customAgents }
    func supportsSessionConfiguration(for agent: String) -> Bool { activeConnection.supportsSessionConfiguration(for: agent) }
    var sessionConfiguration: SessionConfigurationSnapshot? { activeConnection.sessionConfiguration }
    var sessionConfigurationValues: SessionConfigurationValues { activeConnection.sessionConfigurationValues }
    var sessionConfigurationRequest: String? { activeConnection.sessionConfigurationRequest }
    var sessionConfigurationError: String? { activeConnection.sessionConfigurationError }
    var sessionLaunchError: String? { activeConnection.sessionLaunchError }
    func loadSessionConfiguration(agent: String, cwd: String) { activeConnection.loadSessionConfiguration(agent: agent, cwd: cwd) }
    func saveSessionConfiguration(_ values: SessionConfigurationValues) { activeConnection.saveSessionConfiguration(values) }
    var launchableAgents: [String]? { activeConnection.launchableAgents }
    var codexDesktop: CodexDesktopAttach? { activeConnection.codexDesktop }
    var agyDesktop: CodexDesktopAttach? { activeConnection.agyDesktop }
    var geminiWeb: GeminiWebAttach? { activeConnection.geminiWeb }
    var drafts: [String: String] { activeConnection.drafts }
    var draftRevision: Int { activeConnection.draftRevision }
    var pathRTT: Double? { activeConnection.pathRTT }
    var activationRevision: Int { activeConnection.activationRevision }
    var pendingActionIds: Set<String> { activeConnection.pendingActionIds }
    var actionFeedback: String? { activeConnection.actionFeedback }
    var workingBranches: [String: WorkingBranch] { activeConnection.workingBranches }
    func voiceWorkspaceContext(runtimeId: String? = nil) -> OrbisVoiceWorkspaceContext {
        activeConnection.voiceWorkspaceContext(runtimeId: runtimeId)
    }
    func refreshVoiceWorkspaceContext(runtimeId: String? = nil) {
        activeConnection.refreshVoiceWorkspaceContext(runtimeId: runtimeId)
    }
    var entryPreview: EntryPreview? { activeConnection.entryPreview }
    var historyRevision: Int { activeConnection.historyRevision }
    var interactions: [String: [InteractionRequest]] { activeConnection.interactions }
    func respondingRequestIds(_ runtimeId: String) -> Set<String> { activeConnection.respondingRequestIds(runtimeId) }
    func interactionStatus(_ runtimeId: String) -> (text: String, pending: Bool)? {
        activeConnection.interactionStatus(runtimeId).map { ($0.text, $0.pending) }
    }
    func configStatus(_ runtimeId: String, setting: String) -> (label: String, mark: String)? { activeConnection.configStatus(runtimeId, setting: setting) }
    func sessionConfigFailure(_ runtimeId: String) -> SessionConfigFailure? { activeConnection.sessionConfigFailure(runtimeId) }
    func sessionModelPresentation(_ runtime: RuntimeSummary) -> SessionModelPresentation {
        activeConnection.sessionModelPresentation(runtime)
    }
    var queuedMessages: [String: [QueuedMessage]] { activeConnection.queuedMessages }
    func unconfirmedQueueCancellations(_ runtimeId: String) -> Set<String> { activeConnection.unconfirmedQueueCancellations(runtimeId) }
    var pendingSends: PendingSendOutbox { activeConnection.pendingSends }
    var hasOlderHistory: [String: Bool] { activeConnection.hasOlderHistory }
    var historyLoading: Set<String> { activeConnection.historyLoading }
    var sessionOperationErrors: [String: String] { activeConnection.sessionOperationErrors }
    var historyErrors: [String: String] { activeConnection.historyErrors }
    var historyPageRevision: Int { activeConnection.historyPageRevision }
    var currentProviders: [String: String] { activeConnection.currentProviders }
    var connectionEvents: [String] { activeConnection.connectionEvents }
    var selectedHost: HostPairing? { pairings.first { $0.hostId == selectedHostId } }
    var selectedRuntime: RuntimeSummary? { activeConnection.selectedRuntime }
    var canSend: Bool { activeConnection.canSend }
    func displayName(_ runtime: RuntimeSummary) -> String { activeConnection.displayName(runtime) }
    func displayName(_ session: SessionSummary) -> String { activeConnection.displayName(session) }
    func draft(for runtime: RuntimeSummary) -> String { activeConnection.draft(for: runtime) }
    func editDraft(_ text: String, for runtime: RuntimeSummary, persist: Bool = true) {
        activeConnection.editDraft(text, for: runtime, persist: persist)
    }
    func saveDraft(_ text: String, for runtime: RuntimeSummary) { activeConnection.saveDraft(text, for: runtime) }
    func refreshWorkingBranch() { activeConnection.refreshWorkingBranch() }
    func loadMenuOptions(runtimeId: String, name: String) { activeConnection.loadMenuOptions(runtimeId: runtimeId, name: name) }
    func cancelMenuOptions(runtimeId: String, name: String) { activeConnection.cancelMenuOptions(runtimeId: runtimeId, name: name) }
    func previewEntry(_ entryId: String) { activeConnection.previewEntry(entryId) }
    @discardableResult func openCachedSession(_ session: SessionSummary) -> Bool {
        let opened = activeConnection.openCachedSession(session)
        if opened { chatScreens.refresh() }
        return opened
    }
    func selectCachedBranch(_ leafId: String) { activeConnection.selectCachedBranch(leafId) }
    func dismissPreview() { activeConnection.dismissPreview() }
    func userMessageRewindOptions(for runtime: RuntimeSummary) -> [String: RuntimeOption] { activeConnection.userMessageRewindOptions(for: runtime) }
    func moveHistory(to option: RuntimeOption, fallbackText: String? = nil) -> Bool { activeConnection.moveHistory(to: option, fallbackText: fallbackText) }
    func respond(_ request: InteractionRequest, response: [String: Any]) -> Bool { activeConnection.respond(request, response: response) }
    func refresh() { activeConnection.refresh() }
    func reconcileCatalog() { activeConnection.reconcileCatalog() }
    func reconcileHistoryWindow() { activeConnection.reconcileHistoryWindow() }
    func resumeForeground(forceReconnect: Bool = false) { activeConnection.resumeForeground(forceReconnect: forceReconnect) }
    func setHistoryWindowVisible(_ visible: Bool) {
        historyWindowVisible = visible
        activeConnection.setHistoryWindowVisible(visible)
    }
    func loadOlderHistory() -> Bool { activeConnection.loadOlderHistory() }
    func activate(_ session: SessionSummary, codexLaunchMode: CodexLaunchMode? = nil) { activeConnection.activate(session, codexLaunchMode: codexLaunchMode) }
    func producesMessage(_ command: SlashCommand) -> Bool { activeConnection.selectedRuntime.map { activeConnection.producesMessage(command, runtime: $0) } ?? false }
    var launching: HostConnection.LaunchState? { activeConnection.launching }
    var isLaunchPage: Bool { activeConnection.isLaunchPage }
    func retryLaunch() { activeConnection.retryLaunch() }
    func stopFollowingLaunch() { activeConnection.stopFollowingLaunch() }
    func noteComposerFocus(_ focused: Bool) { activeConnection.noteComposerFocus(focused) }
    func takeComposerFocus(_ runtimeId: String) -> Bool { activeConnection.takeComposerFocus(runtimeId) }
    func createSession(agentKind: String, cwd: String) { activeConnection.createSession(agentKind: agentKind, cwd: cwd) }
    func createSession(agentKind: String, cwd: String, firstMessage: String) -> Bool { activeConnection.createSession(agentKind: agentKind, cwd: cwd, firstMessage: firstMessage) }
    #if DEBUG
    func createCaptureSession(agentKind: String, cwd: String) { activeConnection.createCaptureSession(agentKind: agentKind, cwd: cwd) }
    #endif
    @discardableResult
    func archive(_ session: SessionSummary, archived: Bool) -> Bool { activeConnection.archive(session, archived: archived) }
    func browseDirectory(_ path: String? = nil) { activeConnection.browseDirectory(path) }
    func dismissBrowse() { activeConnection.dismissBrowse() }
    func executeSlash(_ name: String, args: String = "", composerDraft: String? = nil) -> Bool {
        activeConnection.executeSlash(name, args: args, composerDraft: composerDraft)
    }
    func closeRuntimes(hostId: String, runtimeIds: Set<String>, plan: RuntimeClosePlan? = nil, confirmed: Bool = false) -> Set<String> {
        connections[hostId]?.closeRuntimes(runtimeIds, plan: plan, confirmed: confirmed) ?? []
    }
    func canUpdatePermission(settingId: String, value: String) -> Bool { activeConnection.canUpdatePermission(settingId: settingId, value: value) }
    @discardableResult func updatePermission(settingId: String, value: String) -> Bool { activeConnection.updatePermission(settingId: settingId, value: value) }
    func sendMessage(_ text: String, delivery: String? = nil, attachmentIds: Set<String> = []) -> Bool { activeConnection.sendMessage(text, delivery: delivery, attachmentIds: attachmentIds) }
    func cancelQueuedMessage(_ queueId: String) -> Bool { activeConnection.cancelQueuedMessage(queueId) }
    func dismissNotification(runtimeId: String, notificationId: String) { activeConnection.dismissNotification(runtimeId: runtimeId, notificationId: notificationId) }
    @discardableResult func resendPendingSend(_ messageId: String) -> Bool { activeConnection.resendPendingSend(messageId) }
    func restorePendingSend(_ messageId: String) -> String? { activeConnection.restorePendingSend(messageId) }
    func discardPendingSend(_ messageId: String) { activeConnection.discardPendingSend(messageId) }
    func queuePanelItems(_ runtimeId: String) -> [QueuedMessage] { activeConnection.queuePanelItems(runtimeId) }
    @discardableResult func stopRuntime() -> Bool { activeConnection.stopRuntime() }
    func currentProvider(for kind: String) -> String? { activeConnection.currentProvider(for: kind) }
    func agentKind(_ runtime: RuntimeSummary) -> String? { activeConnection.agentKind(runtime) }
    func providerMismatch(_ session: SessionSummary) -> String? { activeConnection.providerMismatch(session) }
    var supportsHostResources: Bool { activeConnection.supportsHostResources }
    var resourceSnapshot: HostResourceSnapshotUi? { activeConnection.resourceSnapshot }
    var resourcesLoading: Bool { activeConnection.resourcesLoading }
    var resourceActionBusy: Bool { activeConnection.resourceActionBusy }
    var resourceError: String? { activeConnection.resourceError }
    func refreshHostResources() { activeConnection.refreshHostResources() }
    func performHostResourceAction(_ action: [String: Any]) { activeConnection.performHostResourceAction(action) }
    func clearResourceError() { activeConnection.clearResourceError() }
    var supportsRemoteDesktop: Bool { activeConnection.supportsRemoteDesktop }
    var supportsDesktopStage: Bool { activeConnection.supportsDesktopStage }
    var supportsDesktopNotifications: Bool { activeConnection.supportsDesktopNotifications }
    var desktopCapabilitiesConfirmed: Bool { activeConnection.desktopCapabilitiesConfirmed }
    var lastConfirmedRemoteDesktop: Bool? { activeConnection.lastConfirmedRemoteDesktop }
    var canOpenRemoteDesktop: Bool { activeConnection.canOpenRemoteDesktop }
    var remoteDesktop: RemoteDesktopController { activeConnection.remoteDesktop }
    var supportsHostBot: Bool { activeConnection.supportsHostBot }
    var supportsHostBotConnectors: Bool { activeConnection.supportsHostBotConnectors }
    var connectorTestBusy: Bool { activeConnection.connectorTestBusy }
    var connectorTestResult: BotConnectorTestResultUi? { activeConnection.connectorTestResult }
    var generatedWebhookSecret: String? { activeConnection.generatedWebhookSecret }
    var supportsHostBotSchedules: Bool { activeConnection.supportsHostBotSchedules }
    var botSnapshot: HostBotSnapshotUi? { activeConnection.botSnapshot }
    var botBusy: Bool { activeConnection.botBusy }
    var botError: String? { activeConnection.botError }
    var botResultSequence: Int { activeConnection.botResultSequence }
    var botPoolRefreshSequence: Int { activeConnection.botPoolRefreshSequence }
    var botLastResultStatus: String? { activeConnection.botLastResultStatus }
    func refreshHostBot() { activeConnection.refreshHostBot() }
    func selectHostBot(_ botId: String) { let rev = chatScreens.captureRevision; activeConnection.selectHostBot(botId); if chatScreens.captureRevision == rev { chatScreens.refresh() } }
    func createHostBot(name: String? = nil, templateId: String? = nil, soul: String? = nil, avatarColor: String? = nil, avatarId: String? = nil, projectDirs: [String]? = nil, engineKind: String? = nil) {
        activeConnection.createHostBot(name: name, templateId: templateId, soul: soul, avatarColor: avatarColor, avatarId: avatarId, projectDirs: projectDirs, engineKind: engineKind)
    }
    func deleteHostBot(_ botId: String) { activeConnection.deleteHostBot(botId) }
    func openHostBot(prompt: String? = nil, completion: ((String?) -> Void)? = nil) { activeConnection.openHostBot(prompt: prompt, completion: completion) }
    func configureHostBot(expectedRevision: Int, soul: String? = nil, memory: String? = nil, memoryTopics: [HostBotMemoryTopicPatch]? = nil, decisionMode: String? = nil, allowApprovalDelegation: Bool? = nil, autoTidyUp: Bool? = nil, lookAroundEnabled: Bool? = nil, lookAroundIntervalMinutes: Int? = nil, modelId: String? = nil, thinkingLevel: String? = nil, avatarId: String? = nil, projectDirs: [String]? = nil, codexWorkerPermissions: [String: String]? = nil, engineKind: String? = nil, dispatchPool: BotDispatchPoolConfigUi? = nil) {
        activeConnection.configureHostBot(expectedRevision: expectedRevision, soul: soul, memory: memory, memoryTopics: memoryTopics, decisionMode: decisionMode, allowApprovalDelegation: allowApprovalDelegation, autoTidyUp: autoTidyUp, lookAroundEnabled: lookAroundEnabled, lookAroundIntervalMinutes: lookAroundIntervalMinutes, modelId: modelId, thinkingLevel: thinkingLevel, avatarId: avatarId, projectDirs: projectDirs, codexWorkerPermissions: codexWorkerPermissions, engineKind: engineKind, dispatchPool: dispatchPool)
    }
    func resetHostBotSession() { activeConnection.resetHostBotSession() }
    func upsertBotConnector(_ connector: [String: Any]) { activeConnection.upsertBotConnector(connector) }
    func removeBotConnector(_ connectorId: String) { activeConnection.removeBotConnector(connectorId) }
    func testBotConnector(connectorId: String? = nil, connector: [String: Any]? = nil) { activeConnection.testBotConnector(connectorId: connectorId, connector: connector) }
    func clearConnectorTestResult() { activeConnection.clearConnectorTestResult() }
    func dismissGeneratedWebhookSecret() { activeConnection.dismissGeneratedWebhookSecret() }
    var closingWorkbenchCards: Set<WorkbenchCloseTarget> { activeConnection.closingWorkbenchCards }
    @discardableResult
    func closeWorkbenchCards(_ plan: WorkbenchClosePlan, confirmed: Bool = false) -> Bool {
        activeConnection.closeWorkbenchCards(plan, confirmed: confirmed)
    }
    func dismissHostBotItem(itemId: String? = nil, clearCompleted: Bool? = nil) { activeConnection.dismissHostBotItem(itemId: itemId, clearCompleted: clearCompleted) }
    func watchHostBotSession(runtimeId: String, watch: Bool) { activeConnection.watchHostBotSession(runtimeId: runtimeId, watch: watch) }
    func respondHostBotAction(itemId: String, actionRequestId: String, decision: String, optionId: String? = nil, note: String? = nil) {
        activeConnection.respondHostBotAction(itemId: itemId, actionRequestId: actionRequestId, decision: decision, optionId: optionId, note: note)
    }
    func respondHostBotDecision(decisionId: String, action: String, optionIds: [String]? = nil, note: String? = nil) {
        activeConnection.respondHostBotDecision(decisionId: decisionId, action: action, optionIds: optionIds, note: note)
    }
    func controlHostBot(action: String, itemId: String? = nil, groupId: String? = nil, nodeId: String? = nil, memoryEntry: String? = nil, force: Bool? = nil, agentKind: String? = nil) {
        activeConnection.controlHostBot(action: action, itemId: itemId, groupId: groupId, nodeId: nodeId, memoryEntry: memoryEntry, force: force, agentKind: agentKind)
    }
    func upsertBotSchedule(_ draft: BotScheduleUpsertDraft, botId: String? = nil) {
        activeConnection.upsertBotSchedule(draft, botId: botId)
    }
    func toggleBotSchedule(scheduleId: String, enabled: Bool, botId: String? = nil) {
        activeConnection.toggleBotSchedule(scheduleId: scheduleId, enabled: enabled, botId: botId)
    }
    func deleteBotSchedule(scheduleId: String, botId: String? = nil) {
        activeConnection.deleteBotSchedule(scheduleId: scheduleId, botId: botId)
    }
    func runBotScheduleNow(scheduleId: String, botId: String? = nil) {
        activeConnection.runBotScheduleNow(scheduleId: scheduleId, botId: botId)
    }
    func advanceSessionSyncs(now: Date = Date()) { activeConnection.advanceSessionSyncs(now: now) }
    func waitForPendingEvents() async {
        for connection in Array(connections.values) { await connection.waitForPendingEvents() }
        await activeConnection.waitForScreenPublications()
        await chatScreens.waitForPending()
        // Let observed Host changes publish their whole menu snapshot before this
        // explicit refresh consumes the same menu diff. Otherwise a fast test-side
        // refresh can clear the diff while the scheduled objectWillChange is pending.
        while publicationScheduled { await Task.yield() }
        refreshScreenPublications()
        await chatScreens.waitForPending()
        while !cleanupTasks.isEmpty { for task in Array(cleanupTasks.values) { await task.value } }
    }
}
