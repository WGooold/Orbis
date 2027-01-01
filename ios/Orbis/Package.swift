// swift-tools-version: 5.9
import PackageDescription

// The same sources are compiled into the iOS app. This package lets protocol
// and state regression tests run with macOS Command Line Tools, without an iOS SDK.
let package = Package(
    name: "OrbisCore",
    platforms: [.macOS(.v14), .iOS(.v17)],
    targets: [
        .target(name: "OrbisCore", path: "Orbis", exclude: [
            "en.lproj", "zh-Hans.lproj", "InteractionMotion.swift", "PageNavigation.swift", "OrbisApp.swift", "ContentView.swift", "PairingScannerView.swift", "OrbisDesign.swift", "CloudRhythm.swift", "CloudArtwork.swift",
            "MathFragment.swift", "ChatFilePreviewView.swift", "NativeFileReader.swift", "PreviewSupport.swift", "ToolDetailView.swift", "TurnFileChangesView.swift", "DownloadView.swift", "InteractionView.swift", "SessionViews.swift", "ChatView.swift", "ChatHeaderView.swift", "ChatTranscriptView.swift", "ChatNativeTranscriptView.swift", "ChatNativeTranscriptEnvironment.swift", "ChatTranscriptInteractionState.swift", "ChatComposerView.swift", "ChatMessageRow.swift", "ChatMarkdownView.swift", "ChatConfigurationViews.swift", "StatusViews.swift", "ResourceManagerView.swift", "RemoteDesktopView.swift", "StageWorkspaceView.swift", "StageLauncherView.swift", "StagePluginDeckView.swift", "OrbisBotViews.swift", "OrbisBotCollabCanvas.swift", "ExternalImportInboxView.swift", "Orbis.Debug.entitlements", "Orbis.Release.entitlements", "HistoryBranchView.swift", "Info.plist", "Assets.xcassets"
        ], resources: [.copy("MathResources")], linkerSettings: [.linkedLibrary("sqlite3")]),
        .testTarget(name: "OrbisCoreTests", dependencies: ["OrbisCore"], path: "Tests", resources: [.copy("Fixtures")])
    ]
)
