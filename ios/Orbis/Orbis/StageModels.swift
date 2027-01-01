import Foundation
import CoreGraphics
import CryptoKit
#if canImport(UIKit)
import UIKit
#endif

/// ADR-0139 capability token advertising lightweight, event-driven Orbis Stage Core support.
let hostDesktopStageFeature = "host.desktop.stage.v1"

/// ADR-0158 capability token advertising bidirectional Stage Plugin Host & native Porcelain companion surfaces.
let hostDesktopStagePluginsFeature = "host.desktop.stage.plugins.v1"

/// Desktop OS notification capture & E2EE push capability token.
let hostDesktopNotificationsFeature = "host.desktop.notifications.v1"

/// ADR-0157 capability token advertising hardware HEVC (`ORBD` `codecCode = 3`) desktop video streaming.
let hostDesktopHevcFeature = "host.desktop.hevc.v1"

/// ADR-0157 capability token advertising Host-native `120 Hz` inertial scroll momentum physics (`velocityX`/`velocityY`).
let hostDesktopMomentumFeature = "host.desktop.momentum.v1"

func readyAdmitsDesktopStage(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(hostDesktopStageFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(hostDesktopStageFeature)
}

func readyAdmitsDesktopStagePlugins(_ ready: [String: Any]) -> Bool {
    readyAdmitsDesktopStage(ready) &&
        (ready["hostFeatures"] as? [String] ?? []).contains(hostDesktopStagePluginsFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(hostDesktopStagePluginsFeature)
}

func readyAdmitsDesktopNotifications(_ ready: [String: Any]) -> Bool {
    let hostFeatures = ready["hostFeatures"] as? [String] ?? []
    let deviceFeatures = ready["deviceFeatures"] as? [String] ?? []
    return hostFeatures.contains(hostRemoteDesktopFeature) &&
        deviceFeatures.contains(hostRemoteDesktopFeature) &&
        hostFeatures.contains(hostDesktopNotificationsFeature) &&
        deviceFeatures.contains(hostDesktopNotificationsFeature)
}

func readyAdmitsDesktopHevc(_ ready: [String: Any]) -> Bool {
    let hostFeatures = ready["hostFeatures"] as? [String] ?? []
    let deviceFeatures = ready["deviceFeatures"] as? [String] ?? []
    return hostFeatures.contains(hostRemoteDesktopFeature) &&
        deviceFeatures.contains(hostRemoteDesktopFeature) &&
        hostFeatures.contains(hostDesktopHevcFeature) &&
        deviceFeatures.contains(hostDesktopHevcFeature)
}

func readyAdmitsDesktopMomentum(_ ready: [String: Any]) -> Bool {
    let hostFeatures = ready["hostFeatures"] as? [String] ?? []
    let deviceFeatures = ready["deviceFeatures"] as? [String] ?? []
    return hostFeatures.contains(hostRemoteDesktopFeature) &&
        deviceFeatures.contains(hostRemoteDesktopFeature) &&
        hostFeatures.contains(hostDesktopMomentumFeature) &&
        deviceFeatures.contains(hostDesktopMomentumFeature)
}

// MARK: - Stage Core Protocol Types

enum RemoteDesktopStageMode: String, Equatable, CaseIterable, Sendable {
    case desktop
    case stage
}

enum RemoteDesktopStageBackend: String, Equatable, Sendable {
    case desktop
    case cgVirtualDisplay = "cg_virtual_display"
    case winIddVirtualDisplay = "win_idd_virtual_display"

    var isWindowsSuperStage: Bool {
        self == .winIddVirtualDisplay
    }
}

struct RemoteDesktopTouchPoint: Equatable, Sendable {
    let id: Int
    let normX: Double
    let normY: Double
    var pressure: Double? = nil
    var tiltX: Int? = nil
    var tiltY: Int? = nil
    var pointerType: String? = nil

    func toWireObject(includePointerType: Bool = false) -> [String: Any] {
        var out: [String: Any] = [
            "id": min(15, max(0, id)),
            "normX": RemoteDesktopInputGeometry.clampNorm(normX),
            "normY": RemoteDesktopInputGeometry.clampNorm(normY),
        ]
        if let pressure, pressure.isFinite {
            out["pressure"] = min(1.0, max(0.0, (pressure * 1000).rounded() / 1000))
        }
        if let tiltX {
            out["tiltX"] = min(90, max(-90, tiltX))
        }
        if let tiltY {
            out["tiltY"] = min(90, max(-90, tiltY))
        }
        if includePointerType, let pointerType, pointerType == "touch" || pointerType == "pen" {
            out["pointerType"] = pointerType
        }
        return out
    }
}

enum StageScrollPhase: String, Equatable, Sendable {
    case began
    case changed
    case ended
    case momentum
    case cancelled
}

struct RemoteDesktopStageViewport: Equatable, Sendable {
    let width: Double
    let height: Double
    let scale: Double

    init(width: Double, height: Double, scale: Double) {
        self.width = min(8192, max(1, width.isFinite ? width : 1))
        self.height = min(8192, max(1, height.isFinite ? height : 1))
        self.scale = min(4, max(1, scale.isFinite ? scale : 1))
    }

    func toWireObject() -> [String: Any] {
        [
            "width": (width * 10).rounded() / 10,
            "height": (height * 10).rounded() / 10,
            "scale": (scale * 100).rounded() / 100,
        ]
    }

    func isApproximatelyEqual(to other: RemoteDesktopStageViewport?) -> Bool {
        guard let other else { return false }
        return abs(width - other.width) < 1.0 &&
            abs(height - other.height) < 1.0 &&
            abs(scale - other.scale) < 0.05
    }
}

/// Cross-scene Stage overlay presentation & active foreground `UIWindowScene` token coordinator.
/// Synchronizes Stage open/minimized/dismissed state across scenes (e.g. dual-display foldables and
/// iPad multi-window) and tracks the single last-activated `UIWindowScene` token (`activeSceneId`)
/// without screen-area heuristics, timers, or high-frequency telemetry publications.
@MainActor
final class StageOverlayPresentation: ObservableObject {
    static let shared = StageOverlayPresentation()

    @Published var isMounted: Bool = false {
        didSet { syncDisplayForegroundFlag() }
    }
    @Published var isVisible: Bool = false {
        didSet { syncDisplayForegroundFlag() }
    }
    @Published private(set) var activeSceneId: ObjectIdentifier? = nil

    func present(claimingSceneId sceneId: ObjectIdentifier? = nil) {
        if let sceneId, activeSceneId != sceneId {
            activeSceneId = sceneId
        }
        if !isMounted { isMounted = true }
        if !isVisible { isVisible = true }
    }

    func minimizeToPill() {
        if isVisible { isVisible = false }
    }

    func dismiss() {
        if isVisible { isVisible = false }
        if isMounted { isMounted = false }
    }

    func claimActiveScene(_ sceneId: ObjectIdentifier) {
        if activeSceneId != sceneId {
            activeSceneId = sceneId
        }
    }

    func relinquishActiveScene(_ sceneId: ObjectIdentifier) {
        if activeSceneId == sceneId {
            activeSceneId = nil
        }
    }

    private func syncDisplayForegroundFlag() {
        let active = isMounted && isVisible
        if OrbisDisplaySettings.shared.stageForegroundVisible != active {
            OrbisDisplaySettings.shared.stageForegroundVisible = active
        }
    }
}

struct RemoteDesktopStageRect: Equatable, Sendable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct RemoteDesktopStageNormRect: Equatable, Sendable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double

    var centerNormY: Double {
        min(1000, max(0, y + height * 0.5))
    }
}

struct RemoteDesktopStageState: Equatable, Sendable {
    let mode: RemoteDesktopStageMode
    let backend: RemoteDesktopStageBackend
    let activeWindowId: String?
    let activePid: Int?
    let activeAppName: String?
    let activeBundleId: String?
    var activeDocumentPath: String? = nil
    let shownArea: RemoteDesktopStageRect?
    var privacyCoverActive: Bool? = nil
    var secondaryWindowId: String? = nil
    var secondaryPid: Int? = nil
    var secondaryAppName: String? = nil
    var splitRatio: Double? = nil
    var dpiScalePercent: Int? = nil
    var refreshRate: Int? = nil
    var nativeTouch: Bool? = nil
}

struct StageMenuItem: Identifiable, Equatable, Sendable {
    var id: String { menuPath.map(String.init).joined(separator: ".") }
    let title: String
    let menuPath: [Int]
    let enabled: Bool
    let hasSubmenu: Bool
    let isSeparator: Bool
    let checked: Bool
    let shortcut: String?
    let breadcrumb: String?
    let pinyinFull: String?
    let pinyinInitials: String?

    var pathKey: String {
        menuPath.map(String.init).joined(separator: ".")
    }
}

struct StageMenuStateSnapshot: Equatable, Sendable {
    let requestId: String
    let sessionId: String
    let pid: Int?
    let appName: String?
    let parentPath: [Int]?
    let items: [StageMenuItem]
    let error: String?
}

struct StageMenuInvokeResult: Equatable, Sendable {
    let requestId: String
    let sessionId: String
    let ok: Bool
    let triggeredTitle: String?
    let error: String?
}

struct StageLauncherWindow: Identifiable, Equatable, Sendable {
    var id: String { windowId }
    let windowId: String
    let pid: Int
    let appName: String
    let bundleId: String?
    let title: String
    let displayId: String?
    let bounds: RemoteDesktopStageRect
    let isFocused: Bool
    let isMinimized: Bool
    let isHidden: Bool
    let pinyinFull: String?
    let pinyinInitials: String?
    let iconPngBase64: String?
    let thumbnailJpegBase64: String?

    var canonicalAppKey: String {
        if let bundleId, !bundleId.isEmpty { return bundleId }
        return "\(appName)#\(pid)"
    }

    func withIconPngBase64(_ nextIcon: String?) -> StageLauncherWindow {
        StageLauncherWindow(
            windowId: windowId,
            pid: pid,
            appName: appName,
            bundleId: bundleId,
            title: title,
            displayId: displayId,
            bounds: bounds,
            isFocused: isFocused,
            isMinimized: isMinimized,
            isHidden: isHidden,
            pinyinFull: pinyinFull,
            pinyinInitials: pinyinInitials,
            iconPngBase64: nextIcon,
            thumbnailJpegBase64: thumbnailJpegBase64
        )
    }
}

struct StageLauncherApp: Identifiable, Equatable, Sendable {
    var id: String { appId }
    let appId: String
    let appName: String
    let bundleId: String?
    let pid: Int?
    let isRunning: Bool
    let windowCount: Int
    let dockIndex: Int?
    let pinyinFull: String?
    let pinyinInitials: String?
    let iconPngBase64: String?

    func withIconPngBase64(_ nextIcon: String?) -> StageLauncherApp {
        StageLauncherApp(
            appId: appId,
            appName: appName,
            bundleId: bundleId,
            pid: pid,
            isRunning: isRunning,
            windowCount: windowCount,
            dockIndex: dockIndex,
            pinyinFull: pinyinFull,
            pinyinInitials: pinyinInitials,
            iconPngBase64: nextIcon
        )
    }
}

enum StageWindowActionKind: String, Equatable, Sendable {
    case focus
    case openApp = "open_app"
    case newWindow = "new_window"
    case close
    case quitApp = "quit_app"
    case snapSecondary = "snap_secondary"
    case unsnapSecondary = "unsnap_secondary"
}

struct StageLauncherStateSnapshot: Equatable, Sendable {
    let requestId: String
    let sessionId: String
    let windows: [StageLauncherWindow]
    let apps: [StageLauncherApp]
    let error: String?
}

struct StageWindowActionResult: Equatable, Sendable {
    let requestId: String
    let sessionId: String
    let ok: Bool
    let action: StageWindowActionKind
    let windowId: String?
    let pid: Int?
    let error: String?
}

struct StageTextCommitResult: Equatable, Sendable {
    let requestId: String
    let sessionId: String
    let ok: Bool
    let insertedUtf16: Int?
    let backspaces: Int?
    let error: String?
}

enum StageEventKind: String, Equatable, Sendable {
    case windowClosed = "window_closed"
    case focusChanged = "focus_changed"
    case layoutUpdated = "layout_updated"
    case textFocus = "text_focus"
    case privacyCoverChanged = "privacy_cover_changed"
}

struct StageEventMessage: Equatable, Sendable {
    let sessionId: String
    let eventKind: StageEventKind
    let windowId: String?
    let pid: Int?
    let appName: String?
    let bundleId: String?
    var activeDocumentPath: String? = nil
    var hasActiveDocumentPath: Bool = false
    let shownArea: RemoteDesktopStageRect?
    let focused: Bool?
    let caretNormRect: RemoteDesktopStageNormRect?
    var secure: Bool? = nil
    var tapTriggered: Bool? = nil
    var tapHitEditable: Bool? = nil
    var privacyCoverActive: Bool? = nil
}

struct StageTextFocusState: Equatable, Sendable {
    let focused: Bool
    let caretNormRect: RemoteDesktopStageNormRect?
    var secure: Bool = false
}

struct StageTapFocusSettlement: Equatable, Sendable {
    let seq: Int
    let focused: Bool
    let tapHitEditable: Bool
    let secure: Bool
}

enum StageTapKeyboardAction: Equatable, Sendable {
    case none
    case openAuto
    case dismissAuto
}

func resolveStageTapKeyboardAction(
    tapTriggered: Bool,
    focused: Bool,
    tapHitEditable: Bool,
    manualKeyboardOpen: Bool
) -> StageTapKeyboardAction {
    guard tapTriggered else { return .none }
    if tapHitEditable {
        return .openAuto
    }
    if !focused && !manualKeyboardOpen {
        return .dismissAuto
    }
    return .none
}

struct StageSwitchingTarget: Equatable, Sendable {
    let appId: String?
    let bundleId: String?
    let appName: String
    let windowId: String?
    let originWindowId: String?
    let pid: Int?
    let iconPngBase64: String?

    init(
        appId: String?,
        bundleId: String?,
        appName: String,
        windowId: String?,
        originWindowId: String? = nil,
        pid: Int?,
        iconPngBase64: String?
    ) {
        self.appId = appId
        self.bundleId = bundleId
        self.appName = appName
        self.windowId = windowId
        self.originWindowId = originWindowId
        self.pid = pid
        self.iconPngBase64 = iconPngBase64
    }
}

private func normalizeConcreteStageBundleIdentity(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
          !trimmed.isEmpty else {
        return nil
    }
    let norm = trimmed.replacingOccurrences(of: "\\", with: "/").lowercased()
    if norm.hasSuffix(".lnk") || norm.hasSuffix(".url") || norm.contains("://") {
        return nil
    }
    if norm == "ms-settings:" || norm.hasPrefix("shell:appsfolder/") || norm.hasSuffix(".exe") || norm.hasSuffix(".app") {
        return norm
    }
    if !norm.contains("/") && !norm.contains(":") && norm.contains(".") {
        return norm
    }
    return nil
}

private func hasExplicitStageBundleConflict(targetBundleId: String?, activeBundleId: String?) -> Bool {
    guard let targetSpec = normalizeConcreteStageBundleIdentity(targetBundleId),
          let activeSpec = normalizeConcreteStageBundleIdentity(activeBundleId) else {
        return false
    }
    if targetSpec == activeSpec {
        return false
    }
    if targetSpec.hasPrefix("shell:appsfolder/"), activeSpec.contains("/windowsapps/") {
        let aumid = String(targetSpec.dropFirst("shell:appsfolder/".count))
        if let bang = aumid.firstIndex(of: "!"),
           let us = aumid[..<bang].lastIndex(of: "_") {
            let pkgName = String(aumid[..<us])
            if activeSpec.contains("/windowsapps/\(pkgName)_") {
                return false
            }
        }
    }
    if targetSpec.hasSuffix(".exe"), activeSpec.hasSuffix(".exe") {
        func installRoot(_ path: String) -> String? {
            guard let slash = path.lastIndex(of: "/") else { return nil }
            var dir = String(path[...slash])
            if dir.hasSuffix("/bin/"), dir.count > 6 {
                dir = String(dir.dropLast(4))
            }
            if dir.count <= 4 || dir.contains(":/windows/") || dir.hasSuffix("/windowsapps/") ||
                dir.hasSuffix(":/program files/") || dir.hasSuffix(":/program files (x86)/") || dir.hasSuffix(":/users/") {
                return nil
            }
            return dir
        }
        if let tDir = installRoot(targetSpec), tDir == installRoot(activeSpec) {
            return false
        }
    }
    return true
}

func shouldConfirmStageSwitch(
    target: StageSwitchingTarget,
    activeWindowId: String?,
    activeBundleId: String? = nil
) -> Bool {
    guard let wid = activeWindowId, !wid.isEmpty else { return false }
    if let expectedWindowId = target.windowId, !expectedWindowId.isEmpty {
        return wid == expectedWindowId
    }
    if wid == target.originWindowId {
        return false
    }
    return !hasExplicitStageBundleConflict(targetBundleId: target.bundleId, activeBundleId: activeBundleId)
}

// MARK: - Wire Builders

func buildHostDesktopStageLauncherListMessage(
    protocolVersion: Int = orbisProtocolVersion,
    requestId: String,
    sessionId: String,
    query: String? = nil,
    includeThumbnails: Bool? = nil,
    knownIconAppIds: [String]? = nil
) -> [String: Any] {
    var msg: [String: Any] = [
        "type": "host.desktop.stage.launcher.list",
        "protocolVersion": protocolVersion,
        "requestId": String(requestId.prefix(128)),
        "sessionId": String(sessionId.prefix(128)),
    ]
    if let query, !query.isEmpty {
        msg["query"] = String(query.prefix(128))
    }
    if let includeThumbnails {
        msg["includeThumbnails"] = includeThumbnails
    }
    if let knownIconAppIds, !knownIconAppIds.isEmpty {
        let filtered = Array(knownIconAppIds.filter { !$0.isEmpty }.prefix(512)).map { String($0.prefix(256)) }
        if !filtered.isEmpty {
            msg["knownIconAppIds"] = filtered
        }
    }
    return msg
}

func buildHostDesktopStageWindowActionMessage(
    protocolVersion: Int = orbisProtocolVersion,
    requestId: String,
    sessionId: String,
    action: StageWindowActionKind,
    windowId: String? = nil,
    pid: Int? = nil,
    bundleId: String? = nil,
    appId: String? = nil,
    appName: String? = nil,
    splitRatio: Double? = nil
) -> [String: Any] {
    var msg: [String: Any] = [
        "type": "host.desktop.stage.window.action",
        "protocolVersion": protocolVersion,
        "requestId": String(requestId.prefix(128)),
        "sessionId": String(sessionId.prefix(128)),
        "action": action.rawValue,
    ]
    if let windowId, !windowId.isEmpty { msg["windowId"] = String(windowId.prefix(128)) }
    if let pid, pid > 0 { msg["pid"] = pid }
    if let bundleId, !bundleId.isEmpty { msg["bundleId"] = String(bundleId.prefix(256)) }
    if let appId, !appId.isEmpty { msg["appId"] = String(appId.prefix(256)) }
    if let appName, !appName.isEmpty { msg["appName"] = String(appName.prefix(256)) }
    if let splitRatio, splitRatio.isFinite {
        msg["splitRatio"] = min(0.8, max(0.2, (splitRatio * 1000).rounded() / 1000))
    }
    return msg
}

func buildHostDesktopStageTextCommitMessage(
    protocolVersion: Int = orbisProtocolVersion,
    requestId: String,
    sessionId: String,
    text: String,
    backspacesBefore: Int? = nil
) -> [String: Any] {
    var msg: [String: Any] = [
        "type": "host.desktop.stage.text.commit",
        "protocolVersion": protocolVersion,
        "requestId": String(requestId.prefix(128)),
        "sessionId": String(sessionId.prefix(128)),
        "text": text.count > 65_536 ? String(text.prefix(65_536)) : text,
    ]
    if let backspacesBefore, backspacesBefore > 0 {
        msg["backspacesBefore"] = min(4096, backspacesBefore)
    }
    return msg
}

func buildHostDesktopStageMenuListMessage(
    protocolVersion: Int = orbisProtocolVersion,
    requestId: String,
    sessionId: String,
    pid: Int? = nil,
    parentPath: [Int]? = nil,
    query: String? = nil
) -> [String: Any] {
    var msg: [String: Any] = [
        "type": "host.desktop.stage.menu.list",
        "protocolVersion": protocolVersion,
        "requestId": String(requestId.prefix(128)),
        "sessionId": String(sessionId.prefix(128)),
    ]
    if let pid, pid > 0 {
        msg["pid"] = pid
    }
    if let parentPath, !parentPath.isEmpty {
        msg["parentPath"] = Array(parentPath.prefix(5)).map { min(255, max(0, $0)) }
    }
    if let query, !query.isEmpty {
        msg["query"] = String(query.prefix(128))
    }
    return msg
}

func buildHostDesktopStageMenuInvokeMessage(
    protocolVersion: Int = orbisProtocolVersion,
    requestId: String,
    sessionId: String,
    pid: Int? = nil,
    menuPath: [Int]
) -> [String: Any] {
    var msg: [String: Any] = [
        "type": "host.desktop.stage.menu.invoke",
        "protocolVersion": protocolVersion,
        "requestId": String(requestId.prefix(128)),
        "sessionId": String(sessionId.prefix(128)),
        "menuPath": Array(menuPath.prefix(6)).map { min(255, max(0, $0)) },
    ]
    if let pid, pid > 0 {
        msg["pid"] = pid
    }
    return msg
}

func stageActiveDocumentDisplayName(_ rawPath: String?) -> String? {
    let trimmed = (rawPath ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    if trimmed == "/" { return "/" }
    let chars = Array(trimmed)
    if (chars.count == 2 || chars.count == 3),
       chars[0].isLetter,
       chars[1] == ":",
       (chars.count == 2 || chars[2] == "\\" || chars[2] == "/") {
        return "\(String(chars[0]).uppercased()):\\"
    }
    var cleaned = trimmed
    while cleaned.count > 1 && (cleaned.hasSuffix("/") || cleaned.hasSuffix("\\")) {
        cleaned.removeLast()
    }
    if cleaned.isEmpty { return "/" }
    if let lastSlash = cleaned.lastIndex(where: { $0 == "/" || $0 == "\\" }) {
        let next = cleaned.index(after: lastSlash)
        if next < cleaned.endIndex {
            return String(cleaned[next...])
        }
    }
    return cleaned
}

// MARK: - Wire Parsers

private func stageInt(_ any: Any?) -> Int? {
    guard let any, !(any is NSNull) else { return nil }
    if let v = any as? Int { return v }
    if let v = any as? Int64 { return Int(v) }
    if let v = any as? NSNumber { return v.intValue }
    if let v = any as? Double, v.isFinite { return Int(v) }
    return nil
}

private func stageDouble(_ any: Any?) -> Double? {
    guard let any, !(any is NSNull) else { return nil }
    if let v = any as? Double, v.isFinite { return v }
    if let v = any as? NSNumber {
        let d = v.doubleValue
        return d.isFinite ? d : nil
    }
    if let v = any as? Int { return Double(v) }
    return nil
}

private func stageString(_ any: Any?) -> String? {
    guard let s = any as? String, !s.isEmpty else { return nil }
    return s
}

func parseRemoteDesktopStageRect(_ raw: [String: Any]) -> RemoteDesktopStageRect? {
    guard let x = stageDouble(raw["x"]),
          let y = stageDouble(raw["y"]),
          let width = stageDouble(raw["width"]), width > 0,
          let height = stageDouble(raw["height"]), height > 0 else {
        return nil
    }
    return RemoteDesktopStageRect(x: x, y: y, width: width, height: height)
}

func parseRemoteDesktopStageNormRect(_ raw: [String: Any]) -> RemoteDesktopStageNormRect? {
    guard let x = stageDouble(raw["x"]),
          let y = stageDouble(raw["y"]),
          let width = stageDouble(raw["width"]), width >= 0,
          let height = stageDouble(raw["height"]), height >= 0 else {
        return nil
    }
    return RemoteDesktopStageNormRect(
        x: min(1000, max(0, x)),
        y: min(1000, max(0, y)),
        width: min(1000, max(0, width)),
        height: min(1000, max(0, height))
    )
}

func parseRemoteDesktopStageState(_ raw: [String: Any]) -> RemoteDesktopStageState? {
    guard let modeRaw = raw["mode"] as? String,
          let mode = RemoteDesktopStageMode(rawValue: modeRaw),
          let backendRaw = raw["backend"] as? String,
          let backend = RemoteDesktopStageBackend(rawValue: backendRaw) else {
        return nil
    }
    let activeWindowId = stageString(raw["activeWindowId"])
    let activePid = stageInt(raw["activePid"]).flatMap { $0 > 0 ? $0 : nil }
    let activeAppName = raw["activeAppName"] as? String
    let activeBundleId = stageString(raw["activeBundleId"])
    let activeDocumentPath = stageString(raw["activeDocumentPath"])
    let shownArea = (raw["shownArea"] as? [String: Any]).flatMap(parseRemoteDesktopStageRect)
    let privacyCoverActive = raw["privacyCoverActive"] as? Bool
    let secondaryWindowId = stageString(raw["secondaryWindowId"])
    let secondaryPid = stageInt(raw["secondaryPid"]).flatMap { $0 > 0 ? $0 : nil }
    let secondaryAppName = stageString(raw["secondaryAppName"])
    let splitRatio = stageDouble(raw["splitRatio"]).flatMap { (0.2...0.8).contains($0) ? $0 : nil }
    let dpiScalePercent = stageInt(raw["dpiScalePercent"]).flatMap { (100...500).contains($0) ? $0 : nil }
    let refreshRate = stageInt(raw["refreshRate"]).flatMap { (30...240).contains($0) ? $0 : nil }
    let nativeTouch = raw["nativeTouch"] as? Bool
    return RemoteDesktopStageState(
        mode: mode,
        backend: backend,
        activeWindowId: activeWindowId,
        activePid: activePid,
        activeAppName: activeAppName,
        activeBundleId: activeBundleId,
        activeDocumentPath: activeDocumentPath,
        shownArea: shownArea,
        privacyCoverActive: privacyCoverActive,
        secondaryWindowId: secondaryWindowId,
        secondaryPid: secondaryPid,
        secondaryAppName: secondaryAppName,
        splitRatio: splitRatio,
        dpiScalePercent: dpiScalePercent,
        refreshRate: refreshRate,
        nativeTouch: nativeTouch
    )
}

func parseHostDesktopStageLauncherStateMessage(_ raw: [String: Any]) -> StageLauncherStateSnapshot? {
    guard (raw["type"] as? String ?? "host.desktop.stage.launcher.state") == "host.desktop.stage.launcher.state",
          let requestId = stageString(raw["requestId"]),
          let sessionId = stageString(raw["sessionId"]) else {
        return nil
    }
    let windows: [StageLauncherWindow] = (raw["windows"] as? [[String: Any]] ?? []).compactMap { w in
        guard let windowId = stageString(w["windowId"]),
              let pid = stageInt(w["pid"]), pid > 0,
              let boundsDict = w["bounds"] as? [String: Any],
              let bounds = parseRemoteDesktopStageRect(boundsDict) else {
            return nil
        }
        return StageLauncherWindow(
            windowId: windowId,
            pid: pid,
            appName: (w["appName"] as? String) ?? "",
            bundleId: stageString(w["bundleId"]),
            title: (w["title"] as? String) ?? "",
            displayId: stageString(w["displayId"]),
            bounds: bounds,
            isFocused: w["isFocused"] as? Bool ?? false,
            isMinimized: w["isMinimized"] as? Bool ?? false,
            isHidden: w["isHidden"] as? Bool ?? false,
            pinyinFull: stageString(w["pinyinFull"]),
            pinyinInitials: stageString(w["pinyinInitials"]),
            iconPngBase64: stageString(w["iconPngBase64"]),
            thumbnailJpegBase64: stageString(w["thumbnailJpegBase64"])
        )
    }
    let apps: [StageLauncherApp] = (raw["apps"] as? [[String: Any]] ?? []).compactMap { a in
        guard let appId = stageString(a["appId"]) else { return nil }
        return StageLauncherApp(
            appId: appId,
            appName: (a["appName"] as? String) ?? "",
            bundleId: stageString(a["bundleId"]),
            pid: stageInt(a["pid"]).flatMap { $0 > 0 ? $0 : nil },
            isRunning: a["isRunning"] as? Bool ?? false,
            windowCount: max(0, stageInt(a["windowCount"]) ?? 0),
            dockIndex: stageInt(a["dockIndex"]).flatMap { $0 >= 0 ? $0 : nil },
            pinyinFull: stageString(a["pinyinFull"]),
            pinyinInitials: stageString(a["pinyinInitials"]),
            iconPngBase64: stageString(a["iconPngBase64"])
        )
    }
    return StageLauncherStateSnapshot(
        requestId: requestId,
        sessionId: sessionId,
        windows: windows,
        apps: apps,
        error: stageString(raw["error"])
    )
}

func parseHostDesktopStageWindowActionResultMessage(_ raw: [String: Any]) -> StageWindowActionResult? {
    guard (raw["type"] as? String ?? "host.desktop.stage.window.action.result") == "host.desktop.stage.window.action.result",
          let requestId = stageString(raw["requestId"]),
          let sessionId = stageString(raw["sessionId"]),
          let actionRaw = raw["action"] as? String,
          let action = StageWindowActionKind(rawValue: actionRaw) else {
        return nil
    }
    return StageWindowActionResult(
        requestId: requestId,
        sessionId: sessionId,
        ok: raw["ok"] as? Bool ?? false,
        action: action,
        windowId: stageString(raw["windowId"]),
        pid: stageInt(raw["pid"]).flatMap { $0 > 0 ? $0 : nil },
        error: stageString(raw["error"])
    )
}

func parseHostDesktopStageTextCommitResultMessage(_ raw: [String: Any]) -> StageTextCommitResult? {
    guard (raw["type"] as? String ?? "host.desktop.stage.text.commit.result") == "host.desktop.stage.text.commit.result",
          let requestId = stageString(raw["requestId"]),
          let sessionId = stageString(raw["sessionId"]) else {
        return nil
    }
    return StageTextCommitResult(
        requestId: requestId,
        sessionId: sessionId,
        ok: raw["ok"] as? Bool ?? false,
        insertedUtf16: stageInt(raw["insertedUtf16"]).flatMap { $0 >= 0 ? $0 : nil },
        backspaces: stageInt(raw["backspaces"]).flatMap { $0 >= 0 ? $0 : nil },
        error: stageString(raw["error"])
    )
}

func parseHostDesktopStageMenuStateMessage(_ raw: [String: Any]) -> StageMenuStateSnapshot? {
    guard (raw["type"] as? String ?? "host.desktop.stage.menu.state") == "host.desktop.stage.menu.state",
          let requestId = stageString(raw["requestId"]),
          let sessionId = stageString(raw["sessionId"]) else {
        return nil
    }
    let parentPath: [Int]? = {
        guard let arr = raw["parentPath"] as? [Any] else { return nil }
        let nums = arr.compactMap { stageInt($0) }.filter { $0 >= 0 && $0 <= 255 }
        return nums.isEmpty ? nil : nums
    }()
    let items: [StageMenuItem] = (raw["items"] as? [[String: Any]] ?? []).compactMap { item in
        guard let pathRaw = item["menuPath"] as? [Any] else { return nil }
        let path = pathRaw.compactMap { stageInt($0) }.filter { $0 >= 0 && $0 <= 255 }
        guard !path.isEmpty else { return nil }
        let title = (item["title"] as? String) ?? ""
        return StageMenuItem(
            title: title,
            menuPath: path,
            enabled: item["enabled"] as? Bool ?? true,
            hasSubmenu: item["hasSubmenu"] as? Bool ?? false,
            isSeparator: item["isSeparator"] as? Bool ?? false,
            checked: item["checked"] as? Bool ?? false,
            shortcut: stageString(item["shortcut"]),
            breadcrumb: stageString(item["breadcrumb"]),
            pinyinFull: stageString(item["pinyinFull"]),
            pinyinInitials: stageString(item["pinyinInitials"])
        )
    }
    return StageMenuStateSnapshot(
        requestId: requestId,
        sessionId: sessionId,
        pid: stageInt(raw["pid"]).flatMap { $0 > 0 ? $0 : nil },
        appName: stageString(raw["appName"]),
        parentPath: parentPath,
        items: items,
        error: stageString(raw["error"])
    )
}

func parseHostDesktopStageMenuInvokeResultMessage(_ raw: [String: Any]) -> StageMenuInvokeResult? {
    guard (raw["type"] as? String ?? "host.desktop.stage.menu.invoke.result") == "host.desktop.stage.menu.invoke.result",
          let requestId = stageString(raw["requestId"]),
          let sessionId = stageString(raw["sessionId"]) else {
        return nil
    }
    return StageMenuInvokeResult(
        requestId: requestId,
        sessionId: sessionId,
        ok: raw["ok"] as? Bool ?? false,
        triggeredTitle: stageString(raw["triggeredTitle"]),
        error: stageString(raw["error"])
    )
}

func parseHostDesktopStageEventMessage(_ raw: [String: Any]) -> StageEventMessage? {
    guard (raw["type"] as? String ?? "host.desktop.stage.event") == "host.desktop.stage.event",
          let sessionId = stageString(raw["sessionId"]),
          let kindRaw = raw["eventKind"] as? String,
          let eventKind = StageEventKind(rawValue: kindRaw) else {
        return nil
    }
    return StageEventMessage(
        sessionId: sessionId,
        eventKind: eventKind,
        windowId: stageString(raw["windowId"]),
        pid: stageInt(raw["pid"]).flatMap { $0 > 0 ? $0 : nil },
        appName: raw["appName"] as? String,
        bundleId: stageString(raw["bundleId"]),
        activeDocumentPath: stageString(raw["activeDocumentPath"]),
        hasActiveDocumentPath: raw.keys.contains("activeDocumentPath"),
        shownArea: (raw["shownArea"] as? [String: Any]).flatMap(parseRemoteDesktopStageRect),
        focused: raw["focused"] as? Bool,
        caretNormRect: (raw["caretNormRect"] as? [String: Any]).flatMap(parseRemoteDesktopStageNormRect),
        secure: raw["secure"] as? Bool,
        tapTriggered: raw["tapTriggered"] as? Bool,
        tapHitEditable: raw["tapHitEditable"] as? Bool,
        privacyCoverActive: raw["privacyCoverActive"] as? Bool
    )
}

// MARK: - Zero-Reflow Local Keyboard Avoidance (ADR-0139 §4.6)

/// Computes a non-positive vertical pan offset (`imePanY <= 0`) to shift the Stage video
/// canvas locally above the floating modifier bar and iOS soft keyboard without altering
/// remote `viewportPoints` or triggering a remote window reflow.
func computeStageImePanY(
    canvasHeight: CGFloat,
    keyboardHeight: CGFloat,
    keyRowHeight: CGFloat,
    focusNormY: Double?,
    breathingMargin: CGFloat = 48.0
) -> CGFloat {
    guard canvasHeight.isFinite, canvasHeight > 0,
          keyboardHeight.isFinite, keyboardHeight > 0,
          let focusNormY, focusNormY.isFinite else {
        return 0
    }
    let clampedNorm = CGFloat(min(1000.0, max(0.0, focusNormY)) / 1000.0)
    let focusY = clampedNorm * canvasHeight
    let safeKeyRow = keyRowHeight.isFinite ? max(0, keyRowHeight) : 0
    let occludedHeight = max(0, keyboardHeight) + safeKeyRow
    let visibleHeight = max(0, canvasHeight - occludedHeight)
    let safeMargin = breathingMargin.isFinite ? max(0, breathingMargin) : 0
    let effectiveMargin = min(safeMargin, visibleHeight * 0.5)
    let targetY = max(0, visibleHeight - effectiveMargin)
    guard focusY > targetY else {
        return 0
    }
    let desiredPanY = targetY - focusY
    let maxUpwardPan = -occludedHeight
    return min(0, max(maxUpwardPan, desiredPanY))
}

// MARK: - Launcher Filtering & Grouping

struct StageLauncherWindowGroup: Identifiable, Equatable, Sendable {
    var id: String { appKey }
    let appKey: String
    var appId: String? = nil
    let appName: String
    let bundleId: String?
    let pid: Int
    let iconPngBase64: String?
    let windows: [StageLauncherWindow]
}

func stageLauncherMatchesQuery(_ query: String, fields: [String?]) -> Bool {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !trimmed.isEmpty else { return true }
    let compactQuery = trimmed.replacingOccurrences(of: " ", with: "")
    for field in fields {
        guard let value = field, !value.isEmpty else { continue }
        let lowered = value.lowercased()
        if lowered.contains(trimmed) {
            return true
        }
        if !compactQuery.isEmpty && lowered.replacingOccurrences(of: " ", with: "").contains(compactQuery) {
            return true
        }
    }
    return false
}

func filterStageLauncherWindows(_ windows: [StageLauncherWindow], query: String) -> [StageLauncherWindow] {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return windows }
    return windows.filter { w in
        stageLauncherMatchesQuery(trimmed, fields: [w.appName, w.title, w.bundleId, w.pinyinFull, w.pinyinInitials])
    }
}

func filterStageLauncherApps(_ apps: [StageLauncherApp], query: String) -> [StageLauncherApp] {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return apps }
    return apps.filter { a in
        stageLauncherMatchesQuery(trimmed, fields: [a.appName, a.bundleId, a.pinyinFull, a.pinyinInitials])
    }
}

private let stageProtectedShellBundles: Set<String> = [
    "com.apple.finder",
    "com.apple.dock",
    "com.apple.systemuiserver",
    "com.apple.controlcenter",
    "com.apple.loginwindow",
    "com.apple.windowserver",
]

private let stageProtectedShellStems: Set<String> = [
    "explorer",
    "file explorer",
    "finder",
    "orbishost",
    "orbis host",
    "orbis-desktop-helper",
    "tailscale",
    "tailscale-ipn",
    "tailscaled",
    "applicationframehost",
    "dwm",
]

private let stageProtectedShellNames: Set<String> = [
    "finder",
    "访达",
    "file explorer",
    "文件资源管理器",
    "orbis host",
    "orbishost",
    "tailscale",
]

private func extractStageSpecStemLower(_ raw: String?) -> String {
    guard let raw else { return "" }
    let normalized = raw
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .replacingOccurrences(of: "/", with: "\\")
        .lowercased()
    guard !normalized.isEmpty else { return "" }
    let base = normalized.split(separator: "\\").last.map(String.init) ?? normalized
    if base.hasSuffix(".exe") { return String(base.dropLast(4)) }
    if base.hasSuffix(".lnk") { return String(base.dropLast(4)) }
    if base.hasSuffix(".app") { return String(base.dropLast(4)) }
    return base
}

func isStageProtectedShellApp(
    bundleId: String?,
    appId: String? = nil,
    appName: String? = nil
) -> Bool {
    for spec in [bundleId, appId] {
        guard let trimmed = spec?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !trimmed.isEmpty else {
            continue
        }
        if stageProtectedShellBundles.contains(trimmed) { return true }
        if trimmed.hasPrefix("com.orbis.host") || trimmed.hasPrefix("io.tailscale.") { return true }
        let stem = extractStageSpecStemLower(spec)
        if stageProtectedShellStems.contains(stem) { return true }
    }
    if let lowerName = appName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
       !lowerName.isEmpty,
       stageProtectedShellNames.contains(lowerName) {
        return true
    }
    return false
}

func stageBackgroundRunningApps(
    from apps: [StageLauncherApp],
    windows: [StageLauncherWindow] = [],
    query: String = ""
) -> [StageLauncherApp] {
    guard !apps.isEmpty else { return [] }
    let windowedPids = Set(windows.map(\.pid).filter { $0 > 0 })
    let windowedBundles = Set(
        windows.compactMap { $0.bundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            .filter { !$0.isEmpty }
    )
    let trimmedQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)

    return apps.filter { app in
        guard app.isRunning, app.windowCount == 0 else { return false }
        if isStageProtectedShellApp(bundleId: app.bundleId, appId: app.appId, appName: app.appName) {
            return false
        }
        if let pid = app.pid, windowedPids.contains(pid) {
            return false
        }
        if let b = app.bundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !b.isEmpty,
           windowedBundles.contains(b) {
            return false
        }
        guard !trimmedQuery.isEmpty else { return true }
        return stageLauncherMatchesQuery(
            trimmedQuery,
            fields: [app.appName, app.bundleId, app.pinyinFull, app.pinyinInitials]
        )
    }.sorted { lhs, rhs in
        let lDocked = lhs.dockIndex != nil
        let rDocked = rhs.dockIndex != nil
        if lDocked != rDocked { return lDocked }
        if let li = lhs.dockIndex, let ri = rhs.dockIndex, li != ri {
            return li < ri
        }
        return lhs.appName.localizedCaseInsensitiveCompare(rhs.appName) == .orderedAscending
    }
}

/// Returns apps for the unified All Apps grid. When browsing without a search query,
/// background-running tray apps (which have no card in the Windows carousel) surface first,
/// followed by other running apps, then inactive apps, preserving relative order inside each group.
func stageAllAppsForDisplay(
    from apps: [StageLauncherApp],
    windows: [StageLauncherWindow] = [],
    query: String = ""
) -> [StageLauncherApp] {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let filtered = filterStageLauncherApps(apps, query: trimmed)
    guard trimmed.isEmpty, filtered.count > 1 else { return filtered }
    let bgIds = Set(stageBackgroundRunningApps(from: filtered, windows: windows).map(\.appId))
    var background: [StageLauncherApp] = []
    var running: [StageLauncherApp] = []
    var inactive: [StageLauncherApp] = []
    for app in filtered {
        if bgIds.contains(app.appId) {
            background.append(app)
        } else if app.isRunning {
            running.append(app)
        } else {
            inactive.append(app)
        }
    }
    return background + running + inactive
}

/// Computes the compact QuickPeek sheet height (in pt) so the sheet cleanly frames Open Windows
/// and the Dock strip without half-clipping the All Apps section below the fold.
func computeStageLauncherPeekHeightPt(
    hasWindows: Bool,
    showDock: Bool,
    isWideCard: Bool = false,
    bottomSafeInsetPt: CGFloat = 0
) -> CGFloat {
    let basePeek: CGFloat
    if hasWindows && showDock {
        basePeek = isWideCard ? 310 : 286
    } else if showDock {
        basePeek = 256
    } else if hasWindows {
        basePeek = isWideCard ? 226 : 202
    } else {
        basePeek = 220
    }
    let safeNav = bottomSafeInsetPt.isFinite ? max(0, bottomSafeInsetPt) : 0
    let extraNav = min(18, max(0, safeNav - 16))
    return basePeek + extraNav
}

struct StageThumbnailTrimInsets: Equatable, Sendable {
    let left: Int
    let top: Int
    let right: Int
    let bottom: Int

    static let zero = StageThumbnailTrimInsets(left: 0, top: 0, right: 0, bottom: 0)
    var isEmpty: Bool { left == 0 && top == 0 && right == 0 && bottom == 0 }
}

/// Detects symmetrical neutral white/gray window drop-shadow framing (e.g. legacy macOS
/// `CGWindowListCreateImage` without `.boundsIgnoreFraming` flattened onto white in JPEG)
/// while strictly leaving flush screenshots, blank white windows, and asymmetric layouts untouched.
func computeStageThumbnailTrimInsets(
    width: Int,
    height: Int,
    rgbAt: (Int, Int) -> UInt32
) -> StageThumbnailTrimInsets {
    guard width >= 32, height >= 32 else { return .zero }
    let sampleCount = 24
    var lumas = [Int](repeating: 0, count: sampleCount)

    @inline(__always)
    func lumaOf(_ c: UInt32) -> Int {
        let r = Int((c >> 16) & 0xFF)
        let g = Int((c >> 8) & 0xFF)
        let b = Int(c & 0xFF)
        return (r * 77 + g * 150 + b * 29) >> 8
    }

    @inline(__always)
    func chromaOf(_ c: UInt32) -> Int {
        let r = Int((c >> 16) & 0xFF)
        let g = Int((c >> 8) & 0xFF)
        let b = Int(c & 0xFF)
        return max(r, max(g, b)) - min(r, min(g, b))
    }

    let yStart = min(height - 1, max(0, Int(Double(height) * 0.14)))
    let yEnd = min(height - 1, max(yStart, Int(Double(height) * 0.86)))

    func isWhiteOuterCol(_ x: Int) -> Bool {
        var hits = 0
        for i in 0..<sampleCount {
            let y = yStart + ((yEnd - yStart) * i) / (sampleCount - 1)
            let c = rgbAt(x, y)
            if chromaOf(c) <= 14 && lumaOf(c) >= 240 { hits += 1 }
        }
        return hits >= sampleCount - 2
    }

    func isHaloCol(_ x: Int) -> Bool {
        var hits = 0
        for i in 0..<sampleCount {
            let y = yStart + ((yEnd - yStart) * i) / (sampleCount - 1)
            let c = rgbAt(x, y)
            let l = lumaOf(c)
            lumas[i] = l
            if chromaOf(c) <= 18 && l >= 175 { hits += 1 }
        }
        if hits < sampleCount - 2 { return false }
        let sorted = lumas.sorted()
        return (sorted[sampleCount - 3] - sorted[2]) <= 26
    }

    guard isWhiteOuterCol(0), isWhiteOuterCol(width - 1) else {
        return .zero
    }

    let maxTrimX = max(4, Int(Double(width) * 0.26))
    var left = 0
    while left < maxTrimX && isHaloCol(left) { left += 1 }
    var right = 0
    while right < maxTrimX && isHaloCol(width - 1 - right) { right += 1 }

    guard left >= 2, right >= 2, left < maxTrimX, right < maxTrimX else {
        return .zero
    }
    let maxAsymmetry = max(4, width / 16)
    guard abs(left - right) <= maxAsymmetry else {
        return .zero
    }

    let trimL = min(maxTrimX, left + 1)
    let trimR = min(maxTrimX, right + 1)
    let innerXStart = min(width - 1, max(0, trimL + 2))
    let innerXEnd = min(width - 1, max(innerXStart, width - 1 - trimR - 2))

    func isWhiteOuterRow(_ y: Int) -> Bool {
        var hits = 0
        for i in 0..<sampleCount {
            let x = innerXStart + ((innerXEnd - innerXStart) * i) / (sampleCount - 1)
            let c = rgbAt(x, y)
            if chromaOf(c) <= 14 && lumaOf(c) >= 240 { hits += 1 }
        }
        return hits >= sampleCount - 2
    }

    func isHaloRow(_ y: Int) -> Bool {
        var hits = 0
        for i in 0..<sampleCount {
            let x = innerXStart + ((innerXEnd - innerXStart) * i) / (sampleCount - 1)
            let c = rgbAt(x, y)
            let l = lumaOf(c)
            lumas[i] = l
            if chromaOf(c) <= 18 && l >= 175 { hits += 1 }
        }
        if hits < sampleCount - 2 { return false }
        let sorted = lumas.sorted()
        return (sorted[sampleCount - 3] - sorted[2]) <= 26
    }

    let maxTrimTop = min(Int(Double(height) * 0.22), max(6, Int(Double(trimL) * 1.4)))
    let maxTrimBottom = min(Int(Double(height) * 0.28), max(8, Int(Double(trimL) * 2.0)))

    var trimT = 0
    if maxTrimTop > 1 && isWhiteOuterRow(0) {
        var t = 0
        while t < maxTrimTop && isHaloRow(t) { t += 1 }
        if t >= 1 && t < maxTrimTop {
            trimT = min(maxTrimTop, t + 1)
        }
    }

    var trimB = 0
    if maxTrimBottom > 1 && isWhiteOuterRow(height - 1) {
        var b = 0
        while b < maxTrimBottom && isHaloRow(height - 1 - b) { b += 1 }
        if b >= 1 && b < maxTrimBottom {
            trimB = min(maxTrimBottom, b + 1)
        }
    }

    guard width - trimL - trimR >= Int(Double(width) * 0.50),
          height - trimT - trimB >= Int(Double(height) * 0.50) else {
        return .zero
    }
    return StageThumbnailTrimInsets(left: trimL, top: trimT, right: trimR, bottom: trimB)
}

func groupStageLauncherWindows(_ windows: [StageLauncherWindow]) -> [StageLauncherWindowGroup] {
    var order: [String] = []
    var buckets: [String: [StageLauncherWindow]] = [:]
    for win in windows {
        let key = win.canonicalAppKey
        if buckets[key] == nil {
            order.append(key)
            buckets[key] = []
        }
        buckets[key]?.append(win)
    }
    return order.compactMap { key in
        guard let list = buckets[key], let first = list.first else { return nil }
        let icon = list.compactMap(\.iconPngBase64).first
        return StageLauncherWindowGroup(
            appKey: key,
            appId: first.bundleId,
            appName: first.appName,
            bundleId: first.bundleId,
            pid: first.pid,
            iconPngBase64: icon,
            windows: list
        )
    }
}

struct StageDockCustomState: Codable, Equatable, Sendable {
    var pinnedAppIds: [String]
    var hiddenAppIds: [String]

    init(pinnedAppIds: [String] = [], hiddenAppIds: [String] = []) {
        self.pinnedAppIds = pinnedAppIds
        self.hiddenAppIds = hiddenAppIds
    }

    var isCustomized: Bool {
        !pinnedAppIds.isEmpty || !hiddenAppIds.isEmpty
    }
}

func isAppInStageDock(_ app: StageLauncherApp, custom: StageDockCustomState = StageDockCustomState()) -> Bool {
    if custom.hiddenAppIds.contains(app.appId) { return false }
    return app.dockIndex != nil || custom.pinnedAppIds.contains(app.appId)
}

func toggleStageDockApp(
    _ app: StageLauncherApp,
    custom: StageDockCustomState
) -> (state: StageDockCustomState, added: Bool) {
    let id = app.appId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !id.isEmpty else { return (custom, false) }
    let currentlyInDock = isAppInStageDock(app, custom: custom)
    if currentlyInDock {
        let nextPinned = custom.pinnedAppIds.filter { $0 != id }
        var nextHidden = custom.hiddenAppIds.filter { $0 != id }
        if app.dockIndex != nil {
            nextHidden.append(id)
            if nextHidden.count > 64 {
                nextHidden = Array(nextHidden.prefix(64))
            }
        }
        return (StageDockCustomState(pinnedAppIds: nextPinned, hiddenAppIds: nextHidden), false)
    } else {
        let nextHidden = custom.hiddenAppIds.filter { $0 != id }
        var nextPinned = custom.pinnedAppIds.filter { $0 != id }
        if app.dockIndex == nil {
            nextPinned.append(id)
            if nextPinned.count > 64 {
                nextPinned = Array(nextPinned.prefix(64))
            }
        }
        return (StageDockCustomState(pinnedAppIds: nextPinned, hiddenAppIds: nextHidden), true)
    }
}

enum StageDockStore {
    private static func storageKey(hostId: String) -> String {
        let trimmed = hostId.trimmingCharacters(in: .whitespacesAndNewlines)
        return "orbis.stage.dock.\(trimmed.isEmpty ? "default" : trimmed)"
    }

    static func load(hostId: String, defaults: UserDefaults = .standard) -> StageDockCustomState {
        guard let data = defaults.data(forKey: storageKey(hostId: hostId)),
              let decoded = try? JSONDecoder().decode(StageDockCustomState.self, from: data) else {
            return StageDockCustomState()
        }
        return StageDockCustomState(
            pinnedAppIds: Array(decoded.pinnedAppIds.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.prefix(64)),
            hiddenAppIds: Array(decoded.hiddenAppIds.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.prefix(64))
        )
    }

    static func save(_ state: StageDockCustomState, hostId: String, defaults: UserDefaults = .standard) {
        if let data = try? JSONEncoder().encode(state) {
            defaults.set(data, forKey: storageKey(hostId: hostId))
        }
    }

    @discardableResult
    static func toggle(
        app: StageLauncherApp,
        hostId: String,
        defaults: UserDefaults = .standard
    ) -> (state: StageDockCustomState, added: Bool) {
        let current = load(hostId: hostId, defaults: defaults)
        let result = toggleStageDockApp(app, custom: current)
        save(result.state, hostId: hostId, defaults: defaults)
        return result
    }

    @discardableResult
    static func reset(hostId: String, defaults: UserDefaults = .standard) -> StageDockCustomState {
        defaults.removeObject(forKey: storageKey(hostId: hostId))
        return StageDockCustomState()
    }
}

func stageDockApps(
    from apps: [StageLauncherApp],
    custom: StageDockCustomState = StageDockCustomState()
) -> [StageLauncherApp] {
    let byId = Dictionary(apps.map { ($0.appId, $0) }, uniquingKeysWith: { first, _ in first })
    let hidden = Set(custom.hiddenAppIds)
    var seen = Set<String>()
    var result: [StageLauncherApp] = []

    let hostDocked = apps
        .filter { $0.dockIndex != nil && !hidden.contains($0.appId) }
        .sorted { ($0.dockIndex ?? 0) < ($1.dockIndex ?? 0) }
    for app in hostDocked {
        if seen.insert(app.appId).inserted {
            result.append(app)
        }
    }
    for id in custom.pinnedAppIds {
        if hidden.contains(id) { continue }
        guard let app = byId[id] else { continue }
        if seen.insert(app.appId).inserted {
            result.append(app)
        }
    }
    if !result.isEmpty {
        return result
    }
    return custom.isCustomized ? [] : apps.filter(\.isRunning)
}

func stageStableStringHash(_ value: String) -> UInt64 {
    var hash: UInt64 = 14_695_981_039_346_656_037
    for byte in value.utf8 {
        hash ^= UInt64(byte)
        hash &*= 1_099_511_628_211
    }
    return hash
}

// MARK: - Tactile Porcelain Polar Radial Dial on [⌨] (Hold & Slide Point-in-Sector Gesture)

let stageRadialDeadZonePt: CGFloat = 36
let stageRadialInnerMaxPt: CGFloat = 122
let stageRadialOuterMinPt: CGFloat = 126
let stageRadialOuterMaxPt: CGFloat = 174
let stageRadialOuterConeHalfDeg: CGFloat = 35
let stageRadialLatchDwellSec: TimeInterval = 0.75
let stageRadialLatchStillSlopPt: CGFloat = 5
let stageCapsuleMomentaryHoldMs: Int = 220
let stageCapsuleShortTapMaxSec: TimeInterval = 0.36
let stageCapsuleLatchHoldMs: Int = 600

enum RemoteDesktopMouseButton: String, Equatable, Hashable, Sendable, CaseIterable {
    case left
    case middle
    case right

    var wireName: String { rawValue }

    static let pressOrder: [RemoteDesktopMouseButton] = [.middle, .right, .left]
    static let releaseOrder: [RemoteDesktopMouseButton] = [.left, .right, .middle]
}

enum StageMousePressSource: String, Equatable, Hashable, Sendable, CaseIterable {
    case capsule
    case deckBar
    case deckKeycap
}

enum StagePointerTouchSurface: String, Equatable, Hashable, Sendable, CaseIterable {
    case canvas
    case deckTrackpad
    case wheelScrub
}

struct StageMouseSwitchState: Equatable, Sendable {
    var capsuleVisible: Bool = false
    var wheelLocked: Bool = false
    var armedOneShot: RemoteDesktopMouseButton? = nil
    var latchedSources: [RemoteDesktopMouseButton: Set<StageMousePressSource>] = [:]
    var momentarySources: [RemoteDesktopMouseButton: Set<StageMousePressSource>] = [:]
    var canvasHeld: Set<RemoteDesktopMouseButton> = []
    var canvasTouchSources: Set<StagePointerTouchSurface> = []
    var canvasTouchGeneration: Int = 0

    var canvasTouchActive: Bool {
        !canvasTouchSources.isEmpty
    }

    var latched: Set<RemoteDesktopMouseButton> {
        var out: Set<RemoteDesktopMouseButton> = []
        for (btn, sources) in latchedSources where !sources.isEmpty {
            out.insert(btn)
        }
        return out
    }

    var momentary: Set<RemoteDesktopMouseButton> {
        var out: Set<RemoteDesktopMouseButton> = []
        for (btn, sources) in momentarySources where !sources.isEmpty {
            out.insert(btn)
        }
        return out
    }

    var heldButtons: Set<RemoteDesktopMouseButton> {
        latched.union(momentary).union(canvasHeld)
    }

    var backgroundHeldButtons: Set<RemoteDesktopMouseButton> {
        latched.union(momentary)
    }

    var hasBackgroundHeldLeftButton: Bool {
        backgroundHeldButtons.contains(.left)
    }

    var hasHeldNonLeftButton: Bool {
        let bg = backgroundHeldButtons
        return bg.contains(.middle) || bg.contains(.right)
    }

    var dragLocked: Bool {
        latched.contains(.left)
    }

    func isLatched(_ button: RemoteDesktopMouseButton) -> Bool {
        !(latchedSources[button]?.isEmpty ?? true)
    }

    func isMomentary(_ button: RemoteDesktopMouseButton) -> Bool {
        !(momentarySources[button]?.isEmpty ?? true)
    }

    func isDepressed(_ button: RemoteDesktopMouseButton) -> Bool {
        heldButtons.contains(button)
    }

    func isArmed(_ button: RemoteDesktopMouseButton) -> Bool {
        armedOneShot == button && !isDepressed(button)
    }

    mutating func setLatched(
        _ button: RemoteDesktopMouseButton,
        source: StageMousePressSource = .capsule,
        locked: Bool
    ) {
        if locked {
            var set = latchedSources[button] ?? []
            set.insert(source)
            latchedSources[button] = set
            if armedOneShot == button {
                armedOneShot = nil
            }
        } else {
            latchedSources.removeValue(forKey: button)
        }
    }

    mutating func clearLatched(source: StageMousePressSource) {
        for btn in Array(latchedSources.keys) {
            guard var set = latchedSources[btn] else { continue }
            set.remove(source)
            if set.isEmpty {
                latchedSources.removeValue(forKey: btn)
            } else {
                latchedSources[btn] = set
            }
        }
    }

    mutating func clearAllLatched() {
        latchedSources.removeAll()
    }

    mutating func setMomentary(
        _ button: RemoteDesktopMouseButton,
        source: StageMousePressSource,
        pressed: Bool
    ) {
        var set = momentarySources[button] ?? []
        if pressed {
            set.insert(source)
        } else {
            set.remove(source)
        }
        if set.isEmpty {
            momentarySources.removeValue(forKey: button)
        } else {
            momentarySources[button] = set
        }
    }

    mutating func clearMomentary(source: StageMousePressSource) {
        for btn in Array(momentarySources.keys) {
            setMomentary(btn, source: source, pressed: false)
        }
    }
}

func stageMouseWheelNotchUnits(isMacHost: Bool) -> Double {
    isMacHost ? 36.0 : 120.0
}

func stageMouseWheelGainY(isMacHost: Bool, notchSpan: Double = 18.0) -> Double {
    stageMouseWheelNotchUnits(isMacHost: isMacHost) / max(1.0, notchSpan)
}

func stageMouseWheelGainX(
    isMacHost: Bool,
    notchSpan: Double = 18.0,
    horizontalBoost: Double = 2.5
) -> Double {
    let base = isMacHost ? 36.0 : -120.0
    return (base * horizontalBoost) / max(1.0, notchSpan)
}

func shouldActivateMiddleButtonWheelScrub(
    totalDx: Double,
    totalDy: Double,
    activateX: Double = 10.0,
    activateY: Double = 7.0
) -> Bool {
    guard totalDx.isFinite, totalDy.isFinite else { return false }
    return abs(totalDy) >= max(1.0, activateY) || abs(totalDx) >= max(1.0, activateX)
}

enum StageRadialFanAction: String, Equatable, Sendable, CaseIterable {
    case undo
    case copySync
    case paste
    case pasteFromPhone
    case rightClick
    case middleClick

    var mouseSwitchButton: RemoteDesktopMouseButton? {
        switch self {
        case .rightClick: return .right
        case .middleClick: return .middle
        default: return nil
        }
    }
}

struct StageRadialSectorSpec: Equatable, Sendable {
    let action: StageRadialFanAction
    let startDeg: CGFloat
    let sweepDeg: CGFloat
    let innerRadiusPt: CGFloat
    let outerRadiusPt: CGFloat

    var midDeg: CGFloat { startDeg + sweepDeg * 0.5 }
}

struct StageRadialFanHit: Equatable, Sendable {
    let action: StageRadialFanAction?
    let inDeadZone: Bool
    let isOutside: Bool
    let distancePt: CGFloat
    let angleDeg: CGFloat
}

enum StageRailHorizontalEdge: String, Equatable, Sendable {
    case leading
    case trailing
}

func stageRadialInnerSectors(
    isLandscape: Bool,
    railEdge: StageRailHorizontalEdge = .trailing
) -> [StageRadialSectorSpec] {
    let r0 = stageRadialDeadZonePt
    let r1 = stageRadialInnerMaxPt
    if !isLandscape {
        return [
            StageRadialSectorSpec(action: .undo, startDeg: -165, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
            StageRadialSectorSpec(action: .copySync, startDeg: -135, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
            StageRadialSectorSpec(action: .paste, startDeg: -105, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
            StageRadialSectorSpec(action: .rightClick, startDeg: -75, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
            StageRadialSectorSpec(action: .middleClick, startDeg: -45, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
        ]
    }
    if railEdge == .leading {
        return [
            StageRadialSectorSpec(action: .undo, startDeg: -75, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
            StageRadialSectorSpec(action: .copySync, startDeg: -45, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
            StageRadialSectorSpec(action: .paste, startDeg: -15, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
            StageRadialSectorSpec(action: .rightClick, startDeg: 15, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
            StageRadialSectorSpec(action: .middleClick, startDeg: 45, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
        ]
    }
    return [
        StageRadialSectorSpec(action: .undo, startDeg: 225, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
        StageRadialSectorSpec(action: .copySync, startDeg: 195, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
        StageRadialSectorSpec(action: .paste, startDeg: 165, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
        StageRadialSectorSpec(action: .rightClick, startDeg: 135, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
        StageRadialSectorSpec(action: .middleClick, startDeg: 105, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
    ]
}

func stageRadialOuterPasteSector(
    isLandscape: Bool,
    railEdge: StageRailHorizontalEdge = .trailing
) -> StageRadialSectorSpec {
    let r0 = stageRadialOuterMinPt
    let r1 = stageRadialOuterMaxPt
    let start: CGFloat
    if !isLandscape {
        start = -125
    } else {
        start = railEdge == .leading ? -35 : 145
    }
    return StageRadialSectorSpec(
        action: .pasteFromPhone,
        startDeg: start,
        sweepDeg: 70,
        innerRadiusPt: r0,
        outerRadiusPt: r1
    )
}

private func normalizeStageSignedDeg(_ deg: CGFloat) -> CGFloat {
    var d = deg.truncatingRemainder(dividingBy: 360)
    if d > 180 { d -= 360 }
    if d < -180 { d += 360 }
    return d
}

func clampStageRadialFanCenter(
    anchor: CGPoint,
    viewportSize: CGSize,
    isLandscape: Bool,
    railEdge: StageRailHorizontalEdge = .trailing
) -> CGPoint {
    guard viewportSize.width > 0, viewportSize.height > 0 else {
        return anchor
    }
    if !isLandscape {
        let minX = min(viewportSize.width * 0.5, 140)
        let maxX = max(viewportSize.width * 0.5, viewportSize.width - 140)
        let minY = min(viewportSize.height * 0.5, 192)
        let maxY = max(viewportSize.height * 0.5, viewportSize.height - 42)
        return CGPoint(
            x: min(maxX, max(minX, anchor.x)),
            y: min(maxY, max(minY, anchor.y))
        )
    }
    let minX: CGFloat
    let maxX: CGFloat
    if railEdge == .leading {
        minX = min(viewportSize.width * 0.5, 42)
        maxX = max(viewportSize.width * 0.5, viewportSize.width - 192)
    } else {
        minX = min(viewportSize.width * 0.5, 192)
        maxX = max(viewportSize.width * 0.5, viewportSize.width - 42)
    }
    let minY = min(viewportSize.height * 0.5, 140)
    let maxY = max(viewportSize.height * 0.5, viewportSize.height - 140)
    return CGPoint(
        x: min(maxX, max(minX, anchor.x)),
        y: min(maxY, max(minY, anchor.y))
    )
}

func resolveStageRadialFanHit(
    dxPt: CGFloat,
    dyPt: CGFloat,
    isLandscape: Bool,
    railEdge: StageRailHorizontalEdge = .trailing
) -> StageRadialFanHit {
    guard dxPt.isFinite, dyPt.isFinite else {
        return StageRadialFanHit(
            action: nil,
            inDeadZone: true,
            isOutside: false,
            distancePt: 0,
            angleDeg: 0
        )
    }
    let dist = hypot(dxPt, dyPt)
    let rawDeg = CGFloat(atan2(Double(dyPt), Double(dxPt)) * 180.0 / Double.pi)
    if dist < stageRadialDeadZonePt {
        return StageRadialFanHit(
            action: nil,
            inDeadZone: true,
            isOutside: false,
            distancePt: dist,
            angleDeg: rawDeg
        )
    }
    let slotOffsetDeg: CGFloat
    if !isLandscape {
        slotOffsetDeg = normalizeStageSignedDeg(rawDeg + 90)
    } else if railEdge == .leading {
        slotOffsetDeg = normalizeStageSignedDeg(rawDeg)
    } else {
        slotOffsetDeg = normalizeStageSignedDeg(180 - rawDeg)
    }
    if abs(slotOffsetDeg) > 75 {
        return StageRadialFanHit(
            action: nil,
            inDeadZone: false,
            isOutside: true,
            distancePt: dist,
            angleDeg: rawDeg
        )
    }
    let inOuterCone = abs(slotOffsetDeg) <= stageRadialOuterConeHalfDeg
    let seamMidPt = (stageRadialInnerMaxPt + stageRadialOuterMinPt) * 0.5
    if inOuterCone && dist > seamMidPt {
        if dist > stageRadialOuterMaxPt {
            return StageRadialFanHit(
                action: nil,
                inDeadZone: false,
                isOutside: true,
                distancePt: dist,
                angleDeg: rawDeg
            )
        }
        return StageRadialFanHit(
            action: .pasteFromPhone,
            inDeadZone: false,
            isOutside: false,
            distancePt: dist,
            angleDeg: rawDeg
        )
    }
    if dist > stageRadialInnerMaxPt {
        return StageRadialFanHit(
            action: nil,
            inDeadZone: false,
            isOutside: true,
            distancePt: dist,
            angleDeg: rawDeg
        )
    }
    let clamped = min(74.99, max(-74.99, slotOffsetDeg))
    let idx = min(4, max(0, Int((clamped + 75) / 30)))
    let action: StageRadialFanAction
    switch idx {
    case 0: action = .undo
    case 1: action = .copySync
    case 2: action = .paste
    case 3: action = .rightClick
    default: action = .middleClick
    }
    return StageRadialFanHit(
        action: action,
        inDeadZone: false,
        isOutside: false,
        distancePt: dist,
        angleDeg: rawDeg
    )
}

func resolveStageRadialFanTouchHit(
    anchor: CGPoint,
    fingerPoint: CGPoint,
    viewportSize: CGSize,
    isLandscape: Bool,
    railEdge: StageRailHorizontalEdge = .trailing
) -> StageRadialFanHit {
    let clampedCenter = clampStageRadialFanCenter(
        anchor: anchor,
        viewportSize: viewportSize,
        isLandscape: isLandscape,
        railEdge: railEdge
    )
    return resolveStageRadialFanHit(
        dxPt: fingerPoint.x - clampedCenter.x,
        dyPt: fingerPoint.y - clampedCenter.y,
        isLandscape: isLandscape,
        railEdge: railEdge
    )
}

// MARK: - Multi-Device, Foldable (iPhone Duo) & Tablet Adaptive Stage Layout

struct StageSafeEdgeInsets: Equatable, Sendable {
    var top: CGFloat
    var leading: CGFloat
    var bottom: CGFloat
    var trailing: CGFloat

    static let zero = StageSafeEdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0)
}

enum StageFoldDivisionKind: Equatable, Sendable {
    case none
    /// Horizontal crease across center (iPhone Duo `Partially Open` mini-laptop / tabletop pose).
    case horizontal(CGRect)
    /// Vertical crease down center (iPhone Duo `Partially Open` book pose).
    case vertical(CGRect)
}

enum StageChromeMode: Equatable, Sendable {
    case bottomBar
    case verticalRail(StageRailHorizontalEdge)
    /// Native iOS 27.1 vertical system `.toolbar` mounted in iPhone Duo's dedicated hardware edge bar.
    case systemVerticalToolbar(StageRailHorizontalEdge)
    case tabletopDeck
}

enum StageLauncherHorizontalAlignment: Equatable, Sendable {
    case fill
    case center
    case trailingLeaf
}

// MARK: - Dual-Mode Half-Screen Mini-Laptop C-Deck (6-Row Tactile Porcelain ANSI Keyboard + Trackpad)

enum StageCDeckMode: String, Equatable, Sendable, CaseIterable {
    case plugin
    case keyboard
    case trackpad
}

enum StageCDeckKeyAction: Equatable, Sendable {
    case sendKey(String)
    case modifier(RemoteDesktopModifier)
    case toggleSystemIme
    case mouseClick(String)
    case shortcutUndo
    case shortcutCopy
    case shortcutPaste
}

struct StageCDeckKeySpec: Identifiable, Equatable, Sendable {
    let id: String
    let primary: String
    var secondary: String? = nil
    var weight: CGFloat = 1.0
    var repeatable: Bool = false
    var isAccent: Bool = false
    let action: StageCDeckKeyAction
}

func computeStageFlatCDeckHeightPt(usableHeightPt: CGFloat) -> CGFloat {
    guard usableHeightPt.isFinite, usableHeightPt > 0 else { return 220 }
    let ideal = (usableHeightPt * 0.50).rounded()
    return min(368, max(206, min(max(160, usableHeightPt - 140), ideal)))
}

func stageCDeckFunctionRowSpecs(isMacHost: Bool) -> [StageCDeckKeySpec] {
    var specs: [StageCDeckKeySpec] = [
        StageCDeckKeySpec(id: "fn_esc", primary: "Esc", weight: 1.15, action: .sendKey("Escape")),
        StageCDeckKeySpec(id: "fn_undo", primary: "撤销", weight: 1.15, action: .shortcutUndo),
        StageCDeckKeySpec(id: "fn_copy", primary: "复制", weight: 1.15, action: .shortcutCopy),
        StageCDeckKeySpec(id: "fn_paste", primary: "粘贴", weight: 1.15, action: .shortcutPaste),
    ]
    for f in 1...12 {
        specs.append(StageCDeckKeySpec(id: "fn_f\(f)", primary: "F\(f)", action: .sendKey("F\(f)")))
    }
    specs.append(contentsOf: [
        StageCDeckKeySpec(id: "fn_home", primary: "Home", action: .sendKey("Home")),
        StageCDeckKeySpec(id: "fn_end", primary: "End", action: .sendKey("End")),
        StageCDeckKeySpec(id: "fn_pgup", primary: "PgUp", repeatable: true, action: .sendKey("PageUp")),
        StageCDeckKeySpec(id: "fn_pgdn", primary: "PgDn", repeatable: true, action: .sendKey("PageDown")),
    ])
    if !isMacHost {
        specs.append(StageCDeckKeySpec(id: "fn_ins", primary: "Ins", action: .sendKey("Insert")))
        specs.append(StageCDeckKeySpec(id: "fn_del", primary: "Del", repeatable: true, action: .sendKey("Delete")))
    }
    return specs
}

/// Full 5-row staggered ANSI MacBook / ThinkPad matrix (paired with `stageCDeckFunctionRowSpecs` as Row 0
/// to form a complete 6-row laptop keyboard). Every row sums to `14.5` column weight units so `↑` on Row 4
/// (`[12.5..13.5]`) aligns dead-center above `↓` on Row 5 (`[12.5..13.5]`) as an Inverted-T arrow cluster.
func stageCDeckAnsiRows(isMacHost: Bool) -> [[StageCDeckKeySpec]] {
    let numberPairs: [(String, String, String)] = [
        ("grave", "`", "~"),
        ("1", "1", "!"),
        ("2", "2", "@"),
        ("3", "3", "#"),
        ("4", "4", "$"),
        ("5", "5", "%"),
        ("6", "6", "^"),
        ("7", "7", "&"),
        ("8", "8", "*"),
        ("9", "9", "("),
        ("0", "0", ")"),
        ("minus", "-", "_"),
        ("equal", "=", "+"),
    ]
    var row1: [StageCDeckKeySpec] = numberPairs.map { id, base, shifted in
        StageCDeckKeySpec(id: "r1_\(id)", primary: base, secondary: shifted, weight: 1.0, action: .sendKey(base))
    }
    row1.append(
        StageCDeckKeySpec(id: "r1_bksp", primary: "⌫", weight: 1.5, repeatable: true, action: .sendKey("Backspace"))
    )

    var row2: [StageCDeckKeySpec] = [
        StageCDeckKeySpec(id: "r2_tab", primary: "Tab", weight: 1.35, action: .sendKey("Tab")),
    ]
    for ch in "qwertyuiop" {
        let s = String(ch)
        row2.append(StageCDeckKeySpec(id: "r2_\(s)", primary: s.uppercased(), weight: 1.0, action: .sendKey(s)))
    }
    row2.append(contentsOf: [
        StageCDeckKeySpec(id: "r2_lbrack", primary: "[", secondary: "{", weight: 1.0, action: .sendKey("[")),
        StageCDeckKeySpec(id: "r2_rbrack", primary: "]", secondary: "}", weight: 1.0, action: .sendKey("]")),
        StageCDeckKeySpec(id: "r2_bslash", primary: "\\", secondary: "|", weight: 1.15, action: .sendKey("\\")),
    ])

    var row3: [StageCDeckKeySpec] = [
        StageCDeckKeySpec(id: "r3_ime", primary: "中/英", weight: 1.6, isAccent: true, action: .toggleSystemIme),
    ]
    for ch in "asdfghjkl" {
        let s = String(ch)
        row3.append(StageCDeckKeySpec(id: "r3_\(s)", primary: s.uppercased(), weight: 1.0, action: .sendKey(s)))
    }
    row3.append(contentsOf: [
        StageCDeckKeySpec(id: "r3_semi", primary: ";", secondary: ":", weight: 1.0, action: .sendKey(";")),
        StageCDeckKeySpec(id: "r3_quote", primary: "'", secondary: "\"", weight: 1.0, action: .sendKey("'")),
        StageCDeckKeySpec(id: "r3_enter", primary: "↵", weight: 1.9, isAccent: true, action: .sendKey("Enter")),
    ])

    var row4: [StageCDeckKeySpec] = [
        StageCDeckKeySpec(id: "r4_shift", primary: "⇧", weight: 2.0, action: .modifier(.shift)),
    ]
    for ch in "zxcvbnm" {
        let s = String(ch)
        row4.append(StageCDeckKeySpec(id: "r4_\(s)", primary: s.uppercased(), weight: 1.0, action: .sendKey(s)))
    }
    row4.append(contentsOf: [
        StageCDeckKeySpec(id: "r4_comma", primary: ",", secondary: "<", weight: 1.0, action: .sendKey(",")),
        StageCDeckKeySpec(id: "r4_dot", primary: ".", secondary: ">", weight: 1.0, action: .sendKey(".")),
        StageCDeckKeySpec(id: "r4_slash", primary: "/", secondary: "?", weight: 1.5, action: .sendKey("/")),
        StageCDeckKeySpec(id: "r4_up", primary: "↑", weight: 1.0, repeatable: true, action: .sendKey("ArrowUp")),
        StageCDeckKeySpec(id: "r4_del", primary: "⌦", weight: 1.0, repeatable: true, action: .sendKey("Delete")),
    ])

    var row5: [StageCDeckKeySpec] = []
    if isMacHost {
        row5.append(contentsOf: [
            StageCDeckKeySpec(id: "r5_ctrl", primary: "Ctrl", weight: 1.2, action: .modifier(.ctrl)),
            StageCDeckKeySpec(id: "r5_opt", primary: "Opt", weight: 1.2, action: .modifier(.alt)),
            StageCDeckKeySpec(id: "r5_cmd", primary: "Cmd", weight: 1.35, action: .modifier(.meta)),
        ])
    } else {
        row5.append(contentsOf: [
            StageCDeckKeySpec(id: "r5_ctrl", primary: "Ctrl", weight: 1.2, action: .modifier(.ctrl)),
            StageCDeckKeySpec(id: "r5_win", primary: "Win", weight: 1.2, action: .modifier(.meta)),
            StageCDeckKeySpec(id: "r5_alt", primary: "Alt", weight: 1.35, action: .modifier(.alt)),
        ])
    }
    row5.append(contentsOf: [
        StageCDeckKeySpec(id: "r5_space", primary: "空格", weight: 5.35, action: .sendKey("Space")),
        StageCDeckKeySpec(id: "r5_lclick", primary: "左键", weight: 1.2, action: .mouseClick("left")),
        StageCDeckKeySpec(id: "r5_rclick", primary: "右键", weight: 1.2, action: .mouseClick("right")),
        StageCDeckKeySpec(id: "r5_left", primary: "←", weight: 1.0, repeatable: true, action: .sendKey("ArrowLeft")),
        StageCDeckKeySpec(id: "r5_down", primary: "↓", weight: 1.0, repeatable: true, action: .sendKey("ArrowDown")),
        StageCDeckKeySpec(id: "r5_right", primary: "→", weight: 1.0, repeatable: true, action: .sendKey("ArrowRight")),
    ])

    return [row1, row2, row3, row4, row5]
}

struct StageAdaptiveLayoutMetrics: Equatable, Sendable {
    let containerSize: CGSize
    let effectiveSafeInsets: StageSafeEdgeInsets
    let foldDivision: StageFoldDivisionKind
    let chromeMode: StageChromeMode
    let isLargeFormat: Bool
    let canToggleHalfScreenDeck: Bool
    let railCompact: Bool
    let railTuckedInSafeGutter: Bool
    let railTopInsetPt: CGFloat
    let railBottomInsetPt: CGFloat
    let availableRailHeightPt: CGFloat
    let canvasTopPadPt: CGFloat
    let canvasBottomPadPt: CGFloat
    let compactBottomBar: Bool
    let bottomBarMaxWidthPt: CGFloat?
    let showBottomBarPointerToggle: Bool
    let launcherCardMaxWidthPt: CGFloat?
    let launcherHorizontalAlignment: StageLauncherHorizontalAlignment
    let launcherHorizontalMarginPt: CGFloat
    let launcherGridColumns: Int
    let launcherWindowCardWidthPt: CGFloat
    let launcherWindowPreviewHeightPt: CGFloat
    let launcherMaxFullHeightPt: CGFloat
    /// Primary unobstructed leaf rect for floating pills/toasts so nothing straddles a vertical book fold.
    let primaryOverlayFrame: CGRect
}

func computeStageLauncherGridColumns(containerWidthPt: CGFloat) -> Int {
    guard containerWidthPt.isFinite, containerWidthPt > 0 else { return 4 }
    if containerWidthPt >= 620 { return 6 }
    if containerWidthPt >= 480 { return 5 }
    return 4
}

/// Pure multi-device layout resolver covering standard phones, iPhone Duo (Closed outer `466x678` / `678x466`,
/// Partially Open tabletop & book poses with `ReservedRegion.division`, Fully Open inner `951x669` / `669x951`,
/// vertical system bar & camera `ReservedRegion.occlusion`), and iPad (portrait, landscape, Split View, Stage Manager).
func resolveStageAdaptiveLayout(
    containerSize: CGSize,
    safeInsets: StageSafeEdgeInsets,
    occlusionFrames: [CGRect] = [],
    divisionFrames: [CGRect] = [],
    systemVerticalBarEdge: StageRailHorizontalEdge? = nil,
    tabletopDeckCollapsed: Bool = false,
    manualHalfScreenDeck: Bool = false
) -> StageAdaptiveLayoutMetrics {
    let w = max(1, containerSize.width.isFinite ? containerSize.width : 1)
    let h = max(1, containerSize.height.isFinite ? containerSize.height : 1)
    let containerRect = CGRect(x: 0, y: 0, width: w, height: h)

    var effTop = max(0, safeInsets.top.isFinite ? safeInsets.top : 0)
    var effLeading = max(0, safeInsets.leading.isFinite ? safeInsets.leading : 0)
    var effBottom = max(0, safeInsets.bottom.isFinite ? safeInsets.bottom : 0)
    var effTrailing = max(0, safeInsets.trailing.isFinite ? safeInsets.trailing : 0)

    // Merge active camera / Dynamic Island occlusion regions near edges so neither the 1:1 Stage canvas
    // nor floating rails ever collide with iPhone Duo's outer corner camera or active inner camera.
    for rawOcc in occlusionFrames {
        let occ = rawOcc.intersection(containerRect)
        guard !occ.isNull, !occ.isEmpty, occ.width > 1, occ.height > 1 else { continue }
        let touchesLeading = occ.minX <= w * 0.18
        let touchesTrailing = occ.maxX >= w * 0.82
        let touchesTop = occ.minY <= h * 0.18
        let touchesBottom = occ.maxY >= h * 0.82

        let isFullVerticalBar = occ.height >= h * 0.28 || occ.height >= occ.width * 2.2
        let isCornerPunchHole = (touchesTop || touchesBottom) && (touchesLeading || touchesTrailing) &&
            occ.width <= min(w, h) * 0.18 && occ.height <= min(w, h) * 0.18
        if isCornerPunchHole {
            // Corner camera punch-hole: never carve a full-height 55-64pt side gutter out of the 1:1 Stage canvas.
            if touchesTop && systemVerticalBarEdge == nil {
                effTop = max(effTop, min(h * 0.12, occ.maxY))
            }
            continue
        }
        if touchesLeading && (isFullVerticalBar || (!touchesTop && !touchesBottom) || systemVerticalBarEdge == .leading) {
            effLeading = max(effLeading, min(w * 0.24, occ.maxX))
        } else if touchesTrailing && (isFullVerticalBar || (!touchesTop && !touchesBottom) || systemVerticalBarEdge == .trailing) {
            effTrailing = max(effTrailing, min(w * 0.24, w - occ.minX))
        } else if touchesTop {
            effTop = max(effTop, min(h * 0.22, occ.maxY))
        } else if touchesBottom {
            effBottom = max(effBottom, min(h * 0.22, h - occ.minY))
        }
    }

    let resolvedSafe = StageSafeEdgeInsets(
        top: effTop,
        leading: effLeading,
        bottom: effBottom,
        trailing: effTrailing
    )

    // Classify active folding hinge division (iOS 27.1 `ReservedRegion.Kind.division`).
    var foldDivision: StageFoldDivisionKind = .none
    for rawDiv in divisionFrames {
        let div = rawDiv.intersection(containerRect)
        guard !div.isNull, !div.isEmpty else { continue }
        if div.width > div.height * 1.5,
           div.minY - effTop >= 140,
           (h - effBottom) - div.maxY >= 150 {
            foldDivision = .horizontal(div)
            break
        } else if div.height > div.width * 1.5,
                  div.minX - effLeading >= 150,
                  (w - effTrailing) - div.maxX >= 150 {
            foldDivision = .vertical(div)
            break
        }
    }

    let minSide = min(w, h)
    let isLargeFormat = minSide >= 560 || max(w, h) >= 920
    let canToggleHalfScreenDeck = w >= 560 && h >= 450
    let isLandscape = w > h
    let hasHorizontalFold: Bool = {
        if case .horizontal = foldDivision { return true }
        return false
    }()

    let chromeMode: StageChromeMode
    if (hasHorizontalFold && !tabletopDeckCollapsed) || (manualHalfScreenDeck && canToggleHalfScreenDeck) {
        chromeMode = .tabletopDeck
    } else if let sysEdge = systemVerticalBarEdge {
        chromeMode = .systemVerticalToolbar(sysEdge)
    } else if isLandscape {
        chromeMode = .verticalRail(.trailing)
    } else {
        chromeMode = .bottomBar
    }

    let isRailOrSysToolbar: Bool = {
        switch chromeMode {
        case .verticalRail, .systemVerticalToolbar:
            return true
        case .bottomBar, .tabletopDeck:
            return false
        }
    }()
    // Large-format flat tablets / iPad windows (`minSide >= 560 || effTop >= 18` without Duo's
    // dedicated hardware vertical toolbar edge) keep persistent top & bottom system safe-area bars
    // in landscape, so both the 1:1 Stage canvas and the floating vertical rail must clear the full
    // `effBottom` safe inset instead of compact-phone 6..8pt Home-Indicator tucking.
    let preservesBottomSafeAreaInRail = (minSide >= 560 || effTop >= 18) && systemVerticalBarEdge == nil
    let canvasTopPadPt: CGFloat = effTop > 0
        ? effTop + (isRailOrSysToolbar ? 2 : 1)
        : 2
    let canvasBottomPadPt: CGFloat = {
        guard isRailOrSysToolbar else { return 2 }
        if preservesBottomSafeAreaInRail {
            return effBottom > 0 ? effBottom + 2 : 2
        }
        return max(2, min(effBottom, 6) + 2)
    }()

    let usableHeight = max(120, h - effTop - effBottom)
    var railTuckedInSafeGutter = false
    var railTopInset: CGFloat = max(4, effTop + 2)
    var railBottomInset: CGFloat = preservesBottomSafeAreaInRail
        ? max(4, effBottom + 2)
        : max(4, min(effBottom, 8) + 2)
    var availableRailHeight = max(120, h - railTopInset - railBottomInset)

    if case .verticalRail(let railEdge) = chromeMode {
        let gutterWidth = (railEdge == .leading) ? effLeading : effTrailing
        if gutterWidth >= 54 {
            var gutterTop: CGFloat = max(effTop + 4, safeInsets.top < 24 ? 128 : (effTop + 6))
            var gutterBottom: CGFloat = h - max(8, min(effBottom, 16) + 6)
            for rawOcc in occlusionFrames {
                let occ = rawOcc.intersection(containerRect)
                guard !occ.isNull, !occ.isEmpty, occ.width > 1, occ.height > 1 else { continue }
                let inGutter = (railEdge == .leading)
                    ? (occ.minX <= gutterWidth + 8)
                    : (occ.maxX >= w - gutterWidth - 8)
                guard inGutter else { continue }
                if occ.midY <= h * 0.5 {
                    gutterTop = max(gutterTop, occ.maxY + 8)
                } else {
                    gutterBottom = min(gutterBottom, occ.minY - 8)
                }
            }
            let gutterClearSpan = gutterBottom - gutterTop
            if gutterClearSpan >= 390 {
                railTuckedInSafeGutter = true
                railTopInset = gutterTop
                railBottomInset = max(8, h - gutterBottom)
                availableRailHeight = gutterClearSpan
            }
        }
    }
    let railCompact = availableRailHeight < (railTuckedInSafeGutter ? 430 : 456)

    let usableWidth = max(200, w - effLeading - effTrailing)
    let compactBottomBar = usableWidth < 400
    let bottomBarMaxWidth: CGFloat? = usableWidth >= 580 ? 560 : nil
    let showBottomBarPointerToggle = usableWidth >= 500

    let launcherCardMaxWidth: CGFloat?
    let launcherAlignment: StageLauncherHorizontalAlignment
    let launcherHorizontalMargin: CGFloat
    let primaryOverlayFrame: CGRect

    let flatOverlayHeight: CGFloat = {
        guard chromeMode == .tabletopDeck else { return usableHeight }
        let cDeckH = computeStageFlatCDeckHeightPt(usableHeightPt: usableHeight)
        return max(140, usableHeight - cDeckH - 8)
    }()

    switch foldDivision {
    case .vertical(let divRect):
        let trailingLeafWidth = max(280, (w - effTrailing) - divRect.maxX - 12)
        launcherCardMaxWidth = trailingLeafWidth
        launcherAlignment = .trailingLeaf
        launcherHorizontalMargin = effTrailing + 6
        primaryOverlayFrame = CGRect(
            x: divRect.maxX,
            y: effTop,
            width: max(160, (w - effTrailing) - divRect.maxX),
            height: flatOverlayHeight
        )
    case .horizontal(let divRect):
        if usableWidth >= 620 {
            launcherCardMaxWidth = min(usableWidth - 24, 720)
            launcherAlignment = .center
            launcherHorizontalMargin = 12
        } else {
            launcherCardMaxWidth = nil
            launcherAlignment = .fill
            launcherHorizontalMargin = 0
        }
        let topPaneH = max(140, divRect.minY - effTop)
        primaryOverlayFrame = CGRect(
            x: effLeading,
            y: effTop,
            width: usableWidth,
            height: chromeMode == .tabletopDeck ? topPaneH : usableHeight
        )
    case .none:
        if usableWidth >= 620 {
            launcherCardMaxWidth = min(usableWidth - 28, 720)
            launcherAlignment = .center
            launcherHorizontalMargin = 14
        } else {
            launcherCardMaxWidth = nil
            launcherAlignment = .fill
            launcherHorizontalMargin = 0
        }
        primaryOverlayFrame = CGRect(
            x: effLeading,
            y: effTop,
            width: usableWidth,
            height: flatOverlayHeight
        )
    }

    let effectiveLauncherWidth = launcherCardMaxWidth ?? usableWidth
    let gridCols = computeStageLauncherGridColumns(containerWidthPt: effectiveLauncherWidth)
    let largeCards = effectiveLauncherWidth >= 580
    let winCardW: CGFloat = largeCards ? 168 : 144
    let winPreviewH: CGFloat = largeCards ? 126 : 108
    let maxFullH = min(max(260, h - effTop - 8), isLargeFormat ? 860 : max(260, h - effTop - 8))

    return StageAdaptiveLayoutMetrics(
        containerSize: CGSize(width: w, height: h),
        effectiveSafeInsets: resolvedSafe,
        foldDivision: foldDivision,
        chromeMode: chromeMode,
        isLargeFormat: isLargeFormat,
        canToggleHalfScreenDeck: canToggleHalfScreenDeck,
        railCompact: railCompact,
        railTuckedInSafeGutter: railTuckedInSafeGutter,
        railTopInsetPt: railTopInset,
        railBottomInsetPt: railBottomInset,
        availableRailHeightPt: availableRailHeight,
        canvasTopPadPt: canvasTopPadPt,
        canvasBottomPadPt: canvasBottomPadPt,
        compactBottomBar: compactBottomBar,
        bottomBarMaxWidthPt: bottomBarMaxWidth,
        showBottomBarPointerToggle: showBottomBarPointerToggle,
        launcherCardMaxWidthPt: launcherCardMaxWidth,
        launcherHorizontalAlignment: launcherAlignment,
        launcherHorizontalMarginPt: launcherHorizontalMargin,
        launcherGridColumns: gridCols,
        launcherWindowCardWidthPt: winCardW,
        launcherWindowPreviewHeightPt: winPreviewH,
        launcherMaxFullHeightPt: maxFullH,
        primaryOverlayFrame: primaryOverlayFrame
    )
}

// MARK: - Unified Single-Surface 3-Detent Stage Launcher Kinematics

enum StageLauncherPresentation: Equatable, Sendable {
    case closed
    case quickPeek
    case full
}

/// Pure 1:1 linear sheet height tracking in `[0, fullPt]` with gentle rubber-band resistance above `fullPt`.
func clampStageSheetHeight(
    unclampedHeightPt: CGFloat,
    fullPt: CGFloat
) -> CGFloat {
    guard unclampedHeightPt.isFinite, unclampedHeightPt > 0 else { return 0 }
    let safeFull = max(240, fullPt)
    if unclampedHeightPt <= safeFull { return unclampedHeightPt }
    let over = unclampedHeightPt - safeFull
    let maxRubber = max(6, min(safeFull * 0.035, 28))
    let stretch = maxRubber * (1 - 1 / (1 + (over * 0.35) / maxRubber))
    return safeFull + stretch
}

/// Monotonic backdrop scrim opacity proportional to live sheet height (`0 -> 0.28` at `peekPt`, `-> 0.42` at `fullPt`).
func computeStageLauncherScrimAlpha(
    heightPt: CGFloat,
    peekPt: CGFloat,
    fullPt: CGFloat
) -> CGFloat {
    let safePeek = max(180, peekPt)
    let safeFull = max(safePeek + 120, fullPt)
    let h = heightPt.isFinite ? max(0, heightPt) : 0
    let peekProgress = min(1, max(0, h / safePeek))
    let fullProgress = min(1, max(0, (h - safePeek) / max(1, safeFull - safePeek)))
    return min(0.42, max(0, 0.28 * peekProgress + 0.14 * fullProgress))
}

/// Resolves the release target detent (`.closed` / `.quickPeek` / `.full`) from live sheet height and upward velocity.
func resolveStageLauncherDetent(
    heightPt: CGFloat,
    velocityUpPtPerSec: CGFloat,
    peekPt: CGFloat,
    fullPt: CGFloat,
    origin: StageLauncherPresentation,
    stepFlingVelocityPtPerSec: CGFloat,
    fastFlingVelocityPtPerSec: CGFloat,
    minFlingPullPt: CGFloat
) -> StageLauncherPresentation {
    let safePeek = max(180, peekPt)
    let safeFull = max(safePeek + 120, fullPt)
    let h = heightPt.isFinite ? max(0, heightPt) : 0
    let vUp = velocityUpPtPerSec.isFinite ? velocityUpPtPerSec : 0
    let stepV = max(1, stepFlingVelocityPtPerSec)
    let fastV = max(stepV * 1.5, fastFlingVelocityPtPerSec)

    if vUp >= fastV && h >= minFlingPullPt {
        return .full
    }
    if vUp <= -fastV {
        return .closed
    }
    if vUp >= stepV && h >= minFlingPullPt {
        return (origin == .closed && h < safePeek * 0.85) ? .quickPeek : .full
    }
    if vUp <= -stepV {
        return (origin == .full && h > safePeek * 0.85) ? .quickPeek : .closed
    }

    let span = max(1, safeFull - safePeek)
    let lowThreshold: CGFloat
    let highThreshold: CGFloat
    switch origin {
    case .closed:
        lowThreshold = safePeek * 0.32
        highThreshold = (safePeek + safeFull) * 0.5
    case .quickPeek:
        lowThreshold = safePeek * 0.65
        highThreshold = safePeek + span * 0.32
    case .full:
        lowThreshold = safePeek * 0.55
        highThreshold = safeFull - span * 0.25
    }
    if h < lowThreshold { return .closed }
    if h < highThreshold { return .quickPeek }
    return .full
}

// MARK: - Per-Host Persistent Stage App Icon Disk Store (ADR-0153)

final class StageHostIconDiskStore: @unchecked Sendable {
    static let maxEntries = 512
    static let maxIconBase64Bytes = 262_144

    private struct PersistedEntry: Codable {
        let key: String
        let base64: String
    }

    private struct PersistedPayload: Codable {
        let version: Int
        let entries: [PersistedEntry]
    }

    private static let diskQueue = DispatchQueue(label: "com.orbising.orbis.stage-host-icon-disk", qos: .utility)
    private static let generationLock = NSLock()
    private static var fileGenerations: [String: UInt64] = [:]

    private static func currentGeneration(for fileKey: String) -> UInt64 {
        generationLock.lock()
        defer { generationLock.unlock() }
        return fileGenerations[fileKey] ?? 0
    }

    @discardableResult
    private static func bumpGeneration(for fileKey: String) -> UInt64 {
        generationLock.lock()
        defer { generationLock.unlock() }
        let next = (fileGenerations[fileKey] ?? 0) &+ 1
        fileGenerations[fileKey] = next
        return next
    }

    private let rootDirectoryProvider: @Sendable () -> URL
    private let namespaceKey: String
    private let lock = NSLock()

    private var activeHostId: String?
    private var hostEpoch: UInt64 = 0
    private var loadedForEpoch: Bool = true
    private var dirtyBeforeLoad: Bool = false
    private var onWarmLoaded: (@Sendable () -> Void)?
    private var orderedKeys: [String] = []
    private var iconsByKey: [String: String] = [:]
    private var iconsByNormalizedKey: [String: String] = [:]

    init(rootDirectory: URL? = nil) {
        if let rootDirectory {
            self.rootDirectoryProvider = { rootDirectory }
            self.namespaceKey = rootDirectory.path
        } else {
            self.rootDirectoryProvider = { Self.defaultRootDirectory() }
            self.namespaceKey = "orbis_default_stage_icons"
        }
    }

    func setOnWarmLoaded(_ handler: (@Sendable () -> Void)?) {
        lock.lock()
        onWarmLoaded = handler
        lock.unlock()
    }

    static func defaultRootDirectory() -> URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("orbis_stage_icons", isDirectory: true)
    }

    private static func normalizeLookupKey(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
            .lowercased()
    }

    private static func hostFileName(for hostId: String) -> String {
        let digest = SHA256.hash(data: Data(hostId.utf8))
        let hex = digest.prefix(16).map { String(format: "%02x", $0) }.joined()
        return "\(hex).json"
    }

    private func fileGenerationKey(for hostId: String) -> String {
        "\(namespaceKey)#\(Self.hostFileName(for: hostId))"
    }

    private func buildSnapshotPayloadLocked() -> PersistedPayload {
        let entries = orderedKeys.compactMap { key -> PersistedEntry? in
            guard let b64 = iconsByKey[key] else { return nil }
            return PersistedEntry(key: key, base64: b64)
        }
        return PersistedPayload(version: 1, entries: entries)
    }

    private func rebuildNormalizedIndexLocked() {
        iconsByNormalizedKey.removeAll(keepingCapacity: true)
        for key in orderedKeys {
            if let b64 = iconsByKey[key] {
                iconsByNormalizedKey[Self.normalizeLookupKey(key)] = b64
            }
        }
    }

    @discardableResult
    private func trimOverflowLocked() -> Bool {
        guard orderedKeys.count > Self.maxEntries else { return false }
        let overflow = orderedKeys.count - Self.maxEntries
        let evicted = orderedKeys.prefix(overflow)
        orderedKeys.removeFirst(overflow)
        for key in evicted {
            iconsByKey.removeValue(forKey: key)
        }
        rebuildNormalizedIndexLocked()
        return true
    }

    private func lookupLocked(appId: String?, bundleId: String?) -> String? {
        for candidate in [appId, bundleId] {
            guard let trimmed = candidate?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !trimmed.isEmpty else {
                continue
            }
            if let exact = iconsByKey[trimmed] {
                return exact
            }
            if let norm = iconsByNormalizedKey[Self.normalizeLookupKey(trimmed)] {
                return norm
            }
        }
        return nil
    }

    @discardableResult
    func setHostId(_ rawHostId: String?) -> Bool {
        let normalized: String? = {
            guard let trimmed = rawHostId?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !trimmed.isEmpty else {
                return nil
            }
            return trimmed
        }()

        var warmLoadParams: (hostId: String, epoch: UInt64, fileKey: String, expectedGen: UInt64)?
        lock.lock()
        if activeHostId == normalized {
            lock.unlock()
            return false
        }
        activeHostId = normalized
        hostEpoch &+= 1
        let targetEpoch = hostEpoch
        dirtyBeforeLoad = false
        orderedKeys.removeAll(keepingCapacity: false)
        iconsByKey.removeAll(keepingCapacity: false)
        iconsByNormalizedKey.removeAll(keepingCapacity: false)
        if let targetHost = normalized {
            loadedForEpoch = false
            let fileKey = fileGenerationKey(for: targetHost)
            let expectedGen = Self.currentGeneration(for: fileKey)
            warmLoadParams = (targetHost, targetEpoch, fileKey, expectedGen)
        } else {
            loadedForEpoch = true
        }
        lock.unlock()

        if let params = warmLoadParams {
            Self.diskQueue.async { [weak self] in
                self?.performWarmLoad(
                    hostId: params.hostId,
                    epoch: params.epoch,
                    fileKey: params.fileKey,
                    expectedGen: params.expectedGen
                )
            }
        }
        return true
    }

    private func performWarmLoad(
        hostId: String,
        epoch: UInt64,
        fileKey: String,
        expectedGen: UInt64
    ) {
        let root = rootDirectoryProvider()
        let url = root.appendingPathComponent(Self.hostFileName(for: hostId), isDirectory: false)
        var loadedEntries: [(key: String, base64: String)] = []
        if Self.currentGeneration(for: fileKey) == expectedGen,
           let data = try? Data(contentsOf: url),
           let decoded = try? JSONDecoder().decode(PersistedPayload.self, from: data) {
            for entry in decoded.entries {
                let key = String(entry.key.trimmingCharacters(in: .whitespacesAndNewlines).prefix(256))
                let b64 = entry.base64.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !key.isEmpty, !b64.isEmpty, b64.utf8.count <= Self.maxIconBase64Bytes else { continue }
                loadedEntries.append((key: key, base64: b64))
            }
        }

        var mergedSnapshot: (payload: PersistedPayload, expectedGen: UInt64)?
        var didHydrateFromDisk = false

        lock.lock()
        guard activeHostId == hostId, hostEpoch == epoch, !loadedForEpoch else {
            lock.unlock()
            return
        }
        let genValid = Self.currentGeneration(for: fileKey) == expectedGen
        if genValid, !loadedEntries.isEmpty {
            let liveKeys = orderedKeys
            var liveIcons = iconsByKey
            let cap = min(Self.maxEntries, loadedEntries.count + liveKeys.count)
            orderedKeys.removeAll(keepingCapacity: true)
            orderedKeys.reserveCapacity(cap)
            iconsByKey.removeAll(keepingCapacity: true)
            iconsByKey.reserveCapacity(cap)
            iconsByNormalizedKey.removeAll(keepingCapacity: true)
            iconsByNormalizedKey.reserveCapacity(cap)

            for item in loadedEntries where liveIcons[item.key] == nil {
                if iconsByKey[item.key] == nil {
                    orderedKeys.append(item.key)
                } else if let idx = orderedKeys.firstIndex(of: item.key) {
                    orderedKeys.remove(at: idx)
                    orderedKeys.append(item.key)
                }
                iconsByKey[item.key] = item.base64
                iconsByNormalizedKey[Self.normalizeLookupKey(item.key)] = item.base64
                didHydrateFromDisk = true
            }
            for key in liveKeys {
                if let b64 = liveIcons.removeValue(forKey: key) {
                    orderedKeys.append(key)
                    iconsByKey[key] = b64
                    iconsByNormalizedKey[Self.normalizeLookupKey(key)] = b64
                }
            }
            if trimOverflowLocked() {
                dirtyBeforeLoad = true
            }
        }
        loadedForEpoch = true
        if dirtyBeforeLoad, genValid {
            mergedSnapshot = (
                payload: buildSnapshotPayloadLocked(),
                expectedGen: expectedGen
            )
        }
        dirtyBeforeLoad = false
        let warmCallback = didHydrateFromDisk ? onWarmLoaded : nil
        lock.unlock()

        if let snap = mergedSnapshot {
            Self.writeSnapshotOnDiskQueue(root: root, url: url, fileKey: fileKey, expectedGen: snap.expectedGen, payload: snap.payload)
        }
        warmCallback?()
    }

    private static func writeSnapshotOnDiskQueue(
        root: URL,
        url: URL,
        fileKey: String,
        expectedGen: UInt64,
        payload: PersistedPayload
    ) {
        guard currentGeneration(for: fileKey) == expectedGen else { return }
        do {
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            let encoded = try JSONEncoder().encode(payload)
            guard currentGeneration(for: fileKey) == expectedGen else { return }
            try encoded.write(to: url, options: .atomic)
        } catch {
            // Best-effort cache write; in-memory state remains intact.
        }
    }

    /// Non-blocking `O(1)` in-memory lookup; never performs disk I/O.
    func lookup(appId: String?, bundleId: String?) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return lookupLocked(appId: appId, bundleId: bundleId)
    }

    /// Non-blocking `O(1)` read of currently cached icon keys in memory; never performs disk I/O.
    func knownAppIds() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        if orderedKeys.count <= Self.maxEntries {
            return orderedKeys
        }
        return Array(orderedKeys.suffix(Self.maxEntries))
    }

    func ingestAndHydrate(
        apps: [StageLauncherApp],
        windows: [StageLauncherWindow]
    ) -> (apps: [StageLauncherApp], windows: [StageLauncherWindow]) {
        var snapshotToPersist: (hostId: String, fileKey: String, expectedGen: UInt64, payload: PersistedPayload)?
        let hydratedApps: [StageLauncherApp]
        let hydratedWindows: [StageLauncherWindow]

        lock.lock()
        var dirty = false

        func touchExisting(_ rawKey: String?) {
            guard let trimmed = rawKey?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !trimmed.isEmpty,
                  iconsByKey[trimmed] != nil else {
                return
            }
            if let idx = orderedKeys.firstIndex(of: trimmed), idx != orderedKeys.count - 1 {
                orderedKeys.remove(at: idx)
                orderedKeys.append(trimmed)
            }
        }

        func putIcon(key rawKey: String?, base64: String) {
            let trimmedB64 = base64.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedB64.isEmpty, trimmedB64.utf8.count <= Self.maxIconBase64Bytes else { return }
            guard let raw = rawKey?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty else {
                return
            }
            let boundedKey = String(raw.prefix(256))
            if iconsByKey[boundedKey] != trimmedB64 {
                iconsByKey[boundedKey] = trimmedB64
                dirty = true
            }
            iconsByNormalizedKey[Self.normalizeLookupKey(boundedKey)] = trimmedB64
            if let idx = orderedKeys.firstIndex(of: boundedKey) {
                if idx != orderedKeys.count - 1 {
                    orderedKeys.remove(at: idx)
                    orderedKeys.append(boundedKey)
                }
            } else {
                orderedKeys.append(boundedKey)
                dirty = true
            }
        }

        for app in apps {
            if let b64 = app.iconPngBase64, !b64.isEmpty {
                putIcon(key: app.appId, base64: b64)
                if let bid = app.bundleId, !bid.isEmpty, bid != app.appId {
                    putIcon(key: bid, base64: b64)
                }
            } else {
                touchExisting(app.appId)
                if let bid = app.bundleId, bid != app.appId {
                    touchExisting(bid)
                }
            }
        }

        for win in windows {
            if let b64 = win.iconPngBase64, !b64.isEmpty {
                putIcon(key: win.bundleId, base64: b64)
            } else {
                touchExisting(win.bundleId)
            }
        }

        if trimOverflowLocked() {
            dirty = true
        }

        hydratedApps = apps.map { app in
            if let b64 = app.iconPngBase64, !b64.isEmpty {
                return app
            }
            guard let cached = lookupLocked(appId: app.appId, bundleId: app.bundleId) else {
                return app
            }
            return app.withIconPngBase64(cached)
        }

        hydratedWindows = windows.map { win in
            if let b64 = win.iconPngBase64, !b64.isEmpty {
                return win
            }
            guard let cached = lookupLocked(appId: win.bundleId, bundleId: win.bundleId) else {
                return win
            }
            return win.withIconPngBase64(cached)
        }

        if dirty, let hostId = activeHostId {
            if loadedForEpoch {
                let fileKey = fileGenerationKey(for: hostId)
                let expectedGen = Self.currentGeneration(for: fileKey)
                snapshotToPersist = (
                    hostId: hostId,
                    fileKey: fileKey,
                    expectedGen: expectedGen,
                    payload: buildSnapshotPayloadLocked()
                )
            } else {
                dirtyBeforeLoad = true
            }
        }
        lock.unlock()

        if let snap = snapshotToPersist {
            let provider = rootDirectoryProvider
            let fileName = Self.hostFileName(for: snap.hostId)
            Self.diskQueue.async {
                let root = provider()
                let url = root.appendingPathComponent(fileName, isDirectory: false)
                Self.writeSnapshotOnDiskQueue(
                    root: root,
                    url: url,
                    fileKey: snap.fileKey,
                    expectedGen: snap.expectedGen,
                    payload: snap.payload
                )
            }
        }

        return (apps: hydratedApps, windows: hydratedWindows)
    }

    func purgeHost(_ rawHostId: String?) {
        guard let trimmed = rawHostId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return
        }
        let fileKey = fileGenerationKey(for: trimmed)

        lock.lock()
        Self.bumpGeneration(for: fileKey)
        if activeHostId == trimmed {
            orderedKeys.removeAll(keepingCapacity: false)
            iconsByKey.removeAll(keepingCapacity: false)
            iconsByNormalizedKey.removeAll(keepingCapacity: false)
            dirtyBeforeLoad = false
            loadedForEpoch = true
        }
        lock.unlock()

        let provider = rootDirectoryProvider
        let fileName = Self.hostFileName(for: trimmed)
        Self.diskQueue.async {
            let url = provider().appendingPathComponent(fileName, isDirectory: false)
            try? FileManager.default.removeItem(at: url)
        }
    }

    func flushForTesting() {
        Self.diskQueue.sync {}
    }
}

// MARK: - Stage Bidirectional Plugin Surface & Stateful Porcelain Primitives (ADR-0158)

func stagePluginLocalizedText(_ primary: String, english: String?, language: AppLanguage = AppLocalization.shared.language) -> String {
    if language == .english, let english, !english.isEmpty {
        return english
    }
    return primary
}

enum StagePluginButtonBehavior: String, Equatable, Sendable {
    case tap
    case hold
    case toggle
}

enum StagePluginTone: String, Equatable, Sendable {
    case `default`
    case accent
    case danger
}

enum StagePluginStatusTone: String, Equatable, Sendable {
    case neutral
    case accent
    case live
    case warning
}

struct StagePluginButtonControl: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    var labelEn: String? = nil
    var icon: String? = nil
    var behavior: StagePluginButtonBehavior = .tap
    var tone: StagePluginTone = .default
    var wide: Bool = false

    var displayLabel: String {
        stagePluginLocalizedText(label, english: labelEn)
    }
}

struct StagePluginSegmentOption: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    var labelEn: String? = nil
    var icon: String? = nil

    var displayLabel: String {
        stagePluginLocalizedText(label, english: labelEn)
    }
}

struct StagePluginSegmentedControl: Identifiable, Equatable, Sendable {
    let id: String
    var label: String? = nil
    var labelEn: String? = nil
    let options: [StagePluginSegmentOption]

    var displayLabel: String? {
        guard let label else { return nil }
        return stagePluginLocalizedText(label, english: labelEn)
    }
}

struct StagePluginSliderControl: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    var labelEn: String? = nil
    var icon: String? = nil
    let min: Double
    let max: Double
    let step: Double
    var unit: String? = nil
    var precision: Int = 0

    var displayLabel: String {
        stagePluginLocalizedText(label, english: labelEn)
    }

    func formattedValue(_ raw: Double) -> String {
        let clamped = Swift.min(max, Swift.max(min, raw))
        let numText: String
        if precision <= 0 {
            numText = "\(Int(clamped.rounded()))"
        } else {
            numText = String(format: "%.\(Swift.min(2, precision))f", clamped)
        }
        if let unit, !unit.isEmpty {
            if unit == "f/" {
                return "f/\(numText)"
            }
            return unit == "°" || unit == "%" ? "\(numText)\(unit)" : "\(numText) \(unit)"
        }
        return numText
    }
}

struct StagePluginScrubControl: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    var labelEn: String? = nil
    var icon: String? = nil
    var unit: String? = nil

    var displayLabel: String {
        stagePluginLocalizedText(label, english: labelEn)
    }
}

struct StagePluginDialControl: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    var labelEn: String? = nil
    var icon: String? = nil
    var unit: String? = nil
    var shuttle: Bool = false
    var stepLabel: String? = nil
    var stepLabelEn: String? = nil

    var displayLabel: String {
        stagePluginLocalizedText(label, english: labelEn)
    }

    var displayStepLabel: String? {
        guard let stepLabel else { return nil }
        return stagePluginLocalizedText(stepLabel, english: stepLabelEn)
    }
}

struct StagePluginImuControl: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    var labelEn: String? = nil
    var icon: String? = nil
    var tone: StagePluginTone = .default
    var wide: Bool = true
    var hint: String? = nil
    var hintEn: String? = nil

    var displayLabel: String {
        stagePluginLocalizedText(label, english: labelEn)
    }

    var displayHint: String? {
        guard let hint else { return nil }
        return stagePluginLocalizedText(hint, english: hintEn)
    }
}

struct StagePluginImuSample: Equatable, Sendable {
    let pitch: Double
    let yaw: Double
    let roll: Double
}

enum StagePluginControl: Identifiable, Equatable, Sendable {
    case button(StagePluginButtonControl)
    case segmented(StagePluginSegmentedControl)
    case slider(StagePluginSliderControl)
    case scrub(StagePluginScrubControl)
    case dial(StagePluginDialControl)
    case imu(StagePluginImuControl)

    var id: String {
        switch self {
        case .button(let c): return c.id
        case .segmented(let c): return c.id
        case .slider(let c): return c.id
        case .scrub(let c): return c.id
        case .dial(let c): return c.id
        case .imu(let c): return c.id
        }
    }
}

struct StagePluginStatusBar: Identifiable, Equatable, Sendable {
    let id: String
    var actionId: String? = nil
    var actionLabel: String? = nil
    var actionLabelEn: String? = nil
    var actionIcon: String? = nil

    var displayActionLabel: String? {
        guard let actionLabel else { return nil }
        return stagePluginLocalizedText(actionLabel, english: actionLabelEn)
    }
}

struct StagePluginSection: Identifiable, Equatable, Sendable {
    let id: String
    var title: String? = nil
    var titleEn: String? = nil
    let controls: [StagePluginControl]

    var displayTitle: String? {
        guard let title else { return nil }
        return stagePluginLocalizedText(title, english: titleEn)
    }
}

struct StagePluginSurface: Equatable, Sendable {
    let pluginId: String
    let title: String
    var titleEn: String? = nil
    let shortTitle: String
    var shortTitleEn: String? = nil
    var icon: String? = nil
    var status: StagePluginStatusBar? = nil
    let sections: [StagePluginSection]
    var pinnedIds: [String] = []

    var displayTitle: String {
        stagePluginLocalizedText(title, english: titleEn)
    }

    var displayShortTitle: String {
        stagePluginLocalizedText(shortTitle, english: shortTitleEn)
    }

    var pinnedControls: [StagePluginControl] {
        guard !pinnedIds.isEmpty else { return [] }
        var byId: [String: StagePluginControl] = [:]
        for sec in sections {
            for ctrl in sec.controls {
                byId[ctrl.id] = ctrl
            }
        }
        return pinnedIds.compactMap { byId[$0] }
    }
}

struct StagePluginStatusValue: Equatable, Sendable {
    let text: String
    var textEn: String? = nil
    var tone: StagePluginStatusTone = .neutral
    var progress: Double? = nil
    var actionLabel: String? = nil
    var actionLabelEn: String? = nil
    var actionIcon: String? = nil

    var displayText: String {
        stagePluginLocalizedText(text, english: textEn)
    }

    var displayActionLabel: String? {
        guard let actionLabel else { return nil }
        return stagePluginLocalizedText(actionLabel, english: actionLabelEn)
    }
}

enum StagePluginValue: Equatable, Sendable {
    case bool(Bool)
    case number(Double)
    case string(String)
    case status(StagePluginStatusValue)

    var boolValue: Bool? {
        if case .bool(let b) = self { return b }
        return nil
    }

    var numberValue: Double? {
        if case .number(let n) = self { return n }
        return nil
    }

    var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    var statusValue: StagePluginStatusValue? {
        if case .status(let st) = self { return st }
        return nil
    }
}

enum StagePluginActionEvent: String, Equatable, Sendable {
    case tap
    case down
    case up
    case change
    case shuttle
    case imu
}

/// Computes wrap-safe rotary dial detent ticks across the `-pi / +pi` atan2 boundary.
func computeStageDialAngleDeltaTicks(
    prevAngleRad: Double,
    nextAngleRad: Double,
    accumulatedRad: Double,
    radiansPerTick: Double = .pi / 12.0
) -> (ticks: Int, remainingRad: Double) {
    guard prevAngleRad.isFinite, nextAngleRad.isFinite, radiansPerTick > 0.001 else {
        return (0, 0)
    }
    var delta = nextAngleRad - prevAngleRad
    while delta > .pi { delta -= 2.0 * .pi }
    while delta < -.pi { delta += 2.0 * .pi }
    let total = accumulatedRad + delta
    let ticks = Int((total / radiansPerTick).rounded(.towardZero))
    let rem = total - Double(ticks) * radiansPerTick
    return (ticks, rem)
}

/// Computes gimbal-lock-free relative body-frame orientation (`q_rel = conjugate(q_anchor) * q_current`) in degrees.
func computeStageRelativeImuDegrees(
    anchorQuat: (w: Double, x: Double, y: Double, z: Double),
    currentQuat: (w: Double, x: Double, y: Double, z: Double)
) -> StagePluginImuSample {
    let n0 = sqrt(anchorQuat.w * anchorQuat.w + anchorQuat.x * anchorQuat.x + anchorQuat.y * anchorQuat.y + anchorQuat.z * anchorQuat.z)
    let nt = sqrt(currentQuat.w * currentQuat.w + currentQuat.x * currentQuat.x + currentQuat.y * currentQuat.y + currentQuat.z * currentQuat.z)
    guard n0 > 1e-6, nt > 1e-6 else {
        return StagePluginImuSample(pitch: 0, yaw: 0, roll: 0)
    }
    let w0 = anchorQuat.w / n0, x0 = anchorQuat.x / n0, y0 = anchorQuat.y / n0, z0 = anchorQuat.z / n0
    let wt = currentQuat.w / nt, xt = currentQuat.x / nt, yt = currentQuat.y / nt, zt = currentQuat.z / nt

    var wr = w0 * wt + x0 * xt + y0 * yt + z0 * zt
    var xr = w0 * xt - x0 * wt - y0 * zt + z0 * yt
    var yr = w0 * yt + x0 * zt - y0 * wt - z0 * xt
    var zr = w0 * zt - x0 * yt + y0 * xt - z0 * wt
    if wr < 0 {
        wr = -wr; xr = -xr; yr = -yr; zr = -zr
    }

    let sinp = max(-1.0, min(1.0, 2.0 * (wr * xr - yr * zr)))
    let pitchDeg = asin(sinp) * 180.0 / .pi
    let yawDeg = atan2(2.0 * (wr * yr + xr * zr), 1.0 - 2.0 * (xr * xr + yr * yr)) * 180.0 / .pi
    let rollDeg = atan2(2.0 * (wr * zr + xr * yr), 1.0 - 2.0 * (xr * xr + zr * zr)) * 180.0 / .pi

    func cleanDeg(_ v: Double) -> Double {
        guard v.isFinite else { return 0 }
        return (max(-180.0, min(180.0, v)) * 100.0).rounded() / 100.0
    }
    return StagePluginImuSample(
        pitch: cleanDeg(pitchDeg),
        yaw: cleanDeg(yawDeg),
        roll: cleanDeg(rollDeg)
    )
}

struct StagePluginSurfaceEnvelope: Equatable, Sendable {
    let sessionId: String
    let revision: Int
    let surface: StagePluginSurface?
    let state: [String: StagePluginValue]
}

struct StagePluginStatePatchEnvelope: Equatable, Sendable {
    let sessionId: String
    let pluginId: String
    let revision: Int
    let patch: [String: StagePluginValue]
    let notice: String?
    let noticeEn: String?

    var displayNotice: String? {
        guard let notice, !notice.isEmpty else { return nil }
        return stagePluginLocalizedText(notice, english: noticeEn)
    }
}

private func parseStagePluginBool(_ any: Any?) -> Bool? {
    if let n = any as? NSNumber {
        return CFGetTypeID(n) == CFBooleanGetTypeID() ? n.boolValue : nil
    }
    return any as? Bool
}

private func parseStagePluginNumber(_ any: Any?) -> Double? {
    if let n = any as? NSNumber {
        guard CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
        let d = n.doubleValue
        return d.isFinite ? d : nil
    }
    if let d = any as? Double, d.isFinite { return d }
    if let i = any as? Int { return Double(i) }
    return nil
}

func parseStagePluginValue(_ any: Any) -> StagePluginValue? {
    if let b = parseStagePluginBool(any) {
        return .bool(b)
    }
    if let d = parseStagePluginNumber(any) {
        return .number(d)
    }
    if let s = any as? String {
        return .string(s)
    }
    if let dict = any as? [String: Any], let text = dict["text"] as? String {
        let tone = (dict["tone"] as? String).flatMap(StagePluginStatusTone.init(rawValue:)) ?? .neutral
        let progress = parseStagePluginNumber(dict["progress"]).map { min(1.0, max(0.0, $0)) }
        return .status(
            StagePluginStatusValue(
                text: text,
                textEn: dict["textEn"] as? String,
                tone: tone,
                progress: progress,
                actionLabel: dict["actionLabel"] as? String,
                actionLabelEn: dict["actionLabelEn"] as? String,
                actionIcon: dict["actionIcon"] as? String
            )
        )
    }
    return nil
}

private func parseStagePluginStateDict(_ raw: Any?) -> [String: StagePluginValue] {
    guard let dict = raw as? [String: Any] else { return [:] }
    var out: [String: StagePluginValue] = [:]
    for (k, v) in dict where !k.isEmpty {
        if let parsed = parseStagePluginValue(v) {
            out[k] = parsed
        }
    }
    return out
}

private func parseStagePluginControl(_ raw: [String: Any]) -> StagePluginControl? {
    guard let kind = raw["kind"] as? String,
          let id = raw["id"] as? String, !id.isEmpty else {
        return nil
    }
    switch kind {
    case "button":
        guard let label = raw["label"] as? String, !label.isEmpty else { return nil }
        let behavior = (raw["behavior"] as? String).flatMap(StagePluginButtonBehavior.init(rawValue:)) ?? .tap
        let tone = (raw["tone"] as? String).flatMap(StagePluginTone.init(rawValue:)) ?? .default
        return .button(
            StagePluginButtonControl(
                id: id,
                label: label,
                labelEn: raw["labelEn"] as? String,
                icon: raw["icon"] as? String,
                behavior: behavior,
                tone: tone,
                wide: parseStagePluginBool(raw["wide"]) ?? false
            )
        )
    case "segmented":
        guard let rawOpts = raw["options"] as? [[String: Any]], rawOpts.count >= 2 else { return nil }
        let opts: [StagePluginSegmentOption] = rawOpts.compactMap { item in
            guard let oid = item["id"] as? String, !oid.isEmpty,
                  let olabel = item["label"] as? String, !olabel.isEmpty else {
                return nil
            }
            return StagePluginSegmentOption(
                id: oid,
                label: olabel,
                labelEn: item["labelEn"] as? String,
                icon: item["icon"] as? String
            )
        }
        guard opts.count >= 2 else { return nil }
        return .segmented(
            StagePluginSegmentedControl(
                id: id,
                label: raw["label"] as? String,
                labelEn: raw["labelEn"] as? String,
                options: opts
            )
        )
    case "slider":
        guard let label = raw["label"] as? String, !label.isEmpty,
              let minV = parseStagePluginNumber(raw["min"]),
              let maxV = parseStagePluginNumber(raw["max"]),
              let stepV = parseStagePluginNumber(raw["step"]),
              stepV > 0, maxV >= minV else {
            return nil
        }
        let prec = parseStagePluginNumber(raw["precision"]).map { min(2, max(0, Int($0.rounded()))) } ?? 0
        return .slider(
            StagePluginSliderControl(
                id: id,
                label: label,
                labelEn: raw["labelEn"] as? String,
                icon: raw["icon"] as? String,
                min: minV,
                max: maxV,
                step: stepV,
                unit: raw["unit"] as? String,
                precision: prec
            )
        )
    case "scrub":
        guard let label = raw["label"] as? String, !label.isEmpty else { return nil }
        return .scrub(
            StagePluginScrubControl(
                id: id,
                label: label,
                labelEn: raw["labelEn"] as? String,
                icon: raw["icon"] as? String,
                unit: raw["unit"] as? String
            )
        )
    case "dial":
        guard let label = raw["label"] as? String, !label.isEmpty else { return nil }
        return .dial(
            StagePluginDialControl(
                id: id,
                label: label,
                labelEn: raw["labelEn"] as? String,
                icon: raw["icon"] as? String,
                unit: raw["unit"] as? String,
                shuttle: parseStagePluginBool(raw["shuttle"]) ?? false,
                stepLabel: raw["stepLabel"] as? String,
                stepLabelEn: raw["stepLabelEn"] as? String
            )
        )
    case "imu":
        guard let label = raw["label"] as? String, !label.isEmpty else { return nil }
        let tone = (raw["tone"] as? String).flatMap(StagePluginTone.init(rawValue:)) ?? .default
        return .imu(
            StagePluginImuControl(
                id: id,
                label: label,
                labelEn: raw["labelEn"] as? String,
                icon: raw["icon"] as? String,
                tone: tone,
                wide: parseStagePluginBool(raw["wide"]) ?? true,
                hint: raw["hint"] as? String,
                hintEn: raw["hintEn"] as? String
            )
        )
    default:
        return nil
    }
}

func parseStagePluginSurface(_ raw: [String: Any]) -> StagePluginSurface? {
    guard let pluginId = raw["pluginId"] as? String, !pluginId.isEmpty,
          let title = raw["title"] as? String, !title.isEmpty,
          let shortTitle = raw["shortTitle"] as? String, !shortTitle.isEmpty,
          let rawSections = raw["sections"] as? [[String: Any]], !rawSections.isEmpty else {
        return nil
    }
    let sections: [StagePluginSection] = rawSections.compactMap { sec in
        guard let sid = sec["id"] as? String, !sid.isEmpty,
              let rawControls = sec["controls"] as? [[String: Any]] else {
            return nil
        }
        let controls = rawControls.compactMap(parseStagePluginControl)
        guard !controls.isEmpty else { return nil }
        return StagePluginSection(
            id: sid,
            title: sec["title"] as? String,
            titleEn: sec["titleEn"] as? String,
            controls: controls
        )
    }
    guard !sections.isEmpty else { return nil }

    var statusBar: StagePluginStatusBar? = nil
    if let rawStatus = raw["status"] as? [String: Any],
       let stId = rawStatus["id"] as? String, !stId.isEmpty {
        statusBar = StagePluginStatusBar(
            id: stId,
            actionId: rawStatus["actionId"] as? String,
            actionLabel: rawStatus["actionLabel"] as? String,
            actionLabelEn: rawStatus["actionLabelEn"] as? String,
            actionIcon: rawStatus["actionIcon"] as? String
        )
    }
    let pinned = (raw["pinnedIds"] as? [String])?.filter { !$0.isEmpty } ?? []
    return StagePluginSurface(
        pluginId: pluginId,
        title: title,
        titleEn: raw["titleEn"] as? String,
        shortTitle: shortTitle,
        shortTitleEn: raw["shortTitleEn"] as? String,
        icon: raw["icon"] as? String,
        status: statusBar,
        sections: sections,
        pinnedIds: Array(pinned.prefix(5))
    )
}

func parseHostDesktopStagePluginSurfaceMessage(_ raw: [String: Any]) -> StagePluginSurfaceEnvelope? {
    guard (raw["type"] as? String ?? "host.desktop.stage.plugin.surface") == "host.desktop.stage.plugin.surface",
          let sessionId = raw["sessionId"] as? String, !sessionId.isEmpty else {
        return nil
    }
    let revision = (raw["revision"] as? Int) ?? Int(parseStagePluginNumber(raw["revision"]) ?? 0)
    let surface: StagePluginSurface?
    if raw["surface"] == nil || raw["surface"] is NSNull {
        surface = nil
    } else if let surfDict = raw["surface"] as? [String: Any] {
        surface = parseStagePluginSurface(surfDict)
    } else {
        return nil
    }
    return StagePluginSurfaceEnvelope(
        sessionId: sessionId,
        revision: max(0, revision),
        surface: surface,
        state: parseStagePluginStateDict(raw["state"])
    )
}

func parseHostDesktopStagePluginStateMessage(_ raw: [String: Any]) -> StagePluginStatePatchEnvelope? {
    guard (raw["type"] as? String ?? "host.desktop.stage.plugin.state") == "host.desktop.stage.plugin.state",
          let sessionId = raw["sessionId"] as? String, !sessionId.isEmpty,
          let pluginId = raw["pluginId"] as? String, !pluginId.isEmpty else {
        return nil
    }
    let revision = (raw["revision"] as? Int) ?? Int(parseStagePluginNumber(raw["revision"]) ?? 0)
    return StagePluginStatePatchEnvelope(
        sessionId: sessionId,
        pluginId: pluginId,
        revision: max(0, revision),
        patch: parseStagePluginStateDict(raw["patch"]),
        notice: raw["notice"] as? String,
        noticeEn: raw["noticeEn"] as? String
    )
}

func buildHostDesktopStagePluginActionMessage(
    requestId: String,
    sessionId: String,
    pluginId: String,
    controlId: String,
    event: StagePluginActionEvent,
    value: StagePluginValue? = nil,
    imu: StagePluginImuSample? = nil
) -> [String: Any] {
    var msg: [String: Any] = [
        "type": "host.desktop.stage.plugin.action",
        "protocolVersion": orbisProtocolVersion,
        "requestId": requestId,
        "sessionId": sessionId,
        "pluginId": pluginId,
        "controlId": controlId,
        "event": event.rawValue,
    ]
    if let value {
        switch value {
        case .bool(let b): msg["value"] = b
        case .number(let n): msg["value"] = n
        case .string(let s): msg["value"] = s
        case .status: break
        }
    }
    if let imu {
        msg["imu"] = [
            "pitch": imu.pitch,
            "yaw": imu.yaw,
            "roll": imu.roll,
        ]
    }
    return msg
}

// MARK: - Content-Addressed Decoded Icon & Thumbnail Cache (UIKit)

#if canImport(UIKit)
@MainActor
final class StageIconCache {
    static let shared = StageIconCache()

    private let decodedIconCache = NSCache<NSString, UIImage>()
    private let thumbnailCache = NSCache<NSString, UIImage>()

    private init() {
        decodedIconCache.countLimit = 256
        thumbnailCache.countLimit = 64
    }

    private static func contentKey(for base64: String) -> NSString {
        "\(base64.utf8.count)#\(stageStableStringHash(base64))" as NSString
    }

    func ingest(apps: [StageLauncherApp], windows: [StageLauncherWindow]) {
        for app in apps {
            if let b64 = app.iconPngBase64, !b64.isEmpty {
                _ = iconImage(base64: b64)
            }
        }
        for win in windows {
            if let b64 = win.iconPngBase64, !b64.isEmpty {
                _ = iconImage(base64: b64)
            }
            if let thumb = win.thumbnailJpegBase64, !thumb.isEmpty {
                _ = thumbnailImage(windowId: win.windowId, base64: thumb)
            }
        }
    }

    func iconImage(base64: String?) -> UIImage? {
        guard let base64, !base64.isEmpty else { return nil }
        let key = Self.contentKey(for: base64)
        if let cached = decodedIconCache.object(forKey: key) {
            return cached
        }
        guard let data = Data(base64Encoded: base64), let image = UIImage(data: data) else {
            return nil
        }
        decodedIconCache.setObject(image, forKey: key)
        return image
    }

    private static func trimLegacyDropShadowFraming(from image: UIImage) -> UIImage {
        guard let cg = image.cgImage, cg.width >= 32, cg.height >= 32 else { return image }
        let w = cg.width
        let h = cg.height
        let bytesPerRow = w * 4
        var rgba = [UInt8](repeating: 0, count: bytesPerRow * h)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: &rgba,
            width: w,
            height: h,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
        ) else {
            return image
        }
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
        let insets = computeStageThumbnailTrimInsets(width: w, height: h) { x, y in
            let idx = y * bytesPerRow + x * 4
            return (UInt32(rgba[idx]) << 16) | (UInt32(rgba[idx + 1]) << 8) | UInt32(rgba[idx + 2])
        }
        guard !insets.isEmpty else { return image }
        let cropRect = CGRect(
            x: insets.left,
            y: insets.top,
            width: w - insets.left - insets.right,
            height: h - insets.top - insets.bottom
        )
        guard let cropped = cg.cropping(to: cropRect) else { return image }
        return UIImage(cgImage: cropped, scale: image.scale, orientation: image.imageOrientation)
    }

    func thumbnailImage(windowId: String, base64: String?) -> UIImage? {
        guard !windowId.isEmpty, let base64, !base64.isEmpty else { return nil }
        let cacheKey = "\(windowId)#\(stageStableStringHash(base64))" as NSString
        if let cached = thumbnailCache.object(forKey: cacheKey) {
            return cached
        }
        guard let data = Data(base64Encoded: base64), let rawImage = UIImage(data: data) else {
            return nil
        }
        let image = Self.trimLegacyDropShadowFraming(from: rawImage)
        thumbnailCache.setObject(image, forKey: cacheKey)
        return image
    }
}
#endif
