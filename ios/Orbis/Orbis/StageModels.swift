import Foundation
import CoreGraphics
#if canImport(UIKit)
import UIKit
#endif

/// ADR-0139 capability token advertising lightweight, event-driven Orbis Stage Core support.
let hostDesktopStageFeature = "host.desktop.stage.v1"

/// Desktop OS notification capture & E2EE push capability token.
let hostDesktopNotificationsFeature = "host.desktop.notifications.v1"

func readyAdmitsDesktopStage(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(hostDesktopStageFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(hostDesktopStageFeature)
}

func readyAdmitsDesktopNotifications(_ ready: [String: Any]) -> Bool {
    let hostFeatures = ready["hostFeatures"] as? [String] ?? []
    let deviceFeatures = ready["deviceFeatures"] as? [String] ?? []
    return hostFeatures.contains(hostRemoteDesktopFeature) &&
        deviceFeatures.contains(hostRemoteDesktopFeature) &&
        hostFeatures.contains(hostDesktopNotificationsFeature) &&
        deviceFeatures.contains(hostDesktopNotificationsFeature)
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
    var privacyCoverActive: Bool? = nil
}

struct StageTextFocusState: Equatable, Sendable {
    let focused: Bool
    let caretNormRect: RemoteDesktopStageNormRect?
}

struct StageSwitchingTarget: Equatable, Sendable {
    let appId: String?
    let bundleId: String?
    let appName: String
    let windowId: String?
    let pid: Int?
    let iconPngBase64: String?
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

enum StageRadialFanAction: String, Equatable, Sendable, CaseIterable {
    case undo
    case copySync
    case paste
    case pasteFromPhone
    case rightClick
    case middleClick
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

func stageRadialInnerSectors(isLandscape: Bool) -> [StageRadialSectorSpec] {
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
    return [
        StageRadialSectorSpec(action: .undo, startDeg: 225, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
        StageRadialSectorSpec(action: .copySync, startDeg: 195, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
        StageRadialSectorSpec(action: .paste, startDeg: 165, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
        StageRadialSectorSpec(action: .rightClick, startDeg: 135, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
        StageRadialSectorSpec(action: .middleClick, startDeg: 105, sweepDeg: 30, innerRadiusPt: r0, outerRadiusPt: r1),
    ]
}

func stageRadialOuterPasteSector(isLandscape: Bool) -> StageRadialSectorSpec {
    let r0 = stageRadialOuterMinPt
    let r1 = stageRadialOuterMaxPt
    let start: CGFloat = isLandscape ? 145 : -125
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
    isLandscape: Bool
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
    let minX = min(viewportSize.width * 0.5, 192)
    let maxX = max(viewportSize.width * 0.5, viewportSize.width - 42)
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
    isLandscape: Bool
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
    let slotOffsetDeg: CGFloat = isLandscape
        ? normalizeStageSignedDeg(180 - rawDeg)
        : normalizeStageSignedDeg(rawDeg + 90)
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
    isLandscape: Bool
) -> StageRadialFanHit {
    let clampedCenter = clampStageRadialFanCenter(
        anchor: anchor,
        viewportSize: viewportSize,
        isLandscape: isLandscape
    )
    return resolveStageRadialFanHit(
        dxPt: fingerPoint.x - clampedCenter.x,
        dyPt: fingerPoint.y - clampedCenter.y,
        isLandscape: isLandscape
    )
}

// MARK: - Continuous 3-Detent Stage Launcher Kinematics & Cross-Stage Morphing

struct StageLauncherMorphProgress: Equatable, Sendable {
    let peekProgress: CGFloat
    let fullProgress: CGFloat
    let peekContentAlpha: CGFloat
    let fullContentAlpha: CGFloat
    let peekTranslateYFactor: CGFloat
    let fullTranslateYFactor: CGFloat
    let scrimAlpha: CGFloat

    var showQuickPeekLayer: Bool { peekContentAlpha > 0.004 }
    var showFullLayer: Bool { fullContentAlpha > 0.004 }
    var fullLayerInteractive: Bool { fullProgress >= 0.52 }
}

private func stageSmoothstep01(_ x: CGFloat) -> CGFloat {
    let t = min(1, max(0, x))
    return t * t * (3 - 2 * t)
}

/// C¹-continuous thumb-pull -> sheet-height curve (`closed` -> `quickPeek` -> `full`) with smooth
/// asymptotic rubber-band resistance above `fullPt` (zero slope kinks at detent thresholds).
func mapStageBottomBarPullToHeight(
    rawPullUpPt: CGFloat,
    peekPt: CGFloat,
    fullPt: CGFloat,
    peekPullPt: CGFloat,
    fullPullPt: CGFloat
) -> CGFloat {
    guard rawPullUpPt.isFinite, rawPullUpPt > 0 else { return 0 }
    let safePeek = max(180, peekPt)
    let safeFull = max(safePeek + 120, fullPt)
    let u1 = max(36, peekPullPt)
    let u2 = max(u1 + 72, fullPullPt)
    let span = max(1, safeFull - safePeek)
    let du = max(1, u2 - u1)
    let s1 = max(1, safePeek / u1)
    let s2 = max(0.4, span / du)
    let k1 = min(s1, min(s2, (2 * s1 + s2) / 3))
    let k2 = min(1.8 * s2, 0.65 * s2)

    if rawPullUpPt <= u1 {
        let t = min(1, max(0, rawPullUpPt / u1))
        let m0 = u1 * max(k1, 1.28 * s1)
        let m1 = u1 * k1
        let h10 = t * t * t - 2 * t * t + t
        let h01 = -2 * t * t * t + 3 * t * t
        let h11 = t * t * t - t * t
        return min(safePeek, max(0, h10 * m0 + h01 * safePeek + h11 * m1))
    } else if rawPullUpPt <= u2 {
        let t = min(1, max(0, (rawPullUpPt - u1) / du))
        let m0 = du * k1
        let m1 = du * k2
        let h10 = t * t * t - 2 * t * t + t
        let h01 = -2 * t * t * t + 3 * t * t
        let h11 = t * t * t - t * t
        let delta = h10 * m0 + h01 * span + h11 * m1
        return min(safeFull, max(safePeek, safePeek + delta))
    } else {
        let over = rawPullUpPt - u2
        let maxRubber = max(6, min(safeFull * 0.035, 36))
        let slope = max(0.25, k2)
        let stretch = maxRubber * (1 - 1 / (1 + (over * slope) / maxRubber))
        return safeFull + stretch
    }
}

/// Applies smooth asymptotic rubber-band resistance above `fullPt` when dragging an already-open sheet.
func clampStageOpenSheetHeight(
    unclampedHeightPt: CGFloat,
    fullPt: CGFloat
) -> CGFloat {
    guard unclampedHeightPt.isFinite, unclampedHeightPt > 0 else { return 0 }
    let safeFull = max(300, fullPt)
    if unclampedHeightPt <= safeFull { return unclampedHeightPt }
    let over = unclampedHeightPt - safeFull
    let maxRubber = max(6, min(safeFull * 0.035, 36))
    let stretch = maxRubber * (1 - 1 / (1 + (over * 0.45) / maxRubber))
    return safeFull + stretch
}

/// Computes continuous, zero-pop cross-stage morphing weights between `quickPeek` and `full`
/// directly from live sheet height `heightPt`.
func computeStageLauncherMorphProgress(
    heightPt: CGFloat,
    peekPt: CGFloat,
    fullPt: CGFloat
) -> StageLauncherMorphProgress {
    let safePeek = max(180, peekPt)
    let safeFull = max(safePeek + 120, fullPt)
    let h = heightPt.isFinite ? max(0, heightPt) : 0
    let peekProgress = min(1, max(0, h / safePeek))
    let span = max(1, safeFull - safePeek)
    let fullLinear = min(1, max(0, (h - safePeek) / span))
    let fullProgress = stageSmoothstep01(fullLinear)

    let peekFadeOut = stageSmoothstep01((fullLinear - 0.14) / 0.64)
    let peekAppear = stageSmoothstep01((peekProgress - 0.04) / 0.34)
    let peekContentAlpha = min(1, max(0, (1 - peekFadeOut) * peekAppear))
    let fullContentAlpha = min(1, max(0, stageSmoothstep01((fullLinear - 0.14) / 0.64)))

    let peekTranslateYFactor = -fullProgress
    let fullTranslateYFactor = 1 - fullProgress
    let scrimAlpha = min(0.42, max(0, 0.28 * peekProgress + 0.14 * fullProgress))

    return StageLauncherMorphProgress(
        peekProgress: peekProgress,
        fullProgress: fullProgress,
        peekContentAlpha: peekContentAlpha,
        fullContentAlpha: fullContentAlpha,
        peekTranslateYFactor: peekTranslateYFactor,
        fullTranslateYFactor: fullTranslateYFactor,
        scrimAlpha: scrimAlpha
    )
}

// MARK: - Decoded Icon & Thumbnail Cache (UIKit)

#if canImport(UIKit)
@MainActor
final class StageIconCache {
    static let shared = StageIconCache()

    private let appIconCache = NSCache<NSString, UIImage>()
    private let thumbnailCache = NSCache<NSString, UIImage>()
    private var appIconHashByKey: [String: UInt64] = [:]
    private var trackedAppIds: Set<String> = []

    private init() {
        appIconCache.countLimit = 256
        thumbnailCache.countLimit = 64
    }

    func ingest(apps: [StageLauncherApp], windows: [StageLauncherWindow]) {
        for app in apps {
            if let b64 = app.iconPngBase64, !b64.isEmpty {
                storeIcon(appId: app.appId, bundleId: app.bundleId, base64: b64)
            }
        }
        for win in windows {
            if let b64 = win.iconPngBase64, !b64.isEmpty {
                storeIcon(appId: win.bundleId ?? win.canonicalAppKey, bundleId: win.bundleId, base64: b64)
            }
            if let thumb = win.thumbnailJpegBase64, !thumb.isEmpty {
                _ = thumbnailImage(windowId: win.windowId, base64: thumb)
            }
        }
    }

    @discardableResult
    func storeIcon(appId: String, bundleId: String? = nil, base64: String) -> UIImage? {
        guard !appId.isEmpty, !base64.isEmpty else { return nil }
        let hash = stageStableStringHash(base64)
        let primaryKey = appId as NSString
        if appIconHashByKey[appId] == hash, let existing = appIconCache.object(forKey: primaryKey) {
            if let bundleId, !bundleId.isEmpty, bundleId != appId {
                appIconCache.setObject(existing, forKey: bundleId as NSString)
                appIconHashByKey[bundleId] = hash
            }
            trackedAppIds.insert(appId)
            return existing
        }
        guard let data = Data(base64Encoded: base64), let image = UIImage(data: data) else {
            return appIconCache.object(forKey: primaryKey)
        }
        appIconCache.setObject(image, forKey: primaryKey)
        appIconHashByKey[appId] = hash
        trackedAppIds.insert(appId)
        if let bundleId, !bundleId.isEmpty, bundleId != appId {
            appIconCache.setObject(image, forKey: bundleId as NSString)
            appIconHashByKey[bundleId] = hash
            trackedAppIds.insert(bundleId)
        }
        return image
    }

    func iconImage(appId: String?, bundleId: String? = nil, base64: String? = nil) -> UIImage? {
        let lookupKeys = [appId, bundleId].compactMap { key -> String? in
            guard let key, !key.isEmpty else { return nil }
            return key
        }
        if let base64, !base64.isEmpty {
            let primary = lookupKeys.first ?? "hash:\(stageStableStringHash(base64))"
            return storeIcon(appId: primary, bundleId: bundleId, base64: base64)
        }
        for key in lookupKeys {
            if let cached = appIconCache.object(forKey: key as NSString) {
                return cached
            }
        }
        return nil
    }

    func thumbnailImage(windowId: String, base64: String?) -> UIImage? {
        guard !windowId.isEmpty, let base64, !base64.isEmpty else { return nil }
        let cacheKey = "\(windowId)#\(stageStableStringHash(base64))" as NSString
        if let cached = thumbnailCache.object(forKey: cacheKey) {
            return cached
        }
        guard let data = Data(base64Encoded: base64), let image = UIImage(data: data) else {
            return nil
        }
        thumbnailCache.setObject(image, forKey: cacheKey)
        return image
    }

    func knownAppIds() -> [String] {
        var alive: [String] = []
        var evicted: [String] = []
        for id in trackedAppIds {
            if appIconCache.object(forKey: id as NSString) != nil {
                alive.append(id)
            } else {
                evicted.append(id)
            }
        }
        for id in evicted {
            trackedAppIds.remove(id)
            appIconHashByKey.removeValue(forKey: id)
        }
        return alive.sorted()
    }
}
#endif
