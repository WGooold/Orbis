import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

#if DEBUG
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
            OrbisDisplaySettings.shared.setShowToolOutput(true)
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
        } else if ProcessInfo.processInfo.environment["ORBIS_DEBUG_AUTOPAIR_QRS_B64"] != nil
                    || ProcessInfo.processInfo.environment["ORBIS_DEBUG_AUTOPAIR_QR_B64"] != nil
                    || ProcessInfo.processInfo.environment["ORBIS_DEBUG_AUTOPAIR_QR"] != nil {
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
            || ProcessInfo.processInfo.environment["ORBIS_DEBUG_AUTOPAIR_QRS_B64"] != nil
            || ProcessInfo.processInfo.environment["ORBIS_DEBUG_AUTOPAIR_QR_B64"] != nil
            || ProcessInfo.processInfo.environment["ORBIS_DEBUG_AUTOPAIR_QR"] != nil {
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
        if display.stageForegroundVisible { return .dark }
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--preview-dark") { return .dark }
        #endif
        return display.colorMode == "light" ? .light : display.colorMode == "dark" ? .dark : nil
    }
}
