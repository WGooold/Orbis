import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

#if DEBUG
import CryptoKit

private final class DebugEphemeralSecureStore: SecureStorage {
    private let identity = DeviceIdentity.generate()
    private var storedPairings: [HostPairing] = []
    func deviceIdentity() throws -> DeviceIdentity { identity }
    func savePairings(_ pairings: [HostPairing]) throws { storedPairings = pairings }
    func pairings() -> [HostPairing] { storedPairings }
    func confirmedPairings() -> [HostPairing]? { storedPairings }
}
#endif

@main
struct OrbisApp: App {
    @UIApplicationDelegateAdaptor(OrbisAppDelegate.self) private var appDelegate
    @StateObject private var store = OrbisStore()
    @StateObject private var liveActivities = LiveActivityCoordinator.shared
    // Publishes only when a display preference changes (PERF-12); `@AppStorage` here would
    // re-evaluate the window on every defaults write.
    @ObservedObject private var display = OrbisDisplaySettings.shared
    @Environment(\.scenePhase) private var scenePhase
    init() {
        OrbisAppearance.migrate()
        OrbisChatPreferences.migrate()
        AppLocalization.shared.configure()
        #if DEBUG
        if PushLifecycleProbe.phase != nil {
            _store = StateObject(wrappedValue: OrbisStore(secure: SecureStore(testNamespace: PushLifecycleProbe.scope), autoConnect: false, preferences: nil))
            return
        }
        if ProcessInfo.processInfo.arguments.contains("--preview-reset-design") {
            UserDefaults.standard.set("mist", forKey: "orbis.appearance")
            UserDefaults.standard.set("light", forKey: "orbis.colorMode")
            UserDefaults.standard.set("codex", forKey: "orbis.lastDraftAgent")
            UserDefaults.standard.removeObject(forKey: OrbisChatPreferences.showToolOutputKey)
            UserDefaults.standard.removeObject(forKey: OrbisChatPreferences.showPromptSuggestionsKey)
            OrbisDisplaySettings.shared.setShowToolOutput(true)
            OrbisDisplaySettings.shared.setShowPromptSuggestions(true)
            OrbisAppModePreference.shared.select(ProcessInfo.processInfo.arguments.contains("--preview-host-bot") ? .bot : .classic)
        }
        if ProcessInfo.processInfo.arguments.contains(where: { $0.hasPrefix("--preview-screen=") }),
           let defaults = UserDefaults(suiteName: "orbis.preview.language") {
            AppLocalization.shared.configure(defaults: defaults)
            if let argument = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--preview-language=") }) {
                let choice = String(argument.dropFirst("--preview-language=".count))
                if choice != "preserve" { AppLocalization.shared.select(.preference(choice)) }
            }
        }
        if let argument = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--preview-screen=") }),
           let screen = argument.split(separator: "=").last {
            _store = StateObject(wrappedValue: makePreviewStore(screen: String(screen)))
        } else if ProcessInfo.processInfo.environment["ORBIS_DEBUG_PERSIST_AUTOPAIR"] != "1"
                    && (ProcessInfo.processInfo.environment["ORBIS_DEBUG_AUTOPAIR_QRS_B64"] != nil
                        || ProcessInfo.processInfo.environment["ORBIS_DEBUG_AUTOPAIR_QR_B64"] != nil
                        || ProcessInfo.processInfo.environment["ORBIS_DEBUG_AUTOPAIR_QR"] != nil
                        || ProcessInfo.processInfo.environment["ORBIS_DEBUG_P2P_HARNESS_URL"] != nil) {
            _store = StateObject(wrappedValue: OrbisStore(secure: DebugEphemeralSecureStore()))
        }
        #endif
    }
    var body: some Scene {
        WindowGroup {
            windowContent.modifier(OrbisDisplayPreferences()).environment(\.orbisStoreReference, store)
        }
    }
    @ViewBuilder private var windowContent: some View {
            #if DEBUG
            if PushLifecycleProbe.phase != nil {
                PushLifecycleProbeView()
            } else if ProcessInfo.processInfo.arguments.contains("--preview-screen=math") {
                MathRenderingPreview().environmentObject(store)
                    .preferredColorScheme(ProcessInfo.processInfo.arguments.contains("--preview-dark") ? .dark : .light)
            } else if ProcessInfo.processInfo.arguments.contains("--preview-screen=disclosure") {
                DisclosurePerformancePreview()
            } else if ProcessInfo.processInfo.arguments.contains("--preview-screen=reveal") {
                StreamingRevealPreview().environmentObject(store)
            } else if ProcessInfo.processInfo.arguments.contains("--preview-screen=reply-motion") {
                ReplyCardMotionPreview().environmentObject(store)
                    .preferredColorScheme(ProcessInfo.processInfo.arguments.contains("--preview-dark") ? .dark : .light)
            } else if ProcessInfo.processInfo.arguments.contains("--preview-screen=history-status-motion") {
                HistoryStatusMotionPreview()
                    .preferredColorScheme(.light)
            } else if ProcessInfo.processInfo.arguments.contains("--preview-screen=feedback") {
                ActionFeedbackPreview()
                    .preferredColorScheme(ProcessInfo.processInfo.arguments.contains("--preview-dark") ? .dark : .light)
            } else if ProcessInfo.processInfo.arguments.contains("--preview-screen=remote-desktop") {
                RemoteDesktopPreview().environmentObject(store)
                    .preferredColorScheme(ProcessInfo.processInfo.arguments.contains("--preview-dark") ? .dark : .light)
            } else {
                appContent
            }
            #else
            appContent
            #endif
    }
    private var appContent: some View {
        ContentView().environmentObject(store)
            .preferredColorScheme(preferredScheme)
            .environment(\.locale, AppLocalization.shared.locale)
            .environment(\.layoutDirection, .leftToRight)
            .task {
                prepareReplyNotifications()
                Task.detached { SecureStore.shared.deleteRetiredVoiceCleanupAPIConfig() }
                #if DEBUG
                if ProcessInfo.processInfo.environment["ORBIS_DEBUG_SEED_PASTEBOARD_IMAGE"] == "1" {
                    let renderer = UIGraphicsImageRenderer(size: CGSize(width: 320, height: 180))
                    UIPasteboard.general.image = renderer.image { ctx in
                        UIColor(red: 0.14, green: 0.36, blue: 0.78, alpha: 1.0).setFill()
                        ctx.fill(CGRect(x: 0, y: 0, width: 320, height: 180))
                        UIColor.white.setFill()
                        ctx.fill(CGRect(x: 20, y: 20, width: 280, height: 140))
                    }
                }
                if let harnessURL = ProcessInfo.processInfo.environment["ORBIS_DEBUG_P2P_HARNESS_URL"],
                   !harnessURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    DebugP2PSimulatorHarness.startIfNeeded(baseURLString: harnessURL, store: store)
                }
                if store.pairings.isEmpty {
                    if let multiB64 = ProcessInfo.processInfo.environment["ORBIS_DEBUG_AUTOPAIR_QRS_B64"],
                       let decodedMulti = Data(base64Encoded: multiB64.trimmingCharacters(in: .whitespacesAndNewlines)),
                       let multiText = String(data: decodedMulti, encoding: .utf8) {
                        let qrs = multiText
                            .split(whereSeparator: \.isNewline)
                            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                            .filter { !$0.isEmpty }
                        for (idx, qr) in qrs.enumerated() {
                            if idx > 0 {
                                for _ in 0..<120 where store.isPairing {
                                    try? await Task.sleep(nanoseconds: 50_000_000)
                                }
                            }
                            store.pair(from: qr)
                        }
                    } else if let b64 = ProcessInfo.processInfo.environment["ORBIS_DEBUG_AUTOPAIR_QR_B64"],
                       let decoded = Data(base64Encoded: b64.trimmingCharacters(in: .whitespacesAndNewlines)),
                       let qrText = String(data: decoded, encoding: .utf8),
                       !qrText.isEmpty {
                        store.pair(from: qrText)
                    } else if let autoPairQR = ProcessInfo.processInfo.environment["ORBIS_DEBUG_AUTOPAIR_QR"],
                              !autoPairQR.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        store.pair(from: autoPairQR)
                    }
                }
                #endif
            }
            .onChange(of: store.pairings) { _, _ in prepareReplyNotifications() }
            .onChange(of: AppLocalization.shared.language) { _, _ in prepareReplyNotifications() }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active {
                    AppLocalization.shared.refreshSystemLanguage(); prepareReplyNotifications()
                } else {
                    liveActivities.setForeground(false)
                    ReplyCompletionNotifications.shared.setForeground(false)
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: NSLocale.currentLocaleDidChangeNotification)) { _ in
                AppLocalization.shared.refreshSystemLanguage()
            }
    }
    private func prepareReplyNotifications() {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains(where: { $0.hasPrefix("--preview-screen=") })
            || (ProcessInfo.processInfo.environment["ORBIS_DEBUG_PERSIST_AUTOPAIR"] != "1"
                && (ProcessInfo.processInfo.environment["ORBIS_DEBUG_AUTOPAIR_QRS_B64"] != nil
                    || ProcessInfo.processInfo.environment["ORBIS_DEBUG_AUTOPAIR_QR_B64"] != nil
                    || ProcessInfo.processInfo.environment["ORBIS_DEBUG_AUTOPAIR_QR"] != nil
                    || ProcessInfo.processInfo.environment["ORBIS_DEBUG_P2P_HARNESS_URL"] != nil)) {
            return
        }
        #endif
        OrbisAppDelegate.updatePairings(store.pairings)
        ReplyCompletionNotifications.shared.bind(store, foreground: scenePhase == .active)
        liveActivities.bind(store, foreground: scenePhase == .active)
        if !store.pairings.isEmpty {
            ReplyCompletionNotifications.shared.prepare()
        }
    }
    private var preferredScheme: ColorScheme? {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--preview-dark") { return .dark }
        #endif
        return display.colorMode == "light" ? .light : display.colorMode == "dark" ? .dark : nil
    }
}

#if DEBUG
@MainActor
private enum DebugP2PSimulatorHarness {
    private static var started = false

    static func startIfNeeded(baseURLString: String, store: OrbisStore) {
        guard !started else { return }
        let trimmed = baseURLString.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let nextURL = URL(string: "\(trimmed)/next"),
              let resultURL = URL(string: "\(trimmed)/result") else { return }
        started = true
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 30
        let session = URLSession(configuration: config)

        Task { @MainActor in
            while !Task.isCancelled {
                do {
                    var req = URLRequest(url: nextURL)
                    req.httpMethod = "GET"
                    let (data, resp) = try await session.data(for: req)
                    guard let http = resp as? HTTPURLResponse, http.statusCode == 200,
                          let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                          let op = obj["op"] as? String else {
                        try? await Task.sleep(nanoseconds: 150_000_000)
                        continue
                    }
                    if op == "noop" {
                        try? await Task.sleep(nanoseconds: 120_000_000)
                        continue
                    }
                    let cmdId = (obj["id"] as? String) ?? UUID().uuidString
                    let reply = await executeCommand(id: cmdId, op: op, payload: obj, store: store)
                    await postResult(reply, to: resultURL, session: session)
                } catch {
                    try? await Task.sleep(nanoseconds: 200_000_000)
                }
            }
        }
    }

    private static func postResult(_ payload: [String: Any], to url: URL, session: URLSession) async {
        guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return }
        for _ in 0..<5 {
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = body
            if let (_, resp) = try? await session.data(for: req),
               let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) {
                return
            }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
    }

    private static func executeCommand(
        id: String,
        op: String,
        payload: [String: Any],
        store: OrbisStore
    ) async -> [String: Any] {
        switch op {
        case "status":
            return [
                "id": id,
                "ok": true,
                "selectedHostId": store.selectedHostId as Any,
                "activePath": (store.activePath ?? "relay"),
                "rawActivePath": store.activePath as Any,
                "transfersConnected": store.transfers.isConnected,
                "pairedHostIds": store.pairings.map(\.hostId),
            ]
        case "select_host":
            guard let hostId = payload["hostId"] as? String, !hostId.isEmpty else {
                return ["id": id, "ok": false, "error": "missing_hostId"]
            }
            store.selectHost(hostId)
            try? await Task.sleep(nanoseconds: 100_000_000)
            return [
                "id": id,
                "ok": store.selectedHostId == hostId,
                "selectedHostId": store.selectedHostId as Any,
                "activePath": (store.activePath ?? "relay"),
                "transfersConnected": store.transfers.isConnected,
            ]
        case "unpair":
            if let hostId = payload["hostId"] as? String, !hostId.isEmpty {
                store.unpair(hostId: hostId)
            } else {
                for h in store.pairings.map(\.hostId) {
                    store.unpair(hostId: h)
                }
            }
            try? await Task.sleep(nanoseconds: 200_000_000)
            return [
                "id": id,
                "ok": true,
                "pairedHostIds": store.pairings.map(\.hostId),
            ]
        case "pair":
            guard let rawQR = payload["qr"] as? String, !rawQR.isEmpty else {
                return ["id": id, "ok": false, "error": "missing_qr"]
            }
            let parsedHostId: String
            do {
                parsedHostId = try PairingQR.parse(rawQR.trimmingCharacters(in: .whitespacesAndNewlines)).hostId
            } catch {
                return ["id": id, "ok": false, "error": "invalid_qr:\(error.localizedDescription)"]
            }
            if store.pairings.contains(where: { $0.hostId == parsedHostId }) {
                store.unpair(hostId: parsedHostId)
                try? await Task.sleep(nanoseconds: 150_000_000)
            }
            for _ in 0..<200 where store.isPairing {
                try? await Task.sleep(nanoseconds: 50_000_000)
            }
            store.pair(from: rawQR)
            for _ in 0..<400 where store.isPairing {
                try? await Task.sleep(nanoseconds: 50_000_000)
            }
            if let err = store.pairingError {
                return ["id": id, "ok": false, "error": err]
            }
            guard store.pairings.contains(where: { $0.hostId == parsedHostId }) else {
                return ["id": id, "ok": false, "error": "pairing_missing_after_completion"]
            }
            store.selectHost(parsedHostId)
            for _ in 0..<400 {
                if store.selectedHostId == parsedHostId && store.transfers.isConnected {
                    break
                }
                try? await Task.sleep(nanoseconds: 50_000_000)
            }
            await store.transfers.waitForPendingIO()
            return [
                "id": id,
                "ok": store.transfers.isConnected,
                "hostId": parsedHostId,
                "activePath": (store.activePath ?? "relay"),
                "transfersConnected": store.transfers.isConnected,
            ]
        case "download":
            guard let remotePath = payload["remotePath"] as? String, !remotePath.isEmpty else {
                return ["id": id, "ok": false, "error": "missing_remotePath"]
            }
            let displayName = payload["displayName"] as? String
            let timeoutMs = (payload["timeoutMs"] as? Int) ?? 90_000
            for _ in 0..<200 where !store.transfers.isConnected {
                try? await Task.sleep(nanoseconds: 50_000_000)
            }
            await store.transfers.waitForPendingIO()
            let existingIds = Set(store.transfers.tasks.map(\.id))
            let startUptime = ProcessInfo.processInfo.systemUptime
            var observedPaths = [String]()
            func recordPath() {
                let cur = store.activePath ?? "relay"
                if observedPaths.last != cur {
                    observedPaths.append(cur)
                }
            }
            recordPath()
            guard store.transfers.download(path: remotePath, displayName: displayName) else {
                return [
                    "id": id,
                    "ok": false,
                    "error": store.transfers.error ?? "download_queue_rejected",
                ]
            }
            guard let newTask = store.transfers.tasks.first(where: { !existingIds.contains($0.id) }) else {
                return ["id": id, "ok": false, "error": "download_task_not_inserted"]
            }
            let taskId = newTask.id
            let deadline = ProcessInfo.processInfo.systemUptime + Double(timeoutMs) / 1000.0
            var finalTask: FileTransfer?
            while ProcessInfo.processInfo.systemUptime < deadline {
                recordPath()
                if let current = store.transfers.tasks.first(where: { $0.id == taskId }) {
                    finalTask = current
                    if !["queued", "downloading", "verifying"].contains(current.status) {
                        break
                    }
                } else {
                    break
                }
                try? await Task.sleep(nanoseconds: 35_000_000)
            }
            let elapsedMs = Int(((ProcessInfo.processInfo.systemUptime - startUptime) * 1000.0).rounded())
            await store.transfers.waitForPendingIO()
            recordPath()
            if let refreshed = store.transfers.tasks.first(where: { $0.id == taskId }) {
                finalTask = refreshed
            }
            guard let settled = finalTask else {
                return ["id": id, "ok": false, "error": "task_disappeared", "elapsedMs": elapsedMs]
            }
            guard settled.status == "completed", let localPath = settled.localPath else {
                return [
                    "id": id,
                    "ok": false,
                    "status": settled.status,
                    "error": settled.error ?? "download_not_completed:\(settled.status)",
                    "received": settled.received,
                    "size": settled.size,
                    "elapsedMs": elapsedMs,
                    "observedPaths": observedPaths,
                ]
            }
            let hashed: (Int, String)? = await Task.detached {
                guard let bytes = try? Data(contentsOf: URL(fileURLWithPath: localPath)) else { return nil }
                let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
                return (bytes.count, digest)
            }.value
            guard let (byteCount, diskSha256) = hashed else {
                return ["id": id, "ok": false, "error": "disk_read_failed:\(localPath)", "elapsedMs": elapsedMs]
            }
            let seconds = max(Double(elapsedMs) / 1000.0, 0.001)
            let mibPerSec = (Double(byteCount) / (1024.0 * 1024.0)) / seconds
            return [
                "id": id,
                "ok": true,
                "status": settled.status,
                "size": byteCount,
                "sha256": diskSha256,
                "manifestSha256": settled.sha256 as Any,
                "elapsedMs": elapsedMs,
                "mibPerSec": (mibPerSec * 100.0).rounded() / 100.0,
                "finalActivePath": (store.activePath ?? "relay"),
                "observedPaths": observedPaths,
            ]
        default:
            return ["id": id, "ok": false, "error": "unknown_op:\(op)"]
        }
    }
}
#endif
