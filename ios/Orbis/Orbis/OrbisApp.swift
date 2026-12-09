import SwiftUI
#if canImport(UIKit)
import UIKit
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
        if ProcessInfo.processInfo.arguments.contains(where: { $0.hasPrefix("--preview-screen=") }) { return }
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
