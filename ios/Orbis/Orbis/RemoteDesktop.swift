import Foundation
import Darwin
import Combine
import CryptoKit
import Network
import CoreGraphics
import CoreImage
import ImageIO
import UniformTypeIdentifiers
import CoreMedia
import CoreVideo
import VideoToolbox
import AVFoundation
import os
#if canImport(UIKit)
import UIKit
#endif

private let stageViewportLogger = Logger(subsystem: "com.orbising.orbis.ios", category: "StageViewport")

let hostRemoteDesktopFeature = "host.desktop.v1"
let remoteDesktopBinaryRuntimeId = "host:desktop"
let remoteDesktopTransferPrefix = "orbis-desktop:"
let remoteDesktopMediaHeaderBytes = 20
let remoteDesktopAudioHeaderBytes = 16
let remoteDesktopMaxFrameBytes = 960 * 1024
let remoteDesktopMaxAudioPacketBytes = 16 * 1024

private let remoteDesktopMediaMagic: [UInt8] = [0x4f, 0x52, 0x42, 0x44] // "ORBD"
private let remoteDesktopAudioMagic: [UInt8] = [0x4f, 0x52, 0x42, 0x41] // "ORBA"
let orbuProbeFlagNominate: UInt8 = 0x01
private let remoteDesktopUdpMagic: [UInt8] = [0x4f, 0x52, 0x42, 0x55]   // "ORBU"
private let kDarwinIpv6BoundIf: Int32 = 125

func readyAdmitsRemoteDesktop(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(hostRemoteDesktopFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(hostRemoteDesktopFeature)
}

func isRemoteDesktopTransferId(_ id: String) -> Bool {
    id.hasPrefix(remoteDesktopTransferPrefix)
}

func makeRemoteDesktopSessionId() -> String {
    remoteDesktopTransferPrefix + UUID().uuidString.lowercased()
}

// MARK: - Protocol Models

enum RemoteDesktopCodec: String, Equatable, CaseIterable, Sendable {
    case hevc
    case h264
    case jpeg

    var displayLabel: String {
        switch self {
        case .hevc: return "HEVC"
        case .h264: return "H.264"
        case .jpeg: return "JPEG"
        }
    }
}

enum RemoteDesktopQualityPreset: String, Equatable, CaseIterable, Sendable {
    case auto
    case sharp
    case fluency

    var localizedTitle: String {
        switch self {
        case .auto: return L10n.tr("自动")
        case .sharp: return L10n.tr("清晰")
        case .fluency: return L10n.tr("流畅")
        }
    }
}

enum RemoteDesktopTransportMode: String, Equatable, Sendable {
    case e2ee
    case udpP2P = "udp_p2p"
}

enum RemoteDesktopPointerMode: String, Equatable, CaseIterable, Sendable {
    case trackpad
    case direct

    var localizedTitle: String {
        switch self {
        case .trackpad: return L10n.tr("触控板")
        case .direct: return L10n.tr("直点")
        }
    }
}

enum RemoteDesktopModifier: String, Equatable, CaseIterable, Hashable, Sendable {
    case ctrl
    case alt
    case meta
    case shift

    static let canonicalWireOrder: [RemoteDesktopModifier] = [.shift, .ctrl, .alt, .meta]

    func keycapLabel(platform: String) -> String {
        switch self {
        case .ctrl: return "Ctrl"
        case .alt: return platform == "darwin" ? "Opt" : "Alt"
        case .meta: return platform == "darwin" ? "Cmd" : "Win"
        case .shift: return "Shift"
        }
    }
}

enum RemoteDesktopCursorShape: String, Equatable, Sendable {
    case arrow
    case ibeam
    case pointing
    case crosshair
    case resizeEW = "resize_ew"
    case resizeNS = "resize_ns"
    case busy
}

struct RemoteDesktopDisplay: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let width: Int
    let height: Int
    let physicalWidth: Int
    let physicalHeight: Int
    let scaleFactor: Double
    let originX: Int
    let originY: Int
    let isPrimary: Bool
    var refreshHz: Int? = nil
}

struct RemoteDesktopPermissions: Equatable, Sendable {
    let screenRecording: String
    let accessibility: String
}

struct RemoteDesktopPolicy: Equatable, Sendable {
    let enabled: Bool
    let allowInput: Bool
    let mcpMode: String?
    var forwardNotifications: Bool = true
}

struct HostDesktopNotificationEvent: Equatable, Sendable {
    let notificationId: String
    let appName: String?
    let bundleId: String?
    let appId: String?
    let title: String
    let subtitle: String?
    let body: String?
    let createdAt: Int64
}

struct RemoteDesktopUdpCandidate: Equatable, Sendable {
    let address: String
    let port: Int
    let family: String

    func toWireObject() -> [String: Any] {
        [
            "address": address,
            "port": port,
            "family": family,
        ]
    }
}

struct RemoteDesktopUdpOffer: Equatable, Sendable {
    let sessionKey: String
    let token: String
    let candidates: [RemoteDesktopUdpCandidate]
    let natKind: String?
    let portDelta: Int?
    let supportsDirectControl: Bool
    let candidateGeneration: Int?
    let supportsExplicitNomination: Bool

    init(
        sessionKey: String,
        token: String,
        candidates: [RemoteDesktopUdpCandidate],
        natKind: String? = nil,
        portDelta: Int? = nil,
        supportsDirectControl: Bool = false,
        candidateGeneration: Int? = nil,
        supportsExplicitNomination: Bool = false
    ) {
        self.sessionKey = sessionKey
        self.token = token
        self.candidates = candidates
        self.natKind = natKind
        self.portDelta = portDelta
        self.supportsDirectControl = supportsDirectControl
        self.candidateGeneration = candidateGeneration
        self.supportsExplicitNomination = supportsExplicitNomination
    }
}

func reconcileUdpOffer(_ current: RemoteDesktopUdpOffer?, _ incoming: RemoteDesktopUdpOffer) -> RemoteDesktopUdpOffer? {
    let previous = current?.sessionKey == incoming.sessionKey && current?.token == incoming.token ? current : nil
    let generation = incoming.candidateGeneration ?? 0
    guard generation >= (previous?.candidateGeneration ?? 0) else { return nil }
    let same = previous?.candidateGeneration == incoming.candidateGeneration ? previous : nil
    let kind = (incoming.natKind == "unknown" ? nil : incoming.natKind) ?? same?.natKind
    var retained = same?.candidates ?? []
    if generation == 0 && kind == "cone" {
        retained.removeAll { old in
            old.family == "ipv4" && classifyRemoteDesktopUdpIpv4(old.address) == 5 &&
                incoming.candidates.contains { $0.family == "ipv4" && $0.address == old.address }
        }
    }
    var seen = Set<String>()
    let merged = (retained + incoming.candidates).filter { seen.insert("\($0.family)|\($0.address)|\($0.port)").inserted }
    return RemoteDesktopUdpOffer(
        sessionKey: incoming.sessionKey, token: incoming.token, candidates: merged, natKind: kind,
        portDelta: incoming.portDelta ?? same?.portDelta, supportsDirectControl: incoming.supportsDirectControl,
        candidateGeneration: incoming.candidateGeneration,
        supportsExplicitNomination: incoming.supportsExplicitNomination || previous?.supportsExplicitNomination == true
    )
}

func birthdayOpenerSignature(_ ip: String, _ candidates: [RemoteDesktopUdpCandidate]) -> String {
    let ports = Set(candidates.filter { $0.family == "ipv4" && $0.address == ip }.map(\.port))
    return "opener|\(ip)|" + ports.sorted().map(String.init).joined(separator: ",")
}

enum PathEvent: String { case probe, check, nominate, stream }

func decidePathNomination(
    _ event: PathEvent, ageMs: UInt64?, remoteRank: Int, localRank: Int, currentRemoteRank: Int, currentLocalRank: Int,
    seq: UInt32 = 0, highest: UInt32 = 0, sameTuple: Bool = false
) -> (accept: Bool, highest: UInt32) {
    let fresh = (ageMs ?? .max) < 1_200
    switch event {
    case .check: return (false, highest)
    case .nominate:
        let distance = seq &- highest
        if seq != 0 && (highest == 0 || (distance > 0 && distance < 0x8000_0000)) { return (true, seq) }
        return (seq != 0 && seq == highest && sameTuple, highest)
    case .stream: return (sameTuple || (highest == 0 && ageMs == nil), highest)
    case .probe: return (!fresh || remoteRank < currentRemoteRank ||
        (remoteRank == currentRemoteRank && localRank < currentLocalRank), highest)
    }
}

struct RemoteDesktopCursorState: Equatable, Sendable {
    let displayId: String
    let normX: Double
    let normY: Double
    let visible: Bool
    let shape: RemoteDesktopCursorShape?
}

enum RemoteDesktopCameraFacing: String, Equatable, Sendable {
    case front
    case back
}

struct HostDesktopStateSnapshot: Equatable, Sendable {
    let requestId: String?
    let platform: String
    var policy: RemoteDesktopPolicy
    let permissions: RemoteDesktopPermissions
    let displays: [RemoteDesktopDisplay]
    let supportedCodecs: [RemoteDesktopCodec]
    let activeSessionId: String?
    let activeDisplayId: String?
    let activeCodec: RemoteDesktopCodec?
    let controlEnabled: Bool?
    let audioEnabled: Bool?
    let micSupported: Bool?
    let micDeviceName: String?
    let micEnabled: Bool?
    let cameraSupported: Bool?
    let cameraDeviceName: String?
    let cameraEnabled: Bool?
    let cameraFacing: RemoteDesktopCameraFacing?
    let clipboardSyncEnabled: Bool?
    let transportMode: RemoteDesktopTransportMode?
    let targetBitrateKbps: Int?
    let targetFps: Int?
    let udpOffer: RemoteDesktopUdpOffer?
    let uploadDirectory: String?
    let stage: RemoteDesktopStageState?
    let error: String?

    init(
        requestId: String? = nil,
        platform: String,
        policy: RemoteDesktopPolicy,
        permissions: RemoteDesktopPermissions,
        displays: [RemoteDesktopDisplay],
        supportedCodecs: [RemoteDesktopCodec],
        activeSessionId: String? = nil,
        activeDisplayId: String? = nil,
        activeCodec: RemoteDesktopCodec? = nil,
        controlEnabled: Bool? = nil,
        audioEnabled: Bool? = nil,
        micSupported: Bool? = nil,
        micDeviceName: String? = nil,
        micEnabled: Bool? = nil,
        cameraSupported: Bool? = nil,
        cameraDeviceName: String? = nil,
        cameraEnabled: Bool? = nil,
        cameraFacing: RemoteDesktopCameraFacing? = nil,
        clipboardSyncEnabled: Bool? = nil,
        transportMode: RemoteDesktopTransportMode? = nil,
        targetBitrateKbps: Int? = nil,
        targetFps: Int? = nil,
        udpOffer: RemoteDesktopUdpOffer? = nil,
        uploadDirectory: String? = nil,
        stage: RemoteDesktopStageState? = nil,
        error: String? = nil
    ) {
        self.requestId = requestId
        self.platform = platform
        self.policy = policy
        self.permissions = permissions
        self.displays = displays
        self.supportedCodecs = supportedCodecs
        self.activeSessionId = activeSessionId
        self.activeDisplayId = activeDisplayId
        self.activeCodec = activeCodec
        self.controlEnabled = controlEnabled
        self.audioEnabled = audioEnabled
        self.micSupported = micSupported
        self.micDeviceName = micDeviceName
        self.micEnabled = micEnabled
        self.cameraSupported = cameraSupported
        self.cameraDeviceName = cameraDeviceName
        self.cameraEnabled = cameraEnabled
        self.cameraFacing = cameraFacing
        self.clipboardSyncEnabled = clipboardSyncEnabled
        self.transportMode = transportMode
        self.targetBitrateKbps = targetBitrateKbps
        self.targetFps = targetFps
        self.udpOffer = udpOffer
        self.uploadDirectory = uploadDirectory
        self.stage = stage
        self.error = error
    }
}

struct RemoteDesktopStagedInputFile: Sendable {
    let fileURL: URL
    let displayName: String
    let mimeType: String?
    let cleanupURLs: [URL]

    init(fileURL: URL, displayName: String? = nil, mimeType: String? = nil, cleanupURLs: [URL] = []) {
        self.fileURL = fileURL
        let raw = (displayName?.isEmpty == false ? displayName! : fileURL.lastPathComponent)
        self.displayName = raw.isEmpty ? "orbis-input.dat" : raw
        self.mimeType = mimeType
        self.cleanupURLs = cleanupURLs
    }
}

struct HostDesktopEndedEvent: Equatable, Sendable {
    let sessionId: String
    let reason: String
    let error: String?
}

struct HostDesktopClipboardResult: Equatable, Sendable {
    let requestId: String
    let sessionId: String
    let ok: Bool
    let text: String?
    let paths: [String]
    let pasted: Bool?
    let autoSync: Bool
    let error: String?

    init(
        requestId: String,
        sessionId: String,
        ok: Bool,
        text: String? = nil,
        paths: [String] = [],
        pasted: Bool? = nil,
        autoSync: Bool = false,
        error: String? = nil
    ) {
        self.requestId = requestId
        self.sessionId = sessionId
        self.ok = ok
        self.text = text
        self.paths = paths
        self.pasted = pasted
        self.autoSync = autoSync
        self.error = error
    }
}

enum RemoteDesktopInputEvent: Equatable, Sendable {
    case mouse(
        action: String,
        button: String? = nil,
        displayId: String? = nil,
        normX: Double? = nil,
        normY: Double? = nil,
        deltaX: Double? = nil,
        deltaY: Double? = nil,
        scrollX: Double? = nil,
        scrollY: Double? = nil,
        scrollPhase: StageScrollPhase? = nil,
        modifiers: [RemoteDesktopModifier] = [],
        includeEmptyModifiers: Bool = false,
        velocityX: Double? = nil,
        velocityY: Double? = nil
    )
    case key(
        action: String,
        key: String,
        modifiers: [RemoteDesktopModifier] = []
    )
    case text(String)
    case touch(
        action: String,
        displayId: String? = nil,
        touches: [RemoteDesktopTouchPoint]
    )

    private static func orderedModifiers(_ list: [RemoteDesktopModifier]) -> [String] {
        guard !list.isEmpty else { return [] }
        let set = Set(list)
        return RemoteDesktopModifier.canonicalWireOrder.filter { set.contains($0) }.map(\.rawValue)
    }

    func toWireObject() -> [String: Any] {
        switch self {
        case let .mouse(
            action,
            button,
            displayId,
            normX,
            normY,
            deltaX,
            deltaY,
            scrollX,
            scrollY,
            scrollPhase,
            modifiers,
            includeEmptyModifiers,
            velocityX,
            velocityY
        ):
            var out: [String: Any] = [
                "kind": "mouse",
                "action": action,
            ]
            if let button, !button.isEmpty { out["button"] = button }
            if let displayId, !displayId.isEmpty { out["displayId"] = String(displayId.prefix(128)) }
            if let normX { out["normX"] = RemoteDesktopInputGeometry.clampNorm(normX) }
            if let normY { out["normY"] = RemoteDesktopInputGeometry.clampNorm(normY) }
            if let deltaX { out["deltaX"] = RemoteDesktopInputGeometry.clampDelta(deltaX) }
            if let deltaY { out["deltaY"] = RemoteDesktopInputGeometry.clampDelta(deltaY) }
            if let scrollX { out["scrollX"] = RemoteDesktopInputGeometry.clampDelta(scrollX) }
            if let scrollY { out["scrollY"] = RemoteDesktopInputGeometry.clampDelta(scrollY) }
            if let scrollPhase { out["scrollPhase"] = scrollPhase.rawValue }
            if let velocityX, velocityX.isFinite {
                out["velocityX"] = RemoteDesktopInputGeometry.clampVelocity(velocityX)
            }
            if let velocityY, velocityY.isFinite {
                out["velocityY"] = RemoteDesktopInputGeometry.clampVelocity(velocityY)
            }
            let mods = Self.orderedModifiers(modifiers)
            if !mods.isEmpty || includeEmptyModifiers { out["modifiers"] = mods }
            return out

        case let .key(action, key, modifiers):
            var out: [String: Any] = [
                "kind": "key",
                "action": action,
                "key": String(key.prefix(64)),
            ]
            let mods = Self.orderedModifiers(modifiers)
            if !mods.isEmpty { out["modifiers"] = mods }
            return out

        case let .text(value):
            return [
                "kind": "text",
                "text": value,
            ]

        case let .touch(action, displayId, touches):
            let capped = Array(touches.prefix(10))
            var out: [String: Any] = [
                "kind": "touch",
                "action": action,
                "points": capped.map { $0.toWireObject(includePointerType: false) },
            ]
            if let resolvedType = capped.first(where: { $0.pointerType == "pen" })?.pointerType
                ?? capped.first(where: { $0.pointerType == "touch" })?.pointerType {
                out["pointerType"] = resolvedType
            }
            if let displayId, !displayId.isEmpty {
                out["displayId"] = String(displayId.prefix(128))
            }
            return out
        }
    }
}

// MARK: - Sticky Modifiers, Input Geometry & Formatting

struct RemoteDesktopStickyModifiers: Equatable, Sendable {
    private(set) var armed: Set<RemoteDesktopModifier> = []
    private(set) var locked: Set<RemoteDesktopModifier> = []

    var isEmpty: Bool { armed.isEmpty }

    var hasNonShiftArmed: Bool {
        armed.contains(.ctrl) || armed.contains(.alt) || armed.contains(.meta)
    }

    var orderedList: [RemoteDesktopModifier] {
        RemoteDesktopModifier.canonicalWireOrder.filter { armed.contains($0) }
    }

    func isArmed(_ modifier: RemoteDesktopModifier) -> Bool {
        armed.contains(modifier)
    }

    func isLocked(_ modifier: RemoteDesktopModifier) -> Bool {
        locked.contains(modifier)
    }

    mutating func toggle(_ modifier: RemoteDesktopModifier) {
        if armed.contains(modifier) {
            armed.remove(modifier)
            locked.remove(modifier)
        } else {
            armed.insert(modifier)
        }
    }

    mutating func toggleLock(_ modifier: RemoteDesktopModifier) {
        if locked.contains(modifier) {
            locked.remove(modifier)
            armed.remove(modifier)
        } else {
            armed.insert(modifier)
            locked.insert(modifier)
        }
    }

    mutating func consume() -> [RemoteDesktopModifier] {
        let current = orderedList
        armed = armed.intersection(locked)
        return current
    }

    mutating func clear() {
        armed.removeAll()
        locked.removeAll()
    }

    func badgeText(platform: String) -> String {
        guard !armed.isEmpty else { return "" }
        let displayOrder: [RemoteDesktopModifier] = [.ctrl, .alt, .meta, .shift]
        return displayOrder.filter { armed.contains($0) }.map { mod in
            let name = mod.keycapLabel(platform: platform)
            return locked.contains(mod) ? "\(name)•" : name
        }.joined(separator: " + ")
    }
}

enum RemoteDesktopShortcutCategory: String, CaseIterable, Equatable, Sendable {
    case edit
    case system
    case devWeb

    var titleZh: String {
        switch self {
        case .edit: return "常用编辑"
        case .system: return "窗口与系统"
        case .devWeb: return "网页与开发"
        }
    }
}

struct RemoteDesktopShortcutItem: Identifiable, Equatable, Sendable {
    let id: String
    let category: RemoteDesktopShortcutCategory
    let titleZh: String
    let chordLabel: String
    let key: String
    let modifiers: [RemoteDesktopModifier]
}

func remoteDesktopShortcuts(isMacHost: Bool) -> [RemoteDesktopShortcutItem] {
    let primary: RemoteDesktopModifier = isMacHost ? .meta : .ctrl
    let pLabel = isMacHost ? "⌘" : "Ctrl+"
    var items: [RemoteDesktopShortcutItem] = [
        RemoteDesktopShortcutItem(id: "copy", category: .edit, titleZh: "复制", chordLabel: "\(pLabel)C", key: "c", modifiers: [primary]),
        RemoteDesktopShortcutItem(id: "paste", category: .edit, titleZh: "粘贴", chordLabel: "\(pLabel)V", key: "v", modifiers: [primary]),
        RemoteDesktopShortcutItem(id: "undo", category: .edit, titleZh: "撤销", chordLabel: "\(pLabel)Z", key: "z", modifiers: [primary]),
        RemoteDesktopShortcutItem(id: "save", category: .edit, titleZh: "保存", chordLabel: "\(pLabel)S", key: "s", modifiers: [primary]),
    ]

    if isMacHost {
        items.append(contentsOf: [
            RemoteDesktopShortcutItem(id: "switch_window", category: .system, titleZh: "切窗口", chordLabel: "⌘Tab", key: "Tab", modifiers: [.meta]),
            RemoteDesktopShortcutItem(id: "terminal_sigint", category: .devWeb, titleZh: "终端中断", chordLabel: "⌃C", key: "c", modifiers: [.ctrl]),
            RemoteDesktopShortcutItem(id: "force_quit", category: .system, titleZh: "强制退出", chordLabel: "⌥⌘Esc", key: "Escape", modifiers: [.meta, .alt]),
            RemoteDesktopShortcutItem(id: "close_window", category: .system, titleZh: "退出应用", chordLabel: "⌘Q", key: "q", modifiers: [.meta]),
        ])
    } else {
        items.append(contentsOf: [
            RemoteDesktopShortcutItem(id: "switch_window", category: .system, titleZh: "切窗口", chordLabel: "Alt+Tab", key: "Tab", modifiers: [.alt]),
            RemoteDesktopShortcutItem(id: "terminal_sigint", category: .devWeb, titleZh: "终端中断", chordLabel: "Ctrl+C", key: "c", modifiers: [.ctrl]),
            RemoteDesktopShortcutItem(id: "task_manager", category: .system, titleZh: "任务管理", chordLabel: "Ctrl+Shift+Esc", key: "Escape", modifiers: [.ctrl, .shift]),
            RemoteDesktopShortcutItem(id: "close_window", category: .system, titleZh: "关闭窗口", chordLabel: "Alt+F4", key: "F4", modifiers: [.alt]),
        ])
    }
    return items
}

enum RemoteDesktopPcKeyRole: Equatable, Sendable {
    case character
    case peripheral
    case spacer
}

enum RemoteDesktopPcKeyIcon: String, Equatable, Sendable {
    case shift
    case backspace
    case enter
    case arrowLeft
    case arrowDown
    case arrowUp
    case arrowRight
}

enum RemoteDesktopPcKeyAction: Equatable, Sendable {
    case sendKey(String)
    case modifier(RemoteDesktopModifier)
    case toggleSymbols
    case spacer
}

struct RemoteDesktopPcKeySpec: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    var shiftLabel: String? = nil
    var weight: CGFloat = 1.0
    var repeatable: Bool = false
    var role: RemoteDesktopPcKeyRole = .character
    var icon: RemoteDesktopPcKeyIcon? = nil
    let action: RemoteDesktopPcKeyAction
    var spokenZh: String? = nil
}

func remoteDesktopPcFunctionStripKeys(isMacHost: Bool) -> [RemoteDesktopPcKeySpec] {
    var out: [RemoteDesktopPcKeySpec] = [
        RemoteDesktopPcKeySpec(id: "esc", label: "Esc", role: .peripheral, action: .sendKey("Escape")),
        RemoteDesktopPcKeySpec(id: "tab", label: "Tab", role: .peripheral, action: .sendKey("Tab")),
        RemoteDesktopPcKeySpec(id: "del", label: "Del", repeatable: true, role: .peripheral, action: .sendKey("Delete"), spokenZh: "向前删除"),
        RemoteDesktopPcKeySpec(id: "arr_left", label: "←", repeatable: true, role: .peripheral, icon: .arrowLeft, action: .sendKey("ArrowLeft"), spokenZh: "左方向键"),
        RemoteDesktopPcKeySpec(id: "arr_down", label: "↓", repeatable: true, role: .peripheral, icon: .arrowDown, action: .sendKey("ArrowDown"), spokenZh: "下方向键"),
        RemoteDesktopPcKeySpec(id: "arr_up", label: "↑", repeatable: true, role: .peripheral, icon: .arrowUp, action: .sendKey("ArrowUp"), spokenZh: "上方向键"),
        RemoteDesktopPcKeySpec(id: "arr_right", label: "→", repeatable: true, role: .peripheral, icon: .arrowRight, action: .sendKey("ArrowRight"), spokenZh: "右方向键"),
        RemoteDesktopPcKeySpec(id: "home", label: "Home", role: .peripheral, action: .sendKey("Home")),
        RemoteDesktopPcKeySpec(id: "end", label: "End", role: .peripheral, action: .sendKey("End")),
        RemoteDesktopPcKeySpec(id: "pgup", label: "PgUp", repeatable: true, role: .peripheral, action: .sendKey("PageUp")),
        RemoteDesktopPcKeySpec(id: "pgdn", label: "PgDn", repeatable: true, role: .peripheral, action: .sendKey("PageDown")),
    ]
    if !isMacHost {
        out.append(RemoteDesktopPcKeySpec(id: "ins", label: "Ins", role: .peripheral, action: .sendKey("Insert")))
        out.append(RemoteDesktopPcKeySpec(id: "prtsc", label: "PrtSc", role: .peripheral, action: .sendKey("PrintScreen")))
    }
    for f in 1...12 {
        out.append(RemoteDesktopPcKeySpec(id: "f\(f)", label: "F\(f)", role: .peripheral, action: .sendKey("F\(f)")))
    }
    return out
}

func remoteDesktopPcSymbolShiftLabel(_ sym: String) -> String? {
    switch sym {
    case "`": return "~"
    case "-": return "_"
    case "=": return "+"
    case "[": return "{"
    case "]": return "}"
    case "\\": return "|"
    case ";": return ":"
    case "'": return "\""
    case ",": return "<"
    case ".": return ">"
    case "/": return "?"
    default: return nil
    }
}

func remoteDesktopShouldInterceptImeScalar(
    _ scalar: UnicodeScalar,
    stickyModifiers: RemoteDesktopStickyModifiers
) -> Bool {
    guard !stickyModifiers.isEmpty else { return false }
    if scalar.value == 0x20 {
        return stickyModifiers.hasNonShiftArmed
    }
    guard scalar.value >= 0x21, scalar.value <= 0x7e else { return false }
    if stickyModifiers.hasNonShiftArmed {
        return true
    }
    return (scalar.value >= 0x30 && scalar.value <= 0x39)
        || (scalar.value >= 0x41 && scalar.value <= 0x5a)
        || (scalar.value >= 0x61 && scalar.value <= 0x7a)
}

func remoteDesktopPcMainRows(isMacHost: Bool, symbolLayer: Bool) -> [[RemoteDesktopPcKeySpec]] {
    let digits = Array("1234567890")
    let digitShift = Array("!@#$%^&*()")
    var row1: [RemoteDesktopPcKeySpec] = []
    for i in 0..<digits.count {
        let d = String(digits[i])
        let s = String(digitShift[i])
        row1.append(RemoteDesktopPcKeySpec(id: "d_\(d)", label: d, shiftLabel: s, role: .character, action: .sendKey(d)))
    }

    let row2: [RemoteDesktopPcKeySpec]
    if !symbolLayer {
        row2 = Array("qwertyuiop").map { ch in
            let s = String(ch)
            return RemoteDesktopPcKeySpec(id: "k_\(s)", label: s, shiftLabel: s.uppercased(), role: .character, action: .sendKey(s))
        }
    } else {
        row2 = ["`", "~", "-", "_", "=", "+", "[", "]", "{", "}"].enumerated().map { idx, sym in
            RemoteDesktopPcKeySpec(
                id: "sym2_\(idx)",
                label: sym,
                shiftLabel: remoteDesktopPcSymbolShiftLabel(sym),
                role: .character,
                action: .sendKey(sym)
            )
        }
    }

    var row3: [RemoteDesktopPcKeySpec] = [
        RemoteDesktopPcKeySpec(id: "pad3_l", label: "", weight: 0.5, role: .spacer, action: .spacer),
    ]
    if !symbolLayer {
        for ch in "asdfghjkl" {
            let s = String(ch)
            row3.append(RemoteDesktopPcKeySpec(id: "k_\(s)", label: s, shiftLabel: s.uppercased(), role: .character, action: .sendKey(s)))
        }
    } else {
        for (idx, sym) in ["\\", "|", ";", ":", "'", "\"", "<", ">", "/"].enumerated() {
            row3.append(
                RemoteDesktopPcKeySpec(
                    id: "sym3_\(idx)",
                    label: sym,
                    shiftLabel: remoteDesktopPcSymbolShiftLabel(sym),
                    role: .character,
                    action: .sendKey(sym)
                )
            )
        }
    }
    row3.append(RemoteDesktopPcKeySpec(id: "pad3_r", label: "", weight: 0.5, role: .spacer, action: .spacer))

    var row4: [RemoteDesktopPcKeySpec] = [
        RemoteDesktopPcKeySpec(id: "mod_shift", label: "Shift", weight: 1.5, role: .peripheral, icon: .shift, action: .modifier(.shift), spokenZh: "Shift"),
    ]
    if !symbolLayer {
        for ch in "zxcvbnm" {
            let s = String(ch)
            row4.append(RemoteDesktopPcKeySpec(id: "k_\(s)", label: s, shiftLabel: s.uppercased(), role: .character, action: .sendKey(s)))
        }
    } else {
        for (idx, sym) in [",", ".", "?", "!", "@", "#", "$"].enumerated() {
            row4.append(
                RemoteDesktopPcKeySpec(
                    id: "sym4_\(idx)",
                    label: sym,
                    shiftLabel: remoteDesktopPcSymbolShiftLabel(sym),
                    role: .character,
                    action: .sendKey(sym)
                )
            )
        }
    }
    row4.append(
        RemoteDesktopPcKeySpec(id: "bksp", label: "Backspace", weight: 1.5, repeatable: true, role: .peripheral, icon: .backspace, action: .sendKey("Backspace"), spokenZh: "退格")
    )

    var row5: [RemoteDesktopPcKeySpec] = [
        RemoteDesktopPcKeySpec(id: "toggle_sym", label: symbolLayer ? "ABC" : "#+=", weight: 1.15, role: .peripheral, action: .toggleSymbols, spokenZh: "符号"),
    ]
    if isMacHost {
        row5.append(RemoteDesktopPcKeySpec(id: "mod_ctrl", label: "Ctrl", weight: 1.15, role: .peripheral, action: .modifier(.ctrl)))
        row5.append(RemoteDesktopPcKeySpec(id: "mod_alt", label: "Opt", weight: 1.10, role: .peripheral, action: .modifier(.alt)))
        row5.append(RemoteDesktopPcKeySpec(id: "mod_meta", label: "Cmd", weight: 1.15, role: .peripheral, action: .modifier(.meta)))
    } else {
        row5.append(RemoteDesktopPcKeySpec(id: "mod_ctrl", label: "Ctrl", weight: 1.15, role: .peripheral, action: .modifier(.ctrl)))
        row5.append(RemoteDesktopPcKeySpec(id: "mod_meta", label: "Win", weight: 1.10, role: .peripheral, action: .modifier(.meta)))
        row5.append(RemoteDesktopPcKeySpec(id: "mod_alt", label: "Alt", weight: 1.15, role: .peripheral, action: .modifier(.alt)))
    }
    row5.append(RemoteDesktopPcKeySpec(id: "space", label: "", weight: 3.95, role: .character, action: .sendKey("Space"), spokenZh: "空格"))
    row5.append(RemoteDesktopPcKeySpec(id: "enter", label: "Enter", weight: 1.50, role: .peripheral, icon: .enter, action: .sendKey("Enter"), spokenZh: "Enter"))

    return [row1, row2, row3, row4, row5]
}

enum RemoteDesktopInputGeometry {
    static func clampNorm(_ value: Double) -> Double {
        guard value.isFinite else { return 0 }
        return min(1000, max(0, value))
    }

    static func clampDelta(_ value: Double) -> Double {
        guard value.isFinite else { return 0 }
        return min(16_384, max(-16_384, value))
    }

    static func clampVelocity(_ value: Double) -> Double {
        guard value.isFinite else { return 0 }
        return min(131_072, max(-131_072, value))
    }

    enum StageSingleFingerAxis: Equatable, Sendable {
        case undecided
        case horizontal
        case vertical
    }

    static func resolveStageSingleFingerAxis(
        current: StageSingleFingerAxis,
        totalDx: CGFloat,
        totalDy: CGFloat,
        lockSlop: CGFloat = 6.0
    ) -> StageSingleFingerAxis {
        guard current == .undecided else { return current }
        let dx = totalDx.isFinite ? totalDx : 0
        let dy = totalDy.isFinite ? totalDy : 0
        guard hypot(dx, dy) >= max(0.5, lockSlop) else { return .undecided }
        return abs(dx) >= abs(dy) * 1.12 ? .horizontal : .vertical
    }

    static func stageLogicalSize(from stage: RemoteDesktopStageState?) -> CGSize? {
        guard let stage,
              stage.mode == .stage,
              stage.backend != .desktop,
              let area = stage.shownArea,
              area.width.isFinite, area.height.isFinite,
              area.width > 0, area.height > 0 else {
            return nil
        }
        if stage.backend == .winIddVirtualDisplay {
            let dpiScale = max(1.0, Double(stage.dpiScalePercent ?? 200) / 100.0)
            return CGSize(width: area.width / dpiScale, height: area.height / dpiScale)
        }
        return CGSize(width: area.width, height: area.height)
    }

    static func fittedVideoRect(
        containerSize: CGSize,
        videoSize: CGSize,
        isStageMode: Bool = false,
        stageState: RemoteDesktopStageState? = nil
    ) -> CGRect {
        guard containerSize.width > 0, containerSize.height > 0 else { return .zero }
        guard videoSize.width > 0, videoSize.height > 0 else {
            return CGRect(origin: .zero, size: containerSize)
        }
        let fitBothScale = min(containerSize.width / videoSize.width, containerSize.height / videoSize.height)
        let fitBothW = videoSize.width * fitBothScale
        let fitBothH = videoSize.height * fitBothScale
        let fitBothRect = CGRect(
            x: (containerSize.width - fitBothW) * 0.5,
            y: (containerSize.height - fitBothH) * 0.5,
            width: fitBothW,
            height: fitBothH
        )

        _ = isStageMode
        _ = stageState
        return fitBothRect
    }

    static func stepStageHorizontalPanAndScroll(
        deltaX: CGFloat,
        translation: CGPoint,
        containerSize: CGSize,
        videoRect: CGRect,
        scale: CGFloat
    ) -> (nextTranslation: CGPoint, cameraConsumedDx: CGFloat, innerScrollDx: CGFloat) {
        let dx = deltaX.isFinite ? deltaX : 0
        let baseX = translation.x.isFinite ? translation.x : 0
        let baseY = translation.y.isFinite ? translation.y : 0
        let clamped = clampViewportTranslation(
            CGPoint(x: baseX + dx, y: baseY),
            containerSize: containerSize,
            videoRect: videoRect,
            scale: scale
        )
        let consumed = clamped.x - baseX
        let remainder = dx - consumed
        return (clamped, consumed, abs(remainder) > 0.01 ? remainder : 0)
    }

    static func normalizePoint(_ point: CGPoint, in videoRect: CGRect) -> (normX: Double, normY: Double)? {
        guard videoRect.width > 0, videoRect.height > 0 else { return nil }
        let rawX = Double((point.x - videoRect.minX) / videoRect.width) * 1000.0
        let rawY = Double((point.y - videoRect.minY) / videoRect.height) * 1000.0
        return (clampNorm(rawX), clampNorm(rawY))
    }

    struct StageWideViewportIndicator: Equatable {
        let minZoom: CGFloat
        let startFraction: CGFloat
        let endFraction: CGFloat
        let isOverview: Bool
    }

    static func minViewportScale(containerSize: CGSize, videoRect: CGRect) -> CGFloat {
        let vw = containerSize.width.isFinite ? max(1.0, containerSize.width) : 1.0
        let vh = containerSize.height.isFinite ? max(1.0, containerSize.height) : 1.0
        let fw = videoRect.width.isFinite ? max(1.0, videoRect.width) : vw
        let fh = videoRect.height.isFinite ? max(1.0, videoRect.height) : vh
        if fw <= vw + 1.0 && fh <= vh + 1.0 {
            return 1.0
        }
        return min(1.0, max(0.25, min(vw / fw, vh / fh)))
    }

    static func clampViewportScale(_ scale: CGFloat, minScale: CGFloat = 1.0) -> CGFloat {
        let floor = minScale.isFinite ? min(1.0, max(0.25, minScale)) : 1.0
        guard scale.isFinite else { return 1.0 }
        return min(5.0, max(floor, scale))
    }

    static func snapViewportScaleAfterPinch(_ scale: CGFloat, minScale: CGFloat) -> CGFloat {
        let floor = minScale.isFinite ? min(1.0, max(0.25, minScale)) : 1.0
        let clamped = clampViewportScale(scale, minScale: floor)
        if floor < 0.96 && clamped <= floor + 0.03 {
            return floor
        }
        if clamped >= 0.94 && clamped <= 1.05 {
            return 1.0
        }
        return clamped
    }

    static func computeStageWideViewportIndicator(
        isStageMode: Bool,
        containerSize: CGSize,
        videoRect: CGRect,
        scale: CGFloat,
        translationX: CGFloat
    ) -> StageWideViewportIndicator? {
        let vw = containerSize.width.isFinite ? max(1.0, containerSize.width) : 1.0
        let vh = containerSize.height.isFinite ? max(1.0, containerSize.height) : 1.0
        guard isStageMode, videoRect.width.isFinite, videoRect.width > vw + 12.0 else {
            return nil
        }
        let minZoom = minViewportScale(containerSize: CGSize(width: vw, height: vh), videoRect: videoRect)
        guard minZoom < 0.975 else { return nil }
        let s = clampViewportScale(scale, minScale: minZoom)
        let scaledWidth = max(1.0, videoRect.width * s)
        let isOverview = s <= minZoom + 0.035 || scaledWidth <= vw + 1.5
        if isOverview {
            return StageWideViewportIndicator(
                minZoom: minZoom,
                startFraction: 0.0,
                endFraction: 1.0,
                isOverview: true
            )
        }
        let clampedPan = clampViewportTranslation(
            CGPoint(x: translationX, y: 0),
            containerSize: CGSize(width: vw, height: vh),
            videoRect: videoRect,
            scale: s
        )
        let visibleFrac = min(1.0, max(0.08, vw / scaledWidth))
        let rawStart = (((scaledWidth - vw) * 0.5) - clampedPan.x) / scaledWidth
        let startFrac = min(max(0.0, 1.0 - visibleFrac), max(0.0, rawStart))
        let endFrac = min(1.0, max(startFrac, startFrac + visibleFrac))
        return StageWideViewportIndicator(
            minZoom: minZoom,
            startFraction: startFrac,
            endFraction: endFrac,
            isOverview: false
        )
    }

    static func clampViewportTranslation(
        _ translation: CGPoint,
        containerSize: CGSize,
        videoRect: CGRect,
        scale: CGFloat
    ) -> CGPoint {
        guard containerSize.width.isFinite, containerSize.height.isFinite,
              containerSize.width > 0, containerSize.height > 0 else {
            return .zero
        }
        let minZoom = minViewportScale(containerSize: containerSize, videoRect: videoRect)
        let s = clampViewportScale(scale, minScale: minZoom)
        let maxOffsetX = max(0, max((videoRect.width * s - containerSize.width) * 0.5, videoRect.width * (s - 1.0) * 0.5))
        let maxOffsetY = max(0, max((videoRect.height * s - containerSize.height) * 0.5, videoRect.height * (s - 1.0) * 0.5))
        guard s > 1.001 || maxOffsetX > 0.5 || maxOffsetY > 0.5 else {
            return .zero
        }
        let tx = translation.x.isFinite ? translation.x : 0
        let ty = translation.y.isFinite ? translation.y : 0
        return CGPoint(
            x: min(maxOffsetX, max(-maxOffsetX, tx)),
            y: min(maxOffsetY, max(-maxOffsetY, ty))
        )
    }

    static func mapNormalizedToViewPoint(
        normX: Double,
        normY: Double,
        containerSize: CGSize,
        videoRect: CGRect,
        scale: CGFloat,
        translation: CGPoint
    ) -> CGPoint {
        let minZoom = minViewportScale(containerSize: containerSize, videoRect: videoRect)
        let s = clampViewportScale(scale, minScale: minZoom)
        let cx = containerSize.width * 0.5
        let cy = containerSize.height * 0.5
        let u = CGFloat(clampNorm(normX) / 1000.0)
        let v = CGFloat(clampNorm(normY) / 1000.0)
        let bx = videoRect.minX + u * videoRect.width
        let by = videoRect.minY + v * videoRect.height
        return CGPoint(
            x: cx + (bx - cx) * s + translation.x,
            y: cy + (by - cy) * s + translation.y
        )
    }

    static func mapViewPointToNormalized(
        _ viewPoint: CGPoint,
        containerSize: CGSize,
        videoRect: CGRect,
        scale: CGFloat,
        translation: CGPoint
    ) -> (normX: Double, normY: Double)? {
        let minZoom = minViewportScale(containerSize: containerSize, videoRect: videoRect)
        let s = clampViewportScale(scale, minScale: minZoom)
        let cx = containerSize.width * 0.5
        let cy = containerSize.height * 0.5
        let contentPoint = CGPoint(
            x: cx + (viewPoint.x - cx - translation.x) / s,
            y: cy + (viewPoint.y - cy - translation.y) / s
        )
        return normalizePoint(contentPoint, in: videoRect)
    }

    static func followViewportTranslationToCursor(
        normX: Double,
        normY: Double,
        translation: CGPoint,
        containerSize: CGSize,
        videoRect: CGRect,
        scale: CGFloat,
        edgeMargin: CGFloat
    ) -> CGPoint {
        let minZoom = minViewportScale(containerSize: containerSize, videoRect: videoRect)
        let s = clampViewportScale(scale, minScale: minZoom)
        guard containerSize.width > 0, containerSize.height > 0, videoRect.width > 0, videoRect.height > 0,
              (s > 1.001 || videoRect.width * s > containerSize.width + 1.0 || videoRect.height * s > containerSize.height + 1.0) else {
            return .zero
        }
        let vw = containerSize.width
        let vh = containerSize.height
        let screenPt = mapNormalizedToViewPoint(
            normX: normX,
            normY: normY,
            containerSize: containerSize,
            videoRect: videoRect,
            scale: s,
            translation: translation
        )
        let mx = min(max(0, edgeMargin), vw * 0.22)
        let my = min(max(0, edgeMargin), vh * 0.22)
        let minVisX = mx
        let maxVisX = max(minVisX, vw - mx)
        let minVisY = my
        let maxVisY = max(minVisY, vh - my)

        let maxFollowX: CGFloat = videoRect.width * s >= vw
            ? (videoRect.width * s - vw) * 0.5
            : max(0, min(videoRect.width * (s - 1.0) * 0.5, (vw - videoRect.width * s) * 0.5))
        let maxFollowY: CGFloat = videoRect.height * s >= vh
            ? (videoRect.height * s - vh) * 0.5
            : max(0, min(videoRect.height * (s - 1.0) * 0.5, (vh - videoRect.height * s) * 0.5))

        var nextX = translation.x
        if screenPt.x < minVisX {
            nextX = min(translation.x + (minVisX - screenPt.x), max(translation.x, maxFollowX))
        } else if screenPt.x > maxVisX {
            nextX = max(translation.x - (screenPt.x - maxVisX), min(translation.x, -maxFollowX))
        }

        var nextY = translation.y
        if screenPt.y < minVisY {
            nextY = min(translation.y + (minVisY - screenPt.y), max(translation.y, maxFollowY))
        } else if screenPt.y > maxVisY {
            nextY = max(translation.y - (screenPt.y - maxVisY), min(translation.y, -maxFollowY))
        }

        return clampViewportTranslation(
            CGPoint(x: nextX, y: nextY),
            containerSize: containerSize,
            videoRect: videoRect,
            scale: s
        )
    }

    static func stepDirectTouchEdgeAutoPan(
        touchPoint: CGPoint,
        translation: CGPoint,
        containerSize: CGSize,
        videoRect: CGRect,
        scale: CGFloat,
        edgeZone: CGFloat,
        maxStep: CGFloat
    ) -> (translation: CGPoint, normX: Double, normY: Double, moved: Bool) {
        let minZoom = minViewportScale(containerSize: containerSize, videoRect: videoRect)
        let s = clampViewportScale(scale, minScale: minZoom)
        let vw = max(1, containerSize.width)
        let vh = max(1, containerSize.height)
        let canAutoPan = s > 1.02 || videoRect.width * s > vw + 2.0 || videoRect.height * s > vh + 2.0
        guard canAutoPan, videoRect.width > 0, videoRect.height > 0 else {
            let norm = mapViewPointToNormalized(touchPoint, containerSize: containerSize, videoRect: videoRect, scale: s, translation: translation) ?? (500, 500)
            return (translation, norm.normX, norm.normY, false)
        }
        let zx = min(max(1, edgeZone), vw * 0.22)
        let zy = min(max(1, edgeZone), vh * 0.22)
        let maxFollowX = videoRect.width * s >= vw ? (videoRect.width * s - vw) * 0.5 : 0
        let maxFollowY = videoRect.height * s >= vh ? (videoRect.height * s - vh) * 0.5 : 0

        var nextX = translation.x
        if maxFollowX > 0 {
            if touchPoint.x < zx {
                let ratio = min(1.0, max(0.15, (zx - touchPoint.x) / zx))
                nextX = min(maxFollowX, translation.x + maxStep * ratio)
            } else if touchPoint.x > vw - zx {
                let ratio = min(1.0, max(0.15, (touchPoint.x - (vw - zx)) / zx))
                nextX = max(-maxFollowX, translation.x - maxStep * ratio)
            }
        }

        var nextY = translation.y
        if maxFollowY > 0 {
            if touchPoint.y < zy {
                let ratio = min(1.0, max(0.15, (zy - touchPoint.y) / zy))
                nextY = min(maxFollowY, translation.y + maxStep * ratio)
            } else if touchPoint.y > vh - zy {
                let ratio = min(1.0, max(0.15, (touchPoint.y - (vh - zy)) / zy))
                nextY = max(-maxFollowY, translation.y - maxStep * ratio)
            }
        }

        let clamped = clampViewportTranslation(CGPoint(x: nextX, y: nextY), containerSize: containerSize, videoRect: videoRect, scale: s)
        let norm = mapViewPointToNormalized(touchPoint, containerSize: containerSize, videoRect: videoRect, scale: s, translation: clamped) ?? (500, 500)
        let moved = abs(clamped.x - translation.x) > 0.05 || abs(clamped.y - translation.y) > 0.05
        return (clamped, norm.normX, norm.normY, moved)
    }

    static func advanceTrackpadCursor(
        normX: Double,
        normY: Double,
        viewDelta: CGSize,
        videoRectSize: CGSize,
        displaySize: CGSize,
        sensitivity: Double = 1.35
    ) -> (nextNormX: Double, nextNormY: Double, logicalDeltaX: Double, logicalDeltaY: Double) {
        let refWidth = max(1.0, Double(videoRectSize.width))
        let refHeight = max(1.0, Double(videoRectSize.height))
        let targetWidth = displaySize.width > 0 ? Double(displaySize.width) : refWidth
        let targetHeight = displaySize.height > 0 ? Double(displaySize.height) : refHeight

        let normStepX = (Double(viewDelta.width) / refWidth) * 1000.0 * sensitivity
        let normStepY = (Double(viewDelta.height) / refHeight) * 1000.0 * sensitivity
        let nextX = clampNorm(normX + normStepX)
        let nextY = clampNorm(normY + normStepY)

        let rawLogicalDX = (Double(viewDelta.width) / refWidth) * targetWidth * sensitivity
        let rawLogicalDY = (Double(viewDelta.height) / refHeight) * targetHeight * sensitivity
        return (
            nextX,
            nextY,
            clampDelta(rawLogicalDX),
            clampDelta(rawLogicalDY)
        )
    }
}

/// Splits arbitrary Unicode text (Chinese, English, emoji, combining sequences) into chunks whose
/// UTF-16 length never exceeds 4096 so Host Zod `z.string().min(1).max(4096)` always validates.
func buildRemoteDesktopTextEvents(_ text: String, maxUtf16Units: Int = 4096) -> [RemoteDesktopInputEvent] {
    guard !text.isEmpty else { return [] }
    let limit = max(1, min(4096, maxUtf16Units))
    if text.utf16.count <= limit {
        return [.text(text)]
    }
    var events: [RemoteDesktopInputEvent] = []
    var current = ""
    var currentUnits = 0
    for ch in text {
        let chUnits = String(ch).utf16.count
        if currentUnits + chUnits > limit, !current.isEmpty {
            events.append(.text(current))
            current = ""
            currentUnits = 0
        }
        current.append(ch)
        currentUnits += chUnits
    }
    if !current.isEmpty {
        events.append(.text(current))
    }
    return events
}

func isPhysicalLanUdpPeer(address: String?, viaOverlaySocket: Bool = false) -> Bool {
    guard !viaOverlaySocket, let raw = address?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
        return false
    }
    let withoutScope = raw.split(separator: "%", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? raw
    let lower = withoutScope.lowercased()
    let clean = lower.hasPrefix("::ffff:") ? String(withoutScope.dropFirst(7)) : withoutScope
    if clean.contains(":") {
        let low6 = clean.lowercased()
        if low6 == "::1" { return true }
        return low6.hasPrefix("fe8") || low6.hasPrefix("fe9") || low6.hasPrefix("fea") || low6.hasPrefix("feb")
    }
    let parts = clean.split(separator: ".")
    guard parts.count == 4,
          let a = Int(parts[0]), let b = Int(parts[1]),
          let c = Int(parts[2]), let d = Int(parts[3]),
          (0...255).contains(a), (0...255).contains(b),
          (0...255).contains(c), (0...255).contains(d) else {
        return false
    }
    if a == 127 { return true }
    if a == 198 && (b == 18 || b == 19) { return false }
    if a == 100 && (64...127).contains(b) { return false }
    return (a == 192 && b == 168) || a == 10 || (a == 172 && (16...31).contains(b))
}

func resolveRemoteDesktopRouteLabel(
    activePath: String?,
    transportMode: RemoteDesktopTransportMode?,
    udpDirectActive: Bool,
    udpPeerIsLan: Bool = false
) -> String {
    let isUdp = udpDirectActive || transportMode == .udpP2P
    if isUdp {
        return udpPeerIsLan ? "LAN" : "P2P"
    }
    if activePath == "lan" {
        return "LAN"
    }
    if activePath == "p2p" {
        return "P2P"
    }
    return "Relay"
}

func formatRemoteDesktopTransportBadge(
    activePath: String?,
    transportMode: RemoteDesktopTransportMode?,
    udpDirectActive: Bool,
    codec: RemoteDesktopCodec?,
    udpPeerIsLan: Bool = false
) -> String {
    let route = resolveRemoteDesktopRouteLabel(
        activePath: activePath,
        transportMode: transportMode,
        udpDirectActive: udpDirectActive,
        udpPeerIsLan: udpPeerIsLan
    )
    if let codec {
        return "\(route) · \(codec.displayLabel)"
    }
    return route
}

// MARK: - Wire Message Builders & Parsers

func buildHostDesktopStateReadMessage(
    protocolVersion: Int = orbisProtocolVersion,
    requestId: String
) -> [String: Any] {
    [
        "type": "host.desktop.state.read",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
    ]
}

func detectClientDisplayMaxFps() -> Int {
    #if canImport(UIKit)
    let activeScreenHz: Int? = MainActor.assumeIsolated {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let activeHz = scenes
            .filter { $0.activationState == .foregroundActive || $0.activationState == .foregroundInactive }
            .map { $0.screen.maximumFramesPerSecond }
            .max()
        return activeHz ?? scenes.map { $0.screen.maximumFramesPerSecond }.max()
    }
    let hz = activeScreenHz ?? UIScreen.main.maximumFramesPerSecond
    if hz > 0 {
        return min(120, max(60, hz))
    }
    #endif
    return 60
}

func buildHostDesktopStartMessage(
    protocolVersion: Int = orbisProtocolVersion,
    requestId: String,
    sessionId: String,
    displayId: String? = nil,
    quality: RemoteDesktopQualityPreset = .auto,
    maxDimension: Int? = nil,
    maxFps: Int? = nil,
    clientMaxFps: Int? = nil,
    preferredCodecs: [RemoteDesktopCodec]? = [.h264, .jpeg],
    controlEnabled: Bool = true,
    audioEnabled: Bool? = nil,
    micEnabled: Bool? = nil,
    cameraEnabled: Bool? = nil,
    cameraFacing: RemoteDesktopCameraFacing? = nil,
    clipboardSyncEnabled: Bool? = nil,
    udpCandidates: [RemoteDesktopUdpCandidate]? = nil,
    udpCandidateGeneration: Int? = nil,
    udpNatKind: String? = nil,
    udpPortDelta: Int? = nil,
    stageMode: RemoteDesktopStageMode? = nil,
    viewportPoints: RemoteDesktopStageViewport? = nil,
    targetWindowId: String? = nil,
    privacyCover: Bool? = nil
) -> [String: Any] {
    var msg: [String: Any] = [
        "type": "host.desktop.start",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "sessionId": sessionId,
        "quality": quality.rawValue,
        "controlEnabled": controlEnabled,
    ]
    if let audioEnabled {
        msg["audioEnabled"] = audioEnabled
    }
    if let micEnabled {
        msg["micEnabled"] = micEnabled
    }
    if let cameraEnabled {
        msg["cameraEnabled"] = cameraEnabled
    }
    if let cameraFacing {
        msg["cameraFacing"] = cameraFacing.rawValue
    }
    if let displayId, !displayId.isEmpty {
        msg["displayId"] = displayId
    }
    if let maxDimension {
        msg["maxDimension"] = min(4096, max(320, maxDimension))
    }
    if let maxFps {
        msg["maxFps"] = min(120, max(1, maxFps))
    }
    if let clientMaxFps {
        msg["clientMaxFps"] = min(120, max(30, clientMaxFps))
    }
    if let preferredCodecs, !preferredCodecs.isEmpty {
        msg["preferredCodecs"] = Array(preferredCodecs.prefix(3)).map(\.rawValue)
    }
    if let clipboardSyncEnabled {
        msg["clipboardSyncEnabled"] = clipboardSyncEnabled
    }
    if let udpCandidateGeneration {
        msg["udpCandidateGeneration"] = udpCandidateGeneration
        msg["udpSupportsExplicitNomination"] = true
    }
    if let udpCandidates, !udpCandidates.isEmpty {
        msg["udpCandidates"] = Array(udpCandidates.prefix(16)).map { $0.toWireObject() }
    }
    if let udpNatKind, ["cone", "easy_sym", "hard_sym", "unknown"].contains(udpNatKind) {
        msg["udpNatKind"] = udpNatKind
    }
    if let udpPortDelta {
        msg["udpPortDelta"] = min(64, max(-64, udpPortDelta))
    }
    if let stageMode {
        msg["stageMode"] = stageMode.rawValue
    }
    if let viewportPoints {
        msg["viewportPoints"] = viewportPoints.toWireObject()
    }
    if let targetWindowId, !targetWindowId.isEmpty {
        msg["targetWindowId"] = String(targetWindowId.prefix(128))
    }
    if let privacyCover {
        msg["privacyCover"] = privacyCover
    }
    return msg
}

func buildHostDesktopConfigureMessage(
    protocolVersion: Int = orbisProtocolVersion,
    requestId: String,
    sessionId: String,
    displayId: String? = nil,
    quality: RemoteDesktopQualityPreset? = nil,
    maxDimension: Int? = nil,
    maxFps: Int? = nil,
    clientMaxFps: Int? = nil,
    controlEnabled: Bool? = nil,
    audioEnabled: Bool? = nil,
    micEnabled: Bool? = nil,
    cameraEnabled: Bool? = nil,
    cameraFacing: RemoteDesktopCameraFacing? = nil,
    clipboardSyncEnabled: Bool? = nil,
    requestKeyframe: Bool? = nil,
    udpCandidates: [RemoteDesktopUdpCandidate]? = nil,
    udpCandidateGeneration: Int? = nil,
    udpNatKind: String? = nil,
    udpPortDelta: Int? = nil,
    stageMode: RemoteDesktopStageMode? = nil,
    viewportPoints: RemoteDesktopStageViewport? = nil,
    targetWindowId: String? = nil,
    privacyCover: Bool? = nil
) -> [String: Any] {
    var msg: [String: Any] = [
        "type": "host.desktop.configure",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "sessionId": sessionId,
    ]
    if let displayId, !displayId.isEmpty { msg["displayId"] = displayId }
    if let quality { msg["quality"] = quality.rawValue }
    if let maxDimension { msg["maxDimension"] = min(4096, max(320, maxDimension)) }
    if let maxFps { msg["maxFps"] = min(120, max(1, maxFps)) }
    if let clientMaxFps { msg["clientMaxFps"] = min(120, max(30, clientMaxFps)) }
    if let controlEnabled { msg["controlEnabled"] = controlEnabled }
    if let audioEnabled { msg["audioEnabled"] = audioEnabled }
    if let micEnabled { msg["micEnabled"] = micEnabled }
    if let cameraEnabled { msg["cameraEnabled"] = cameraEnabled }
    if let cameraFacing { msg["cameraFacing"] = cameraFacing.rawValue }
    if let clipboardSyncEnabled { msg["clipboardSyncEnabled"] = clipboardSyncEnabled }
    if let requestKeyframe { msg["requestKeyframe"] = requestKeyframe }
    if let udpCandidateGeneration {
        msg["udpCandidateGeneration"] = udpCandidateGeneration
        msg["udpSupportsExplicitNomination"] = true
    }
    if let udpCandidates, !udpCandidates.isEmpty {
        msg["udpCandidates"] = Array(udpCandidates.prefix(16)).map { $0.toWireObject() }
    }
    if let udpNatKind, ["cone", "easy_sym", "hard_sym", "unknown"].contains(udpNatKind) {
        msg["udpNatKind"] = udpNatKind
    }
    if let udpPortDelta {
        msg["udpPortDelta"] = min(64, max(-64, udpPortDelta))
    }
    if let stageMode {
        msg["stageMode"] = stageMode.rawValue
    }
    if let viewportPoints {
        msg["viewportPoints"] = viewportPoints.toWireObject()
    }
    if let targetWindowId, !targetWindowId.isEmpty {
        msg["targetWindowId"] = String(targetWindowId.prefix(128))
    }
    if let privacyCover {
        msg["privacyCover"] = privacyCover
    }
    return msg
}

func buildHostDesktopCameraFrameMessage(
    protocolVersion: Int = orbisProtocolVersion,
    sessionId: String,
    seq: Int,
    width: Int,
    height: Int,
    rotation: Int,
    facing: RemoteDesktopCameraFacing,
    jpegBase64: String
) -> [String: Any] {
    [
        "type": "host.desktop.camera.frame",
        "protocolVersion": protocolVersion,
        "sessionId": sessionId,
        "seq": max(0, seq),
        "width": max(64, width),
        "height": max(64, height),
        "rotation": rotation,
        "facing": facing.rawValue,
        "jpegBase64": jpegBase64,
    ]
}

func buildHostDesktopStopMessage(
    protocolVersion: Int = orbisProtocolVersion,
    requestId: String? = nil,
    sessionId: String
) -> [String: Any] {
    var msg: [String: Any] = [
        "type": "host.desktop.stop",
        "protocolVersion": protocolVersion,
        "sessionId": sessionId,
    ]
    if let requestId, !requestId.isEmpty {
        msg["requestId"] = requestId
    }
    return msg
}

func buildHostDesktopMicFrameMessage(
    protocolVersion: Int = orbisProtocolVersion,
    sessionId: String,
    dataBase64: String
) -> [String: Any] {
    [
        "type": "host.desktop.mic.frame",
        "protocolVersion": protocolVersion,
        "sessionId": sessionId,
        "dataBase64": dataBase64,
    ]
}

func buildHostDesktopFrameAckMessage(
    protocolVersion: Int = orbisProtocolVersion,
    sessionId: String,
    lastSeq: Int,
    decodeMs: Double? = nil,
    requestKeyframe: Bool? = nil
) -> [String: Any] {
    var msg: [String: Any] = [
        "type": "host.desktop.frame.ack",
        "protocolVersion": protocolVersion,
        "sessionId": sessionId,
        "lastSeq": max(0, lastSeq),
    ]
    if let decodeMs, decodeMs.isFinite {
        msg["decodeMs"] = min(60_000, max(0, decodeMs))
    }
    if let requestKeyframe {
        msg["requestKeyframe"] = requestKeyframe
    }
    return msg
}

func buildHostDesktopInputMessage(
    protocolVersion: Int = orbisProtocolVersion,
    sessionId: String,
    events: [RemoteDesktopInputEvent]
) -> [String: Any] {
    [
        "type": "host.desktop.input",
        "protocolVersion": protocolVersion,
        "sessionId": sessionId,
        "events": Array(events.prefix(32)).map { $0.toWireObject() },
    ]
}

func buildHostDesktopClipboardMessage(
    protocolVersion: Int = orbisProtocolVersion,
    requestId: String,
    sessionId: String,
    action: String,
    text: String? = nil,
    paths: [String]? = nil,
    paste: Bool? = nil,
    pasteMode: String? = nil
) -> [String: Any] {
    var msg: [String: Any] = [
        "type": "host.desktop.clipboard",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "sessionId": sessionId,
        "action": action,
    ]
    if let text {
        msg["text"] = text.count > 262_144 ? String(text.prefix(262_144)) : text
    }
    if action == "write_files", let paths, !paths.isEmpty {
        msg["paths"] = Array(paths.prefix(16)).map { $0.count > 4096 ? String($0.prefix(4096)) : $0 }
        if let paste { msg["paste"] = paste }
        if let pasteMode { msg["pasteMode"] = pasteMode }
    }
    return msg
}

private func rdInt(_ any: Any?, default def: Int = 0) -> Int {
    if let v = any as? Int { return v }
    if let v = any as? Int64 { return Int(v) }
    if let v = any as? NSNumber { return v.intValue }
    if let v = any as? Double, v.isFinite { return Int(v) }
    return def
}

private func rdOptionalInt(_ any: Any?) -> Int? {
    guard let any, !(any is NSNull) else { return nil }
    if let v = any as? Int { return v }
    if let v = any as? Int64 { return Int(v) }
    if let v = any as? NSNumber { return v.intValue }
    if let v = any as? Double, v.isFinite { return Int(v) }
    return nil
}

private func rdDouble(_ any: Any?, default def: Double = 0) -> Double {
    if let v = any as? Double, v.isFinite { return v }
    if let v = any as? NSNumber { return v.doubleValue }
    if let v = any as? Int { return Double(v) }
    return def
}

private func rdOptionalString(_ any: Any?) -> String? {
    guard let s = any as? String, !s.isEmpty else { return nil }
    return s
}

func parseHostDesktopNotificationMessage(_ raw: [String: Any]) -> HostDesktopNotificationEvent? {
    guard (raw["type"] as? String ?? "host.desktop.notification") == "host.desktop.notification",
          let rawId = raw["notificationId"] as? String else {
        return nil
    }
    let notificationId = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !notificationId.isEmpty, notificationId.utf8.count <= 256 else { return nil }
    let title = String((raw["title"] as? String ?? "").prefix(512))
    let subtitle = (raw["subtitle"] as? String)
        .map { String($0.prefix(512)).trimmingCharacters(in: .whitespacesAndNewlines) }
        .flatMap { $0.isEmpty ? nil : $0 }
    let body = (raw["body"] as? String)
        .map { String($0.prefix(4096)).trimmingCharacters(in: .whitespacesAndNewlines) }
        .flatMap { $0.isEmpty ? nil : $0 }
    let appName = (raw["appName"] as? String)
        .map { String($0.prefix(256)).trimmingCharacters(in: .whitespacesAndNewlines) }
        .flatMap { $0.isEmpty ? nil : $0 }
    if title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        subtitle == nil &&
        body == nil &&
        appName == nil {
        return nil
    }
    let createdAt: Int64
    if let i64 = raw["createdAt"] as? Int64 {
        createdAt = max(0, i64)
    } else if let i = raw["createdAt"] as? Int {
        createdAt = max(0, Int64(i))
    } else if let num = raw["createdAt"] as? NSNumber {
        createdAt = max(0, num.int64Value)
    } else if let d = raw["createdAt"] as? Double, d.isFinite {
        createdAt = max(0, Int64(d))
    } else {
        createdAt = 0
    }
    let bundleId = (raw["bundleId"] as? String)
        .map { String($0.prefix(256)).trimmingCharacters(in: .whitespacesAndNewlines) }
        .flatMap { $0.isEmpty ? nil : $0 }
    let appId = (raw["appId"] as? String)
        .map { String($0.prefix(256)).trimmingCharacters(in: .whitespacesAndNewlines) }
        .flatMap { $0.isEmpty ? nil : $0 }
    return HostDesktopNotificationEvent(
        notificationId: notificationId,
        appName: appName,
        bundleId: bundleId,
        appId: appId,
        title: title,
        subtitle: subtitle,
        body: body,
        createdAt: createdAt
    )
}

func parseHostDesktopStateMessage(_ raw: [String: Any]) -> HostDesktopStateSnapshot? {
    guard (raw["type"] as? String ?? "host.desktop.state") == "host.desktop.state",
          let policyDict = raw["policy"] as? [String: Any],
          let permsDict = raw["permissions"] as? [String: Any] else {
        return nil
    }

    let policy = RemoteDesktopPolicy(
        enabled: policyDict["enabled"] as? Bool ?? false,
        allowInput: policyDict["allowInput"] as? Bool ?? true,
        mcpMode: rdOptionalString(policyDict["mcpMode"]),
        forwardNotifications: policyDict["forwardNotifications"] as? Bool ?? true
    )

    let permissions = RemoteDesktopPermissions(
        screenRecording: permsDict["screenRecording"] as? String ?? "unknown",
        accessibility: permsDict["accessibility"] as? String ?? "unknown"
    )

    let displays: [RemoteDesktopDisplay] = (raw["displays"] as? [[String: Any]] ?? []).compactMap { d in
        guard let id = rdOptionalString(d["id"]),
              let name = rdOptionalString(d["name"]) else { return nil }
        let width = rdInt(d["width"])
        let height = rdInt(d["height"])
        guard width > 0, height > 0 else { return nil }
        let physW = max(width, rdInt(d["physicalWidth"], default: width))
        let physH = max(height, rdInt(d["physicalHeight"], default: height))
        let scale = max(0.25, rdDouble(d["scaleFactor"], default: 1.0))
        return RemoteDesktopDisplay(
            id: id,
            name: name,
            width: width,
            height: height,
            physicalWidth: physW,
            physicalHeight: physH,
            scaleFactor: scale,
            originX: rdInt(d["originX"]),
            originY: rdInt(d["originY"]),
            isPrimary: d["isPrimary"] as? Bool ?? false,
            refreshHz: rdOptionalInt(d["refreshHz"])
        )
    }

    let codecsRaw = raw["supportedCodecs"] as? [String] ?? []
    let supportedCodecs = codecsRaw.compactMap { RemoteDesktopCodec(rawValue: $0) }

    var udpOffer: RemoteDesktopUdpOffer? = nil
    if let offerDict = raw["udpOffer"] as? [String: Any],
       let sessionKey = rdOptionalString(offerDict["sessionKey"]),
       let token = rdOptionalString(offerDict["token"]) {
        let candidates = (offerDict["candidates"] as? [[String: Any]] ?? []).compactMap { c -> RemoteDesktopUdpCandidate? in
            guard let address = rdOptionalString(c["address"]),
                  let family = rdOptionalString(c["family"]) else { return nil }
            let port = rdInt(c["port"])
            guard (1...65_535).contains(port) else { return nil }
            return RemoteDesktopUdpCandidate(address: address, port: port, family: family)
        }
        let natKind = rdOptionalString(offerDict["natKind"]).flatMap {
            ["cone", "easy_sym", "hard_sym", "unknown"].contains($0) ? $0 : nil
        }
        let portDelta = rdOptionalInt(offerDict["portDelta"])
        let supportsDirectControl = (offerDict["supportsDirectControl"] as? Bool) ?? false
        udpOffer = RemoteDesktopUdpOffer(
            sessionKey: sessionKey,
            token: token,
            candidates: candidates,
            natKind: natKind,
            portDelta: portDelta,
            supportsDirectControl: supportsDirectControl,
            candidateGeneration: rdOptionalInt(offerDict["candidateGeneration"]),
            supportsExplicitNomination: offerDict["supportsExplicitNomination"] as? Bool == true
        )
    }

    let activeCodec = rdOptionalString(raw["activeCodec"]).flatMap { RemoteDesktopCodec(rawValue: $0) }
    let controlEnabled = raw["controlEnabled"] as? Bool
    let audioEnabled = raw["audioEnabled"] as? Bool
    let micSupported = raw["micSupported"] as? Bool
    let micDeviceName = rdOptionalString(raw["micDeviceName"])
    let micEnabled = raw["micEnabled"] as? Bool
    let cameraSupported = raw["cameraSupported"] as? Bool
    let cameraDeviceName = rdOptionalString(raw["cameraDeviceName"])
    let cameraEnabled = raw["cameraEnabled"] as? Bool
    let cameraFacing = rdOptionalString(raw["cameraFacing"]).flatMap { RemoteDesktopCameraFacing(rawValue: $0) }
    let transportMode = rdOptionalString(raw["transportMode"]).flatMap { RemoteDesktopTransportMode(rawValue: $0) }
    let stage = (raw["stage"] as? [String: Any]).flatMap(parseRemoteDesktopStageState)

    return HostDesktopStateSnapshot(
        requestId: rdOptionalString(raw["requestId"]),
        platform: raw["platform"] as? String ?? "other",
        policy: policy,
        permissions: permissions,
        displays: displays,
        supportedCodecs: supportedCodecs.isEmpty ? [.h264, .jpeg] : supportedCodecs,
        activeSessionId: rdOptionalString(raw["activeSessionId"]),
        activeDisplayId: rdOptionalString(raw["activeDisplayId"]),
        activeCodec: activeCodec,
        controlEnabled: controlEnabled,
        audioEnabled: audioEnabled,
        micSupported: micSupported,
        micDeviceName: micDeviceName,
        micEnabled: micEnabled,
        cameraSupported: cameraSupported,
        cameraDeviceName: cameraDeviceName,
        cameraEnabled: cameraEnabled,
        cameraFacing: cameraFacing,
        clipboardSyncEnabled: raw["clipboardSyncEnabled"] as? Bool,
        transportMode: transportMode,
        targetBitrateKbps: rdOptionalInt(raw["targetBitrateKbps"]),
        targetFps: rdOptionalInt(raw["targetFps"]),
        udpOffer: udpOffer,
        uploadDirectory: rdOptionalString(raw["uploadDirectory"]),
        stage: stage,
        error: rdOptionalString(raw["error"])
    )
}

func parseHostDesktopEndedMessage(_ raw: [String: Any]) -> HostDesktopEndedEvent? {
    guard (raw["type"] as? String ?? "host.desktop.ended") == "host.desktop.ended",
          let sessionId = rdOptionalString(raw["sessionId"]),
          let reason = rdOptionalString(raw["reason"]) else {
        return nil
    }
    return HostDesktopEndedEvent(
        sessionId: sessionId,
        reason: reason,
        error: rdOptionalString(raw["error"])
    )
}

func parseHostDesktopCursorMessage(_ raw: [String: Any]) -> (sessionId: String, cursor: RemoteDesktopCursorState)? {
    guard (raw["type"] as? String ?? "host.desktop.cursor") == "host.desktop.cursor",
          let sessionId = rdOptionalString(raw["sessionId"]),
          let cursorDict = raw["cursor"] as? [String: Any],
          let displayId = rdOptionalString(cursorDict["displayId"]) else {
        return nil
    }
    let state = RemoteDesktopCursorState(
        displayId: displayId,
        normX: RemoteDesktopInputGeometry.clampNorm(rdDouble(cursorDict["normX"])),
        normY: RemoteDesktopInputGeometry.clampNorm(rdDouble(cursorDict["normY"])),
        visible: cursorDict["visible"] as? Bool ?? true,
        shape: rdOptionalString(cursorDict["shape"]).flatMap { RemoteDesktopCursorShape(rawValue: $0) }
    )
    return (sessionId, state)
}

func parseHostDesktopClipboardResultMessage(_ raw: [String: Any]) -> HostDesktopClipboardResult? {
    guard (raw["type"] as? String ?? "host.desktop.clipboard.result") == "host.desktop.clipboard.result",
          let requestId = rdOptionalString(raw["requestId"]),
          let sessionId = rdOptionalString(raw["sessionId"]) else {
        return nil
    }
    let paths = (raw["paths"] as? [String] ?? []).filter { !$0.isEmpty }
    return HostDesktopClipboardResult(
        requestId: requestId,
        sessionId: sessionId,
        ok: raw["ok"] as? Bool ?? false,
        text: raw["text"] as? String,
        paths: paths,
        pasted: raw["pasted"] as? Bool,
        autoSync: raw["autoSync"] as? Bool ?? false,
        error: rdOptionalString(raw["error"])
    )
}

// MARK: - Binary Media Frame ("ORBD", 20 bytes)

enum RemoteDesktopProtocolError: Error, Equatable {
    case invalidMediaFrame
    case invalidAudioPacket
    case invalidUdpPacket
    case invalidSessionKey
}

// MARK: - Binary Audio Packet ("ORBA", 16 bytes + IMA ADPCM / PCM16LE)

enum RemoteDesktopAudioCodec: String, Equatable, Sendable {
    case adpcmIma = "adpcm_ima"
    case pcm16le = "pcm16le"
}

struct RemoteDesktopAudioPacket: Equatable, Sendable {
    let codec: RemoteDesktopAudioCodec
    let channels: Int
    let sampleRate: Int
    let sampleFrames: Int
    let seq: UInt16
    let timestampMs: UInt32
    let data: Data

    static func isAudioPacket(_ input: Data) -> Bool {
        guard input.count > remoteDesktopAudioHeaderBytes else { return false }
        let s = input.startIndex
        return input[s] == remoteDesktopAudioMagic[0] &&
            input[s + 1] == remoteDesktopAudioMagic[1] &&
            input[s + 2] == remoteDesktopAudioMagic[2] &&
            input[s + 3] == remoteDesktopAudioMagic[3]
    }

    func encode() throws -> Data {
        let srDiv100 = sampleRate / 100
        guard (channels == 1 || channels == 2),
              (80...1920).contains(srDiv100), srDiv100 * 100 == sampleRate,
              (1...8192).contains(sampleFrames),
              !data.isEmpty,
              data.count + remoteDesktopAudioHeaderBytes <= remoteDesktopMaxAudioPacketBytes else {
            throw RemoteDesktopProtocolError.invalidAudioPacket
        }
        var out = Data(capacity: remoteDesktopAudioHeaderBytes + data.count)
        out.append(contentsOf: remoteDesktopAudioMagic)
        out.append(codec == .adpcmIma ? 1 : 2)
        out.append(UInt8(channels))
        out.append(UInt8((srDiv100 >> 8) & 0xff))
        out.append(UInt8(srDiv100 & 0xff))
        out.append(UInt8((sampleFrames >> 8) & 0xff))
        out.append(UInt8(sampleFrames & 0xff))
        out.append(UInt8((seq >> 8) & 0xff))
        out.append(UInt8(seq & 0xff))
        out.append(UInt8((timestampMs >> 24) & 0xff))
        out.append(UInt8((timestampMs >> 16) & 0xff))
        out.append(UInt8((timestampMs >> 8) & 0xff))
        out.append(UInt8(timestampMs & 0xff))
        out.append(data)
        return out
    }

    static func decode(_ input: Data) throws -> RemoteDesktopAudioPacket {
        guard isAudioPacket(input), input.count <= remoteDesktopMaxAudioPacketBytes else {
            throw RemoteDesktopProtocolError.invalidAudioPacket
        }
        return try input.withUnsafeBytes { raw -> RemoteDesktopAudioPacket in
            guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else {
                throw RemoteDesktopProtocolError.invalidAudioPacket
            }
            let codecCode = base[4]
            let codec: RemoteDesktopAudioCodec
            switch codecCode {
            case 1: codec = .adpcmIma
            case 2: codec = .pcm16le
            default: throw RemoteDesktopProtocolError.invalidAudioPacket
            }
            let channels = Int(base[5])
            guard channels == 1 || channels == 2 else {
                throw RemoteDesktopProtocolError.invalidAudioPacket
            }
            let srDiv100 = (Int(base[6]) << 8) | Int(base[7])
            let sampleFrames = (Int(base[8]) << 8) | Int(base[9])
            guard (80...1920).contains(srDiv100), (1...8192).contains(sampleFrames) else {
                throw RemoteDesktopProtocolError.invalidAudioPacket
            }
            let seq = (UInt16(base[10]) << 8) | UInt16(base[11])
            let ts = (UInt32(base[12]) << 24) | (UInt32(base[13]) << 16) | (UInt32(base[14]) << 8) | UInt32(base[15])
            let payloadLen = input.count - remoteDesktopAudioHeaderBytes
            let expectedLen: Int
            if codec == .adpcmIma {
                expectedLen = channels == 2 ? (8 + sampleFrames) : (4 + (sampleFrames + 1) / 2)
            } else {
                expectedLen = sampleFrames * channels * 2
            }
            guard payloadLen == expectedLen else {
                throw RemoteDesktopProtocolError.invalidAudioPacket
            }
            let payload = Data(bytes: base.advanced(by: remoteDesktopAudioHeaderBytes), count: payloadLen)
            return RemoteDesktopAudioPacket(
                codec: codec,
                channels: channels,
                sampleRate: srDiv100 * 100,
                sampleFrames: sampleFrames,
                seq: seq,
                timestampMs: ts,
                data: payload
            )
        }
    }

    func decodeInterleavedPcm16() throws -> [Int16] {
        switch codec {
        case .adpcmIma:
            return try RemoteDesktopImaAdpcm.decodePayload(data, channels: channels, sampleFrames: sampleFrames)
        case .pcm16le:
            let totalSamples = sampleFrames * channels
            guard data.count >= totalSamples * 2 else {
                throw RemoteDesktopProtocolError.invalidAudioPacket
            }
            var out = [Int16](repeating: 0, count: totalSamples)
            data.withUnsafeBytes { raw in
                guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
                for i in 0..<totalSamples {
                    let lo = UInt16(base[i * 2])
                    let hi = UInt16(base[i * 2 + 1]) << 8
                    out[i] = Int16(bitPattern: lo | hi)
                }
            }
            return out
        }
    }
}

enum RemoteDesktopImaAdpcm {
    struct MonoState: Sendable {
        var predictor: Int = 0
        var stepIndex: Int = 0
    }

    private static let indexTable: [Int] = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8]
    private static let stepTable: [Int] = [
        7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
        50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
        253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
        1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
        3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
        11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
        32767,
    ]

    @inline(__always)
    private static func encodeSample(_ sample: Int, state: inout MonoState) -> UInt8 {
        let step = stepTable[state.stepIndex]
        var diff = sample - state.predictor
        var sign = 0
        if diff < 0 {
            sign = 8
            diff = -diff
        }
        var code = 0
        var vpdiff = step >> 3
        if diff >= step {
            code |= 4
            diff -= step
            vpdiff += step
        }
        let halfStep = step >> 1
        if diff >= halfStep {
            code |= 2
            diff -= halfStep
            vpdiff += halfStep
        }
        let quarterStep = step >> 2
        if diff >= quarterStep {
            code |= 1
            vpdiff += quarterStep
        }
        var pred = sign != 0 ? (state.predictor - vpdiff) : (state.predictor + vpdiff)
        if pred > 32767 { pred = 32767 }
        else if pred < -32768 { pred = -32768 }
        state.predictor = pred
        code |= sign
        var nextIdx = state.stepIndex + indexTable[code]
        if nextIdx < 0 { nextIdx = 0 }
        else if nextIdx > 88 { nextIdx = 88 }
        state.stepIndex = nextIdx
        return UInt8(code & 0x0f)
    }

    static func encodeMono(_ samples: UnsafeBufferPointer<Int16>, state: inout MonoState) -> Data {
        let count = samples.count
        guard count > 0 else { return Data() }
        state.predictor = min(32767, max(-32768, state.predictor))
        state.stepIndex = min(88, max(0, state.stepIndex))
        var out = [UInt8](repeating: 0, count: 4 + (count + 1) / 2)
        let pBits = UInt16(bitPattern: Int16(state.predictor))
        out[0] = UInt8(pBits & 0xff)
        out[1] = UInt8((pBits >> 8) & 0xff)
        out[2] = UInt8(state.stepIndex)
        out[3] = 0
        var i = 0
        while i < count {
            let low = encodeSample(Int(samples[i]), state: &state)
            let high: UInt8 = (i + 1 < count) ? encodeSample(Int(samples[i + 1]), state: &state) : 0
            out[4 + (i >> 1)] = (high << 4) | low
            i += 2
        }
        return Data(out)
    }

    @inline(__always)
    private static func decodeNibble(_ code: UInt8, predictor: inout Int, stepIndex: inout Int) -> Int16 {
        let step = stepTable[stepIndex]
        var vpdiff = step >> 3
        if (code & 4) != 0 { vpdiff += step }
        if (code & 2) != 0 { vpdiff += step >> 1 }
        if (code & 1) != 0 { vpdiff += step >> 2 }
        var pred = (code & 8) != 0 ? (predictor - vpdiff) : (predictor + vpdiff)
        if pred > 32767 { pred = 32767 }
        else if pred < -32768 { pred = -32768 }
        predictor = pred
        var nextIdx = stepIndex + indexTable[Int(code & 0x0f)]
        if nextIdx < 0 { nextIdx = 0 }
        else if nextIdx > 88 { nextIdx = 88 }
        stepIndex = nextIdx
        return Int16(pred)
    }

    static func decodePayload(_ payload: Data, channels: Int, sampleFrames: Int) throws -> [Int16] {
        return try payload.withUnsafeBytes { raw -> [Int16] in
            guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else {
                throw RemoteDesktopProtocolError.invalidAudioPacket
            }
            if channels == 2 {
                guard payload.count >= 8 + sampleFrames else {
                    throw RemoteDesktopProtocolError.invalidAudioPacket
                }
                var predL = Int(Int16(bitPattern: UInt16(base[0]) | (UInt16(base[1]) << 8)))
                var idxL = min(88, Int(base[2]))
                var predR = Int(Int16(bitPattern: UInt16(base[4]) | (UInt16(base[5]) << 8)))
                var idxR = min(88, Int(base[6]))
                var out = [Int16](repeating: 0, count: sampleFrames * 2)
                for i in 0..<sampleFrames {
                    let b = base[8 + i]
                    out[i * 2] = decodeNibble(b & 0x0f, predictor: &predL, stepIndex: &idxL)
                    out[i * 2 + 1] = decodeNibble((b >> 4) & 0x0f, predictor: &predR, stepIndex: &idxR)
                }
                return out
            } else {
                let needed = 4 + (sampleFrames + 1) / 2
                guard payload.count >= needed else {
                    throw RemoteDesktopProtocolError.invalidAudioPacket
                }
                var pred = Int(Int16(bitPattern: UInt16(base[0]) | (UInt16(base[1]) << 8)))
                var idx = min(88, Int(base[2]))
                var out = [Int16](repeating: 0, count: sampleFrames)
                for i in 0..<sampleFrames {
                    let b = base[4 + (i >> 1)]
                    let nib = (i & 1) == 0 ? (b & 0x0f) : ((b >> 4) & 0x0f)
                    out[i] = decodeNibble(nib, predictor: &pred, stepIndex: &idx)
                }
                return out
            }
        }
    }
}

struct RemoteDesktopMediaFrame: Equatable, Sendable {
    let codec: RemoteDesktopCodec
    let keyframe: Bool
    let endOfGop: Bool
    let width: Int
    let height: Int
    let scalePercent: Int
    let seq: UInt32
    let timestampMs: UInt32
    let data: Data

    init(
        codec: RemoteDesktopCodec,
        keyframe: Bool,
        endOfGop: Bool = false,
        width: Int,
        height: Int,
        scalePercent: Int,
        seq: UInt32,
        timestampMs: UInt32,
        data: Data
    ) {
        self.codec = codec
        self.keyframe = keyframe
        self.endOfGop = endOfGop
        self.width = width
        self.height = height
        self.scalePercent = scalePercent
        self.seq = seq
        self.timestampMs = timestampMs
        self.data = data
    }

    func encode() throws -> Data {
        guard (1...65_535).contains(width),
              (1...65_535).contains(height),
              (1...65_535).contains(scalePercent),
              !data.isEmpty,
              data.count + remoteDesktopMediaHeaderBytes <= remoteDesktopMaxFrameBytes else {
            throw RemoteDesktopProtocolError.invalidMediaFrame
        }
        var out = Data(capacity: remoteDesktopMediaHeaderBytes + data.count)
        out.append(contentsOf: remoteDesktopMediaMagic)
        let codecCode: UInt8
        switch codec {
        case .h264: codecCode = 1
        case .jpeg: codecCode = 2
        case .hevc: codecCode = 3
        }
        out.append(codecCode)
        var flags: UInt8 = keyframe ? 1 : 0
        if endOfGop { flags |= 2 }
        out.append(flags)
        func appendU16BE(_ v: UInt16) {
            out.append(UInt8((v >> 8) & 0xff))
            out.append(UInt8(v & 0xff))
        }
        func appendU32BE(_ v: UInt32) {
            out.append(UInt8((v >> 24) & 0xff))
            out.append(UInt8((v >> 16) & 0xff))
            out.append(UInt8((v >> 8) & 0xff))
            out.append(UInt8(v & 0xff))
        }
        appendU16BE(UInt16(width))
        appendU16BE(UInt16(height))
        appendU16BE(UInt16(scalePercent))
        appendU32BE(seq)
        appendU32BE(timestampMs)
        out.append(data)
        return out
    }

    static func decode(_ input: Data) throws -> RemoteDesktopMediaFrame {
        guard input.count > remoteDesktopMediaHeaderBytes,
              input.count <= remoteDesktopMaxFrameBytes else {
            throw RemoteDesktopProtocolError.invalidMediaFrame
        }
        return try input.withUnsafeBytes { raw -> RemoteDesktopMediaFrame in
            guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else {
                throw RemoteDesktopProtocolError.invalidMediaFrame
            }
            guard base[0] == remoteDesktopMediaMagic[0],
                  base[1] == remoteDesktopMediaMagic[1],
                  base[2] == remoteDesktopMediaMagic[2],
                  base[3] == remoteDesktopMediaMagic[3] else {
                throw RemoteDesktopProtocolError.invalidMediaFrame
            }
            let codecCode = base[4]
            let codec: RemoteDesktopCodec
            switch codecCode {
            case 1: codec = .h264
            case 2: codec = .jpeg
            case 3: codec = .hevc
            default: throw RemoteDesktopProtocolError.invalidMediaFrame
            }
            let flags = base[5]
            let width = (Int(base[6]) << 8) | Int(base[7])
            let height = (Int(base[8]) << 8) | Int(base[9])
            let scalePercent = (Int(base[10]) << 8) | Int(base[11])
            guard width >= 1, height >= 1, scalePercent >= 1 else {
                throw RemoteDesktopProtocolError.invalidMediaFrame
            }
            let seq = (UInt32(base[12]) << 24) | (UInt32(base[13]) << 16) | (UInt32(base[14]) << 8) | UInt32(base[15])
            let ts = (UInt32(base[16]) << 24) | (UInt32(base[17]) << 16) | (UInt32(base[18]) << 8) | UInt32(base[19])
            let payload = Data(bytes: base.advanced(by: remoteDesktopMediaHeaderBytes), count: input.count - remoteDesktopMediaHeaderBytes)
            return RemoteDesktopMediaFrame(
                codec: codec,
                keyframe: (flags & 1) == 1,
                endOfGop: (flags & 2) != 0,
                width: width,
                height: height,
                scalePercent: scalePercent,
                seq: seq,
                timestampMs: ts,
                data: payload
            )
        }
    }
}

// MARK: - Authenticated UDP P2P ("ORBU") Packet Codec, Reassembler & Client

enum RemoteDesktopUdpPacket {
    static let pingType: UInt8 = 0x01
    static let pongType: UInt8 = 0x02
    static let mediaChunkType: UInt8 = 0x03
    static let audioType: UInt8 = 0x04
    static let nackType: UInt8 = 0x05
    static let controlType: UInt8 = 0x06
    static let controlAckType: UInt8 = 0x07
    static let kcpType: UInt8 = 0x08
    static let micAudioType: UInt8 = 0x09
    static let controlFlagRequiresAck: UInt8 = 0x01
    static let nackFlagWideIndex: UInt8 = 0x01
    static let maxChunks = 4095
    static let maxDatagramBytes = 1200
    static let maxNackEntries = 16
    static let maxChunkRetransmits = 4

    struct ChunkRef: Equatable, Hashable, Sendable {
        let frameSeq: UInt32
        let chunkIndex: Int

        init(frameSeq: UInt32, chunkIndex: Int) {
            self.frameSeq = frameSeq
            self.chunkIndex = chunkIndex
        }

        init(frameSeq: UInt32, chunkIndex: UInt8) {
            self.frameSeq = frameSeq
            self.chunkIndex = Int(chunkIndex)
        }
    }

    struct MediaChunk: Equatable, Sendable {
        let frameSeq: UInt32
        let chunkIndex: Int
        let chunkCount: Int
        let payload: Data
    }

    static func symmetricKey(fromBase64URL sessionKey: String) throws -> SymmetricKey {
        guard let keyData = try? Base64URL.decodeFixed(sessionKey, bytes: 32, label: "sessionKey") else {
            throw RemoteDesktopProtocolError.invalidSessionKey
        }
        return SymmetricKey(data: keyData)
    }

    /// `"ORBU" + 0x01 + flags,0x00,0x00 + 12B nonce + AES.GCM.seal(tokenBytes[+uint32BE(clientSeq)], using: key, nonce: nonce, authenticating: header[0..<8]).ciphertext+tag`
    static func encodePing(
        token: String,
        key: SymmetricKey,
        clientSeq: UInt32? = nil,
        packetType: UInt8 = pingType,
        nominate: Bool = false,
        nonce: AES.GCM.Nonce? = nil
    ) throws -> Data {
        let flags: UInt8 = packetType == pingType && nominate ? orbuProbeFlagNominate : 0
        let header = Data(remoteDesktopUdpMagic + [packetType, flags, 0x00, 0x00])
        let actualNonce = nonce ?? AES.GCM.Nonce()
        var plaintext = Data(token.utf8)
        if let clientSeq {
            var be = clientSeq.bigEndian
            withUnsafeBytes(of: &be) { plaintext.append(contentsOf: $0) }
        }
        let sealed = try AES.GCM.seal(plaintext, using: key, nonce: actualNonce, authenticating: header)
        var out = Data(capacity: 8 + 12 + sealed.ciphertext.count + sealed.tag.count)
        out.append(header)
        out.append(contentsOf: actualNonce)
        out.append(sealed.ciphertext)
        out.append(sealed.tag)
        return out
    }

    static func decodeHandshakeWithSeq(
        _ packet: Data,
        expectedType: UInt8 = pingType,
        key: SymmetricKey,
        expectedToken: String
    ) throws -> (token: String, clientSeq: UInt32?) {
        guard packet.count >= 8 + 12 + 16 else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let s = packet.startIndex
        guard packet[s] == remoteDesktopUdpMagic[0],
              packet[s + 1] == remoteDesktopUdpMagic[1],
              packet[s + 2] == remoteDesktopUdpMagic[2],
              packet[s + 3] == remoteDesktopUdpMagic[3],
              packet[s + 4] == expectedType,
              packet[s + 5] == 0x00,
              packet[s + 6] == 0x00,
              packet[s + 7] == 0x00 else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let header = packet.subdata(in: s..<(s + 8))
        let nonceData = packet.subdata(in: (s + 8)..<(s + 20))
        let tagStart = packet.endIndex - 16
        let ciphertext = packet.subdata(in: (s + 20)..<tagStart)
        let tag = packet.subdata(in: tagStart..<packet.endIndex)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        let sealed = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag)
        let opened = try AES.GCM.open(sealed, using: key, authenticating: header)
        let expectedBytes = Data(expectedToken.utf8)
        if opened == expectedBytes {
            return (expectedToken, nil)
        }
        if opened.count == expectedBytes.count + 4 && opened.prefix(expectedBytes.count) == expectedBytes {
            let tail = opened.suffix(4)
            let seq = tail.reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
            return (expectedToken, seq)
        }
        throw RemoteDesktopProtocolError.invalidUdpPacket
    }

    static func decodeHandshake(
        _ packet: Data,
        expectedType: UInt8 = pingType,
        key: SymmetricKey,
        expectedToken: String? = nil
    ) throws -> String {
        if let expectedToken {
            return try decodeHandshakeWithSeq(
                packet,
                expectedType: expectedType,
                key: key,
                expectedToken: expectedToken
            ).token
        }
        guard packet.count >= 8 + 12 + 16 else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let s = packet.startIndex
        guard packet[s] == remoteDesktopUdpMagic[0],
              packet[s + 1] == remoteDesktopUdpMagic[1],
              packet[s + 2] == remoteDesktopUdpMagic[2],
              packet[s + 3] == remoteDesktopUdpMagic[3],
              packet[s + 4] == expectedType,
              packet[s + 5] == 0x00,
              packet[s + 6] == 0x00,
              packet[s + 7] == 0x00 else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let header = packet.subdata(in: s..<(s + 8))
        let nonceData = packet.subdata(in: (s + 8)..<(s + 20))
        let tagStart = packet.endIndex - 16
        let ciphertext = packet.subdata(in: (s + 20)..<tagStart)
        let tag = packet.subdata(in: tagStart..<packet.endIndex)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        let sealed = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag)
        let opened = try AES.GCM.open(sealed, using: key, authenticating: header)
        guard let token = String(data: opened, encoding: .utf8) else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        return token
    }

    /// `"ORBU" + 0x06 + flags + 0x00,0x00 + 12B nonce + AES.GCM.seal(tokenUtf8 + uint32BE(controlSeq) + jsonData)`
    static func encodeDirectControl(
        token: String,
        controlSeq: UInt32,
        jsonData: Data,
        requiresAck: Bool,
        key: SymmetricKey,
        nonce: AES.GCM.Nonce? = nil
    ) throws -> Data {
        let tokenBytes = Data(token.utf8)
        let totalLen = 8 + 12 + tokenBytes.count + 4 + jsonData.count + 16
        guard jsonData.count >= 2, totalLen <= maxDatagramBytes else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let flags: UInt8 = requiresAck ? controlFlagRequiresAck : 0x00
        let header = Data(remoteDesktopUdpMagic + [controlType, flags, 0x00, 0x00])
        var plaintext = Data(capacity: tokenBytes.count + 4 + jsonData.count)
        plaintext.append(tokenBytes)
        var be = controlSeq.bigEndian
        withUnsafeBytes(of: &be) { plaintext.append(contentsOf: $0) }
        plaintext.append(jsonData)

        let actualNonce = nonce ?? AES.GCM.Nonce()
        let sealed = try AES.GCM.seal(plaintext, using: key, nonce: actualNonce, authenticating: header)
        var out = Data(capacity: totalLen)
        out.append(header)
        out.append(contentsOf: actualNonce)
        out.append(sealed.ciphertext)
        out.append(sealed.tag)
        return out
    }

    /// `"ORBU" + 0x08 + 0x00,0x00,0x00 + 12B nonce + AES.GCM.seal(compoundKcpBytes)` (`<= 1200B`)
    static func encodeKcpDatagram(
        _ compoundKcp: Data,
        key: SymmetricKey,
        nonce: AES.GCM.Nonce? = nil
    ) throws -> Data {
        let totalLen = 8 + 12 + compoundKcp.count + 16
        guard compoundKcp.count >= 24, totalLen <= maxDatagramBytes else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let header = Data(remoteDesktopUdpMagic + [kcpType, 0x00, 0x00, 0x00])
        let actualNonce = nonce ?? AES.GCM.Nonce()
        let sealed = try AES.GCM.seal(compoundKcp, using: key, nonce: actualNonce, authenticating: header)
        var out = Data(capacity: totalLen)
        out.append(header)
        out.append(contentsOf: actualNonce)
        out.append(sealed.ciphertext)
        out.append(sealed.tag)
        return out
    }

    /// `"ORBU" + 0x09 + 0x00,0x00,0x00 + 12B nonce + AES.GCM.seal(tokenUtf8 + orbaPayload)` (`<= 1200B`)
    static func encodeMicAudioDatagram(
        token: String,
        orbaPayload: Data,
        key: SymmetricKey,
        nonce: AES.GCM.Nonce? = nil
    ) throws -> Data {
        let tokenBytes = Data(token.utf8)
        let totalLen = 8 + 12 + tokenBytes.count + orbaPayload.count + 16
        guard orbaPayload.count > remoteDesktopAudioHeaderBytes, totalLen <= maxDatagramBytes else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let header = Data(remoteDesktopUdpMagic + [micAudioType, 0x00, 0x00, 0x00])
        var plaintext = Data(capacity: tokenBytes.count + orbaPayload.count)
        plaintext.append(tokenBytes)
        plaintext.append(orbaPayload)
        let actualNonce = nonce ?? AES.GCM.Nonce()
        let sealed = try AES.GCM.seal(plaintext, using: key, nonce: actualNonce, authenticating: header)
        var out = Data(capacity: totalLen)
        out.append(header)
        out.append(contentsOf: actualNonce)
        out.append(sealed.ciphertext)
        out.append(sealed.tag)
        return out
    }

    static func decodeKcpDatagram(_ packet: Data, key: SymmetricKey) throws -> Data {
        guard packet.count >= 8 + 12 + 24 + 16, packet.count <= maxDatagramBytes else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let s = packet.startIndex
        guard packet[s] == remoteDesktopUdpMagic[0],
              packet[s + 1] == remoteDesktopUdpMagic[1],
              packet[s + 2] == remoteDesktopUdpMagic[2],
              packet[s + 3] == remoteDesktopUdpMagic[3],
              packet[s + 4] == kcpType,
              packet[s + 5] == 0x00,
              packet[s + 6] == 0x00,
              packet[s + 7] == 0x00 else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let header = packet.subdata(in: s..<(s + 8))
        let nonceData = packet.subdata(in: (s + 8)..<(s + 20))
        let tagStart = packet.endIndex - 16
        let ciphertext = packet.subdata(in: (s + 20)..<tagStart)
        let tag = packet.subdata(in: tagStart..<packet.endIndex)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        let sealed = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag)
        let opened = try AES.GCM.open(sealed, using: key, authenticating: header)
        guard opened.count >= 24 else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        return opened
    }

    /// `"ORBU" + 0x03 + chunkIdxLo + chunkCountLo + ((chunkIdxHi<<4)|chunkCountHi) + frameSeq(4B BE) + 12B nonce + ciphertext+16B tag"`
    static func encodeMediaChunk(
        frameSeq: UInt32,
        chunkIndex: Int,
        chunkCount: Int,
        payload: Data,
        key: SymmetricKey,
        nonce: AES.GCM.Nonce? = nil
    ) throws -> Data {
        guard chunkCount >= 1, chunkCount <= maxChunks, chunkIndex >= 0, chunkIndex < chunkCount else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        var header = Data(capacity: 12)
        header.append(contentsOf: remoteDesktopUdpMagic)
        header.append(mediaChunkType)
        header.append(UInt8(chunkIndex & 0xff))
        header.append(UInt8(chunkCount & 0xff))
        header.append(UInt8((((chunkIndex >> 8) & 0x0f) << 4) | ((chunkCount >> 8) & 0x0f)))
        header.append(UInt8((frameSeq >> 24) & 0xff))
        header.append(UInt8((frameSeq >> 16) & 0xff))
        header.append(UInt8((frameSeq >> 8) & 0xff))
        header.append(UInt8(frameSeq & 0xff))

        let actualNonce = nonce ?? AES.GCM.Nonce()
        let sealed = try AES.GCM.seal(payload, using: key, nonce: actualNonce, authenticating: header)
        var out = Data(capacity: 12 + 12 + sealed.ciphertext.count + sealed.tag.count)
        out.append(header)
        out.append(contentsOf: actualNonce)
        out.append(sealed.ciphertext)
        out.append(sealed.tag)
        return out
    }

    static func encodeMediaChunk(
        frameSeq: UInt32,
        chunkIndex: UInt8,
        chunkCount: UInt8,
        payload: Data,
        key: SymmetricKey,
        nonce: AES.GCM.Nonce? = nil
    ) throws -> Data {
        try encodeMediaChunk(
            frameSeq: frameSeq,
            chunkIndex: Int(chunkIndex),
            chunkCount: Int(chunkCount),
            payload: payload,
            key: key,
            nonce: nonce
        )
    }

    static func decodeMediaChunk(_ packet: Data, key: SymmetricKey) throws -> MediaChunk {
        guard packet.count >= 12 + 12 + 16 else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let s = packet.startIndex
        guard packet[s] == remoteDesktopUdpMagic[0],
              packet[s + 1] == remoteDesktopUdpMagic[1],
              packet[s + 2] == remoteDesktopUdpMagic[2],
              packet[s + 3] == remoteDesktopUdpMagic[3],
              packet[s + 4] == mediaChunkType else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let hi = Int(packet[s + 7])
        let chunkIdx = (((hi >> 4) & 0x0f) << 8) | Int(packet[s + 5])
        let chunkCount = ((hi & 0x0f) << 8) | Int(packet[s + 6])
        guard chunkCount >= 1, chunkCount <= maxChunks, chunkIdx < chunkCount else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let frameSeq = (UInt32(packet[s + 8]) << 24)
            | (UInt32(packet[s + 9]) << 16)
            | (UInt32(packet[s + 10]) << 8)
            | UInt32(packet[s + 11])

        let header = packet.subdata(in: s..<(s + 12))
        let nonceData = packet.subdata(in: (s + 12)..<(s + 24))
        let tagStart = packet.endIndex - 16
        let ciphertext = packet.subdata(in: (s + 24)..<tagStart)
        let tag = packet.subdata(in: tagStart..<packet.endIndex)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        let sealed = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag)
        let plaintext = try AES.GCM.open(sealed, using: key, authenticating: header)
        return MediaChunk(frameSeq: frameSeq, chunkIndex: chunkIdx, chunkCount: chunkCount, payload: plaintext)
    }

    static func encodeAudioDatagram(
        orbaPayload: Data,
        key: SymmetricKey,
        nonce: AES.GCM.Nonce? = nil
    ) throws -> Data {
        guard !orbaPayload.isEmpty, orbaPayload.count <= remoteDesktopMaxAudioPacketBytes else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let header = Data(remoteDesktopUdpMagic + [audioType, 0x00, 0x00, 0x00])
        let actualNonce = nonce ?? AES.GCM.Nonce()
        let sealed = try AES.GCM.seal(orbaPayload, using: key, nonce: actualNonce, authenticating: header)
        var out = Data(capacity: 8 + 12 + sealed.ciphertext.count + sealed.tag.count)
        out.append(header)
        out.append(contentsOf: actualNonce)
        out.append(sealed.ciphertext)
        out.append(sealed.tag)
        return out
    }

    static func decodeAudioDatagram(_ packet: Data, key: SymmetricKey) throws -> Data {
        guard packet.count >= 8 + 12 + 16 + remoteDesktopAudioHeaderBytes else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let s = packet.startIndex
        guard packet[s] == remoteDesktopUdpMagic[0],
              packet[s + 1] == remoteDesktopUdpMagic[1],
              packet[s + 2] == remoteDesktopUdpMagic[2],
              packet[s + 3] == remoteDesktopUdpMagic[3],
              packet[s + 4] == audioType,
              packet[s + 5] == 0x00,
              packet[s + 6] == 0x00,
              packet[s + 7] == 0x00 else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let header = packet.subdata(in: s..<(s + 8))
        let nonceData = packet.subdata(in: (s + 8)..<(s + 20))
        let tagStart = packet.endIndex - 16
        let ciphertext = packet.subdata(in: (s + 20)..<tagStart)
        let tag = packet.subdata(in: tagStart..<packet.endIndex)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        let sealed = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag)
        return try AES.GCM.open(sealed, using: key, authenticating: header)
    }

    /// `"ORBU" + 0x05 + count(1..16) + flags(0x00=u8|0x01=u16BE) + 0x00 + 12B nonce + AES.GCM.seal(tokenUtf8 + count*(frameSeq:4B BE + chunkIndex:1B|2B))`
    static func encodeNack(
        token: String,
        key: SymmetricKey,
        missing: [ChunkRef],
        nonce: AES.GCM.Nonce? = nil
    ) throws -> Data {
        let entries = Array(missing.prefix(maxNackEntries))
        guard !entries.isEmpty else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let wideIndex = entries.contains { $0.chunkIndex > 255 }
        let entryBytes = wideIndex ? 6 : 5
        let flags: UInt8 = wideIndex ? nackFlagWideIndex : 0x00
        let header = Data(remoteDesktopUdpMagic + [nackType, UInt8(entries.count), flags, 0x00])
        let actualNonce = nonce ?? AES.GCM.Nonce()
        var plaintext = Data(token.utf8)
        plaintext.reserveCapacity(plaintext.count + entries.count * entryBytes)
        for item in entries {
            guard item.chunkIndex >= 0, item.chunkIndex < maxChunks else {
                throw RemoteDesktopProtocolError.invalidUdpPacket
            }
            plaintext.append(UInt8((item.frameSeq >> 24) & 0xff))
            plaintext.append(UInt8((item.frameSeq >> 16) & 0xff))
            plaintext.append(UInt8((item.frameSeq >> 8) & 0xff))
            plaintext.append(UInt8(item.frameSeq & 0xff))
            if wideIndex {
                plaintext.append(UInt8((item.chunkIndex >> 8) & 0xff))
                plaintext.append(UInt8(item.chunkIndex & 0xff))
            } else {
                plaintext.append(UInt8(item.chunkIndex & 0xff))
            }
        }
        let sealed = try AES.GCM.seal(plaintext, using: key, nonce: actualNonce, authenticating: header)
        var out = Data(capacity: 8 + 12 + sealed.ciphertext.count + sealed.tag.count)
        out.append(header)
        out.append(contentsOf: actualNonce)
        out.append(sealed.ciphertext)
        out.append(sealed.tag)
        return out
    }

    static func decodeNack(
        _ packet: Data,
        key: SymmetricKey,
        expectedToken: String
    ) throws -> [ChunkRef] {
        guard packet.count >= 8 + 12 + 16 + 5 else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let s = packet.startIndex
        let count = Int(packet[s + 5])
        let flags = packet[s + 6]
        guard packet[s] == remoteDesktopUdpMagic[0],
              packet[s + 1] == remoteDesktopUdpMagic[1],
              packet[s + 2] == remoteDesktopUdpMagic[2],
              packet[s + 3] == remoteDesktopUdpMagic[3],
              packet[s + 4] == nackType,
              (1...maxNackEntries).contains(count),
              (flags == 0x00 || flags == nackFlagWideIndex),
              packet[s + 7] == 0x00 else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        let wideIndex = (flags == nackFlagWideIndex)
        let entryBytes = wideIndex ? 6 : 5
        let header = packet.subdata(in: s..<(s + 8))
        let nonceData = packet.subdata(in: (s + 8)..<(s + 20))
        let tagStart = packet.endIndex - 16
        let ciphertext = packet.subdata(in: (s + 20)..<tagStart)
        let tag = packet.subdata(in: tagStart..<packet.endIndex)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        let sealed = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag)
        let opened = try AES.GCM.open(sealed, using: key, authenticating: header)
        let tokenBytes = Data(expectedToken.utf8)
        guard opened.count == tokenBytes.count + count * entryBytes,
              opened.prefix(tokenBytes.count) == tokenBytes else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        var refs: [ChunkRef] = []
        refs.reserveCapacity(count)
        let base = opened.startIndex + tokenBytes.count
        for i in 0..<count {
            let off = base + i * entryBytes
            let seq = (UInt32(opened[off]) << 24)
                | (UInt32(opened[off + 1]) << 16)
                | (UInt32(opened[off + 2]) << 8)
                | UInt32(opened[off + 3])
            let chunkIdx = wideIndex
                ? ((Int(opened[off + 4]) << 8) | Int(opened[off + 5]))
                : Int(opened[off + 4])
            guard chunkIdx < maxChunks else {
                throw RemoteDesktopProtocolError.invalidUdpPacket
            }
            refs.append(ChunkRef(frameSeq: seq, chunkIndex: chunkIdx))
        }
        return refs
    }
}

final class RemoteDesktopUdpReassembler {
    static let tailNackWaitNs: UInt64 = 35_000_000
    static let maxHeldFrames: Int = 12

    private struct PartialFrame {
        let chunkCount: Int
        var chunks: [Int: Data]
        var totalBytes: Int
        var highestIndex: Int
        var nackCounts: [Int: Int]
        var lastNackedAtNs: [Int: UInt64]
        let createdAtNs: UInt64
        var lastChunkAtNs: UInt64
        var keyHint: Bool?
    }

    private let lock = NSLock()
    private let maxInFlightFrames: Int
    private let ttlNs: UInt64
    private var partials: [UInt32: PartialFrame] = [:]
    private var completedRecent: Set<UInt32> = []
    private var completedOrder: [UInt32] = []
    private var latestFrameSeq: UInt32?

    var activeFrameCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return partials.count
    }

    init(maxInFlightFrames: Int = 16, ttlNs: UInt64 = 350_000_000) {
        self.maxInFlightFrames = max(2, maxInFlightFrames)
        self.ttlNs = ttlNs
    }

    func reset() {
        lock.lock()
        defer { lock.unlock() }
        partials.removeAll()
        completedRecent.removeAll()
        completedOrder.removeAll()
        latestFrameSeq = nil
    }

    func dropOlderThan(_ frameSeq: UInt32) {
        lock.lock()
        defer { lock.unlock() }
        guard !partials.isEmpty else { return }
        partials = partials.filter { seq, _ in seq >= frameSeq }
    }

    func ingest(
        _ chunk: RemoteDesktopUdpPacket.MediaChunk,
        nowNs: UInt64 = DispatchTime.now().uptimeNanoseconds
    ) -> (frameSeq: UInt32, data: Data)? {
        lock.lock()
        defer { lock.unlock() }
        guard chunk.chunkCount >= 1,
              chunk.chunkIndex >= 0,
              chunk.chunkIndex < chunk.chunkCount,
              chunk.payload.count <= remoteDesktopMaxFrameBytes else {
            return nil
        }

        evictExpiredLocked(nowNs: nowNs)

        if completedRecent.contains(chunk.frameSeq) {
            return nil
        }

        if let prevLatest = latestFrameSeq {
            if chunk.frameSeq > prevLatest || (prevLatest - chunk.frameSeq) > 0x8000_0000 {
                latestFrameSeq = chunk.frameSeq
            }
        } else {
            latestFrameSeq = chunk.frameSeq
        }

        if chunk.chunkCount == 1 {
            partials.removeValue(forKey: chunk.frameSeq)
            markCompletedLocked(chunk.frameSeq)
            return (chunk.frameSeq, chunk.payload)
        }

        var entry = partials[chunk.frameSeq] ?? PartialFrame(
            chunkCount: chunk.chunkCount,
            chunks: [:],
            totalBytes: 0,
            highestIndex: -1,
            nackCounts: [:],
            lastNackedAtNs: [:],
            createdAtNs: nowNs,
            lastChunkAtNs: nowNs,
            keyHint: nil
        )
        guard entry.chunkCount == chunk.chunkCount else {
            partials.removeValue(forKey: chunk.frameSeq)
            return nil
        }

        entry.lastChunkAtNs = nowNs
        if chunk.chunkIndex == 0, chunk.payload.count >= 6 {
            let pStart = chunk.payload.startIndex
            if chunk.payload[pStart] == 0x4f,     // 'O'
               chunk.payload[pStart + 1] == 0x52, // 'R'
               chunk.payload[pStart + 2] == 0x42, // 'B'
               chunk.payload[pStart + 3] == 0x44  // 'D'
            {
                entry.keyHint = (chunk.payload[pStart + 5] == 1)
            }
        }

        if chunk.chunkIndex > entry.highestIndex {
            entry.highestIndex = chunk.chunkIndex
        }

        if entry.chunks[chunk.chunkIndex] == nil {
            let nextBytes = entry.totalBytes + chunk.payload.count
            guard nextBytes <= remoteDesktopMaxFrameBytes else {
                partials.removeValue(forKey: chunk.frameSeq)
                return nil
            }
            entry.chunks[chunk.chunkIndex] = chunk.payload
            entry.totalBytes = nextBytes
        }

        if entry.chunks.count == entry.chunkCount {
            partials.removeValue(forKey: chunk.frameSeq)
            var assembled = Data(capacity: entry.totalBytes)
            for idx in 0..<entry.chunkCount {
                guard let part = entry.chunks[idx] else { return nil }
                assembled.append(part)
            }
            markCompletedLocked(chunk.frameSeq)
            return (chunk.frameSeq, assembled)
        }

        if partials[chunk.frameSeq] == nil && partials.count >= maxInFlightFrames {
            if let oldestKey = partials.min(by: { $0.value.createdAtNs < $1.value.createdAtNs })?.key {
                partials.removeValue(forKey: oldestKey)
            }
        }
        partials[chunk.frameSeq] = entry
        return nil
    }

    func drainPendingNacks(
        nowNs: UInt64 = DispatchTime.now().uptimeNanoseconds,
        minRetryGapNs: UInt64 = 25_000_000,
        waitingForKeyframe: Bool = false
    ) -> [RemoteDesktopUdpPacket.ChunkRef] {
        lock.lock()
        defer { lock.unlock() }
        evictExpiredLocked(nowNs: nowNs)
        guard !partials.isEmpty else { return [] }
        var out: [RemoteDesktopUdpPacket.ChunkRef] = []
        let sortedKeys = partials.keys.sorted()
        for seq in sortedKeys {
            guard var entry = partials[seq] else { continue }
            if waitingForKeyframe && entry.keyHint == false {
                continue
            }
            let missingTotal = entry.chunkCount - entry.chunks.count
            if missingTotal <= 0 { continue }
            let newerArrived: Bool
            if let newest = latestFrameSeq, newest > seq, (newest - seq) <= UInt32(Self.maxHeldFrames) {
                newerArrived = true
            } else {
                newerArrived = false
            }
            let maxRecoverableMissing = entry.chunkCount > 24
                ? min(192, max(32, Int((Double(entry.chunkCount) * 0.3).rounded(.up))))
                : 16
            if newerArrived && missingTotal > maxRecoverableMissing {
                continue
            }
            let tailReceived = entry.chunks[entry.chunkCount - 1] != nil
            let tailStalled = nowNs >= entry.lastChunkAtNs && (nowNs - entry.lastChunkAtNs) >= Self.tailNackWaitNs
            let scanLimit = (newerArrived || tailReceived || tailStalled) ? (entry.chunkCount - 1) : (entry.highestIndex - 1)
            guard scanLimit >= 0 else { continue }
            var mutated = false
            for idx in 0...scanLimit where entry.chunks[idx] == nil {
                let sentCount = entry.nackCounts[idx] ?? 0
                guard sentCount < RemoteDesktopUdpPacket.maxChunkRetransmits else { continue }
                if let lastAt = entry.lastNackedAtNs[idx], nowNs >= lastAt, (nowNs - lastAt) < minRetryGapNs {
                    continue
                }
                entry.nackCounts[idx] = sentCount + 1
                entry.lastNackedAtNs[idx] = nowNs
                mutated = true
                out.append(RemoteDesktopUdpPacket.ChunkRef(frameSeq: seq, chunkIndex: idx))
                if out.count >= RemoteDesktopUdpPacket.maxNackEntries * 3 {
                    partials[seq] = entry
                    return out
                }
            }
            if mutated {
                partials[seq] = entry
            }
        }
        return out
    }

    func hasOlderInFlightFrame(before frameSeq: UInt32) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return partials.keys.contains { seq in
            seq < frameSeq && (frameSeq - seq) <= UInt32(Self.maxHeldFrames)
        }
    }

    func hasActiveKeyframeInProgress(nowNs: UInt64 = DispatchTime.now().uptimeNanoseconds) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        evictExpiredLocked(nowNs: nowNs)
        return partials.values.contains { entry in
            let maybeKey = (entry.keyHint == true) || (entry.keyHint == nil && entry.chunkCount >= 4)
            let recentChunk = nowNs < entry.lastChunkAtNs || (nowNs - entry.lastChunkAtNs) < 110_000_000
            let withinWindow = nowNs < entry.createdAtNs || (nowNs - entry.createdAtNs) < 850_000_000
            return maybeKey && recentChunk && withinWindow
        }
    }

    func hasStuckIncompleteFrame(
        thresholdNs: UInt64,
        nowNs: UInt64 = DispatchTime.now().uptimeNanoseconds
    ) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        evictExpiredLocked(nowNs: nowNs)
        return partials.values.contains { entry in
            nowNs >= entry.createdAtNs && (nowNs - entry.createdAtNs) >= thresholdNs
        }
    }

    private func evictExpiredLocked(nowNs: UInt64) {
        guard !partials.isEmpty else { return }
        partials = partials.filter { _, value in
            nowNs < value.createdAtNs || (nowNs - value.createdAtNs) <= ttlNs
        }
    }

    private func markCompletedLocked(_ seq: UInt32) {
        guard !completedRecent.contains(seq) else { return }
        completedRecent.insert(seq)
        completedOrder.append(seq)
        if completedOrder.count > 64 {
            let dropped = completedOrder.removeFirst()
            completedRecent.remove(dropped)
        }
    }
}

/// Classifies an IPv4 address for UDP P2P candidate probing, filtering out Clash/Mihomo/Surge
/// Fake-IP virtual TUN (`198.18.0.0/15`), APIPA (`169.254.0.0/16`), `0.0.0.0/8`, and multicast (`224.0.0.0/4`),
/// and ranking LAN > Tailscale > Public.
func classifyRemoteDesktopUdpIpv4(_ address: String, allowLoopback: Bool = false) -> Int? {
    let parts = address.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 4,
          let a = Int(parts[0]), (0...255).contains(a),
          let b = Int(parts[1]), (0...255).contains(b),
          let c = Int(parts[2]), (0...255).contains(c),
          let d = Int(parts[3]), (0...255).contains(d) else {
        return nil
    }
    _ = (c, d)
    if a == 127 { return allowLoopback ? 0 : nil }
    if a == 0 || a >= 224 { return nil }
    if a == 169 && b == 254 { return nil }
    if a == 28 || (a == 198 && (b == 18 || b == 19)) { return nil } // Fake-IP proxy TUN (198.18.0.0/15 & 28.0.0.0/8)
    if (a == 192 && b == 168) || a == 10 { return 1 }
    if a == 172 && (16...31).contains(b) { return 2 }
    if a == 100 && (64...127).contains(b) { return 3 } // Tailscale / WireGuard CGNAT
    return 5
}

/// Rejects non-routable / proxy-hijacked Global-range IPv6 prefixes (`2001:0::/32` Teredo,
/// `2001:2::/48` RFC 5180 Benchmarking / Clash & Shadowrocket Fake-IPv6, `2001:db8::/32` Documentation,
/// `2002::/16` deprecated 6to4, `100::/64` Discard, `64:ff9b::/32` NAT64).
func isBogusOrFakeDarwinGlobalIpv6(_ address: String) -> Bool {
    let clean = address.trimmingCharacters(in: .whitespacesAndNewlines)
        .split(separator: "%", maxSplits: 1)
        .first
        .map(String.init) ?? address
    var addr6 = in6_addr()
    guard clean.withCString({ inet_pton(AF_INET6, $0, &addr6) }) == 1 else {
        return true
    }
    return withUnsafeBytes(of: &addr6) { b -> Bool in
        guard b.count == 16 else { return true }
        if b[0] == 0x20 && b[1] == 0x01 {
            if b[2] == 0x00 && b[3] == 0x00 { return true } // Teredo 2001:0::/32
            if b[2] == 0x00 && b[3] == 0x02 && b[4] == 0x00 && b[5] == 0x00 { return true } // Fake-IPv6 2001:2::/48
            if b[2] == 0x0d && b[3] == 0xb8 { return true } // Documentation 2001:db8::/32
        }
        if b[0] == 0x20 && b[1] == 0x02 { return true } // 6to4 2002::/16
        if b[0] == 0x01 && b[1] == 0x00 && b[2] == 0 && b[3] == 0 && b[4] == 0 && b[5] == 0 && b[6] == 0 && b[7] == 0 {
            return true // Discard 100::/64
        }
        if b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b {
            return true // NAT64 64:ff9b::
        }
        return false
    }
}

func remoteDesktopCandidatePriorityRank(_ address: String) -> Int {
    let raw = address.trimmingCharacters(in: .whitespacesAndNewlines)
    let clean = raw.lowercased().hasPrefix("::ffff:") ? String(raw.dropFirst(7)) : raw
    if clean.contains(":") {
        let lower = clean.split(separator: "%", maxSplits: 1).first.map { String($0).lowercased() } ?? clean.lowercased()
        if lower == "::1" { return 0 }
        if lower.hasPrefix("fd7a:115c:a1e0:") { return 3 }
        if isBogusOrFakeDarwinGlobalIpv6(lower) { return 99 }
        if lower.hasPrefix("2") || lower.hasPrefix("3") { return 2 }
        return 99
    }
    return classifyRemoteDesktopUdpIpv4(clean, allowLoopback: true) ?? 99
}

func rankRemoteDesktopUdpCandidates(
    _ candidates: [RemoteDesktopUdpCandidate],
    allowLoopback: Bool = true,
    maxCount: Int = 16
) -> [RemoteDesktopUdpCandidate] {
    var seen = Set<String>()
    var ranked: [(candidate: RemoteDesktopUdpCandidate, rank: Int, order: Int)] = []
    for (idx, cand) in candidates.enumerated() {
        guard (1...65_535).contains(cand.port) else { continue }
        let rawAddr = cand.address.trimmingCharacters(in: .whitespacesAndNewlines)
        let addr = rawAddr.split(separator: "%", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? rawAddr
        guard !addr.isEmpty else { continue }
        let rank: Int
        let isIpv6: Bool
        if cand.family.lowercased() == "ipv4" || (!addr.contains(":") && addr.contains(".")) {
            guard let ipv4Rank = classifyRemoteDesktopUdpIpv4(addr, allowLoopback: allowLoopback) else { continue }
            rank = ipv4Rank
            isIpv6 = false
        } else {
            let lower = addr.lowercased()
            if lower == "::"
                || lower.hasPrefix("fe8")
                || lower.hasPrefix("fe9")
                || lower.hasPrefix("fea")
                || lower.hasPrefix("feb")
                || lower.hasPrefix("ff")
                || lower.hasPrefix("::ffff:") {
                continue
            }
            if lower == "::1" {
                guard allowLoopback else { continue }
                rank = 0
            } else if lower.hasPrefix("fd7a:115c:a1e0:") {
                rank = 3
            } else if lower.hasPrefix("fc") || lower.hasPrefix("fd") {
                continue
            } else if isBogusOrFakeDarwinGlobalIpv6(lower) {
                continue
            } else if lower.hasPrefix("2") || lower.hasPrefix("3") {
                rank = 2
            } else {
                continue
            }
            isIpv6 = true
        }
        let family = isIpv6 ? "ipv6" : "ipv4"
        let key = "\(family)|\(addr)|\(cand.port)"
        guard seen.insert(key).inserted else { continue }
        ranked.append((RemoteDesktopUdpCandidate(address: addr, port: cand.port, family: family), rank, idx))
    }
    ranked.sort { lhs, rhs in
        if lhs.rank != rhs.rank { return lhs.rank < rhs.rank }
        return lhs.order < rhs.order
    }
    return Array(ranked.prefix(maxCount).map(\.candidate))
}

private func isDarwinTunnelInterfaceName(_ name: String) -> Bool {
    let lower = name.lowercased()
    return lower.hasPrefix("utun")
        || lower.hasPrefix("tun")
        || lower.hasPrefix("tap")
        || lower.hasPrefix("ppp")
        || lower.hasPrefix("ipsec")
        || lower.hasPrefix("wg")
        || lower.hasPrefix("zt")
}

private func isDarwinVirtualBridgeInterfaceName(_ name: String) -> Bool {
    let lower = name.lowercased()
    return lower.hasPrefix("awdl")
        || lower.hasPrefix("llw")
        || lower.hasPrefix("anpi")
        || lower.hasPrefix("bridge")
        || lower.hasPrefix("vmnet")
        || lower.hasPrefix("vmenet")
        || lower.hasPrefix("vboxnet")
}

private func isDarwinProxyTunInterfaceNameOnly(_ name: String) -> Bool {
    let lower = name.lowercased()
    return lower == "meta"
        || lower.contains("mihomo")
        || lower.contains("clash")
        || lower.contains("sing-box")
        || lower.contains("singbox")
        || lower.contains("surge")
        || lower.contains("shadowrocket")
        || lower.contains("quantumult")
        || lower.contains("loon")
        || lower.contains("v2ray")
        || lower.contains("xray")
        || lower.contains("karing")
}

private func isDarwinFakeBenchmarkingIpv6(_ address: String) -> Bool {
    let clean = address.trimmingCharacters(in: .whitespacesAndNewlines)
        .split(separator: "%", maxSplits: 1)
        .first
        .map(String.init) ?? address
    var addr6 = in6_addr()
    guard clean.withCString({ inet_pton(AF_INET6, $0, &addr6) }) == 1 else { return false }
    return withUnsafeBytes(of: &addr6) { b -> Bool in
        b.count == 16 && b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x00 && b[3] == 0x02 && b[4] == 0x00 && b[5] == 0x00
    }
}

private func isDarwinProxyTunAddress(ifName: String, ip: String) -> Bool {
    if isDarwinProxyTunInterfaceNameOnly(ifName) { return true }
    let lowerIp = ip.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if lowerIp.hasPrefix("28.") || lowerIp.hasPrefix("198.18.") || lowerIp.hasPrefix("198.19.") { return true }
    if lowerIp.hasPrefix("fdfe:dcba:") { return true }
    if isDarwinTunnelInterfaceName(ifName) {
        if lowerIp.hasPrefix("172.19.0.") { return true }
        if lowerIp.contains(":") && isDarwinFakeBenchmarkingIpv6(lowerIp) { return true }
    }
    return false
}

func discoverLocalRemoteDesktopUdpCandidates(
    port: Int,
    ipv6Port: Int = 0,
    overlayPort: Int = 0,
    overlayIpv6Port: Int = 0
) -> [RemoteDesktopUdpCandidate] {
    guard (1...65_535).contains(port)
        || (1...65_535).contains(ipv6Port)
        || (1...65_535).contains(overlayPort)
        || (1...65_535).contains(overlayIpv6Port) else { return [] }
    var ifaddrPtr: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&ifaddrPtr) == 0, let firstAddr = ifaddrPtr else { return [] }
    defer { freeifaddrs(ifaddrPtr) }

    // Pass 1: Identify proxy TUN interfaces (e.g. utun5 carrying 198.18.0.1 / fdfe:dcba:: / 2001:2::)
    // so neither their IPv4 nor their Fake-IPv6 addresses leak into P2P candidates.
    var proxyTunIfNames = Set<String>()
    var scanCursor: UnsafeMutablePointer<ifaddrs>? = firstAddr
    while let ifa = scanCursor?.pointee {
        defer { scanCursor = ifa.ifa_next }
        let flags = Int32(ifa.ifa_flags)
        guard (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0, let sa = ifa.ifa_addr else { continue }
        let ifName = String(cString: ifa.ifa_name)
        if isDarwinProxyTunInterfaceNameOnly(ifName) {
            proxyTunIfNames.insert(ifName)
            continue
        }
        let fam = sa.pointee.sa_family
        guard fam == sa_family_t(AF_INET) || fam == sa_family_t(AF_INET6) else { continue }
        var hostBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
        let saLen = fam == sa_family_t(AF_INET)
            ? socklen_t(MemoryLayout<sockaddr_in>.size)
            : socklen_t(MemoryLayout<sockaddr_in6>.size)
        if getnameinfo(sa, saLen, &hostBuf, socklen_t(hostBuf.count), nil, 0, NI_NUMERICHOST) == 0 {
            let rawIp = String(cString: hostBuf)
            let clean = rawIp.split(separator: "%", maxSplits: 1).first.map(String.init) ?? rawIp
            if isDarwinProxyTunAddress(ifName: ifName, ip: clean) {
                proxyTunIfNames.insert(ifName)
            }
        }
    }

    var raw: [RemoteDesktopUdpCandidate] = []
    var v6ByIface: [String: [RemoteDesktopUdpCandidate]] = [:]
    var v6IfaceOrder: [String] = []
    var cursor: UnsafeMutablePointer<ifaddrs>? = firstAddr
    while let ifa = cursor?.pointee {
        defer { cursor = ifa.ifa_next }
        let flags = Int32(ifa.ifa_flags)
        guard (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0,
              let sa = ifa.ifa_addr else { continue }
        let ifName = String(cString: ifa.ifa_name)
        if proxyTunIfNames.contains(ifName) || isDarwinVirtualBridgeInterfaceName(ifName) { continue }
        let isTunnelIf = isDarwinTunnelInterfaceName(ifName)
        if sa.pointee.sa_family == sa_family_t(AF_INET) {
            var hostBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(
                sa,
                socklen_t(MemoryLayout<sockaddr_in>.size),
                &hostBuf,
                socklen_t(hostBuf.count),
                nil,
                0,
                NI_NUMERICHOST
            ) == 0 {
                let ip = String(cString: hostBuf)
                if isDarwinProxyTunAddress(ifName: ifName, ip: ip) { continue }
                let chosenPort = (isTunnelIf && (1...65_535).contains(overlayPort)) ? overlayPort : port
                if (1...65_535).contains(chosenPort) {
                    raw.append(RemoteDesktopUdpCandidate(address: ip, port: chosenPort, family: "ipv4"))
                }
            }
        } else if sa.pointee.sa_family == sa_family_t(AF_INET6) {
            var hostBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(
                sa,
                socklen_t(MemoryLayout<sockaddr_in6>.size),
                &hostBuf,
                socklen_t(hostBuf.count),
                nil,
                0,
                NI_NUMERICHOST
            ) == 0 {
                let rawIp = String(cString: hostBuf)
                let clean = rawIp.split(separator: "%", maxSplits: 1).first.map(String.init) ?? rawIp
                let lower = clean.lowercased()
                if isDarwinProxyTunAddress(ifName: ifName, ip: clean) { continue }
                let isOverlay6 = isTunnelIf || lower.hasPrefix("fd7a:115c:a1e0:")
                let baseV6Port = (1...65_535).contains(ipv6Port) ? ipv6Port : port
                let chosenV6Port = (isOverlay6 && (1...65_535).contains(overlayIpv6Port)) ? overlayIpv6Port : baseV6Port
                guard (1...65_535).contains(chosenV6Port) else { continue }
                if v6ByIface[ifName] == nil {
                    v6IfaceOrder.append(ifName)
                    v6ByIface[ifName] = []
                }
                v6ByIface[ifName]?.append(RemoteDesktopUdpCandidate(address: clean, port: chosenV6Port, family: "ipv6"))
            }
        }
    }
    for ifName in v6IfaceOrder {
        guard let list = v6ByIface[ifName], !list.isEmpty else { continue }
        if list.count <= 2 {
            raw.append(contentsOf: list)
        } else {
            var picked = Set<String>()
            func appendUnique(_ c: RemoteDesktopUdpCandidate) {
                if picked.insert("\(c.address)|\(c.port)").inserted {
                    raw.append(c)
                }
            }
            if let last = list.last { appendUnique(last) }
            if let first = list.first { appendUnique(first) }
            for c in list where c.address.contains("::") { appendUnique(c) }
            for c in list { appendUnique(c) }
        }
    }
    return rankRemoteDesktopUdpCandidates(raw, allowLoopback: false, maxCount: 16)
}

private extension Array where Element == Int {
    var letCheckTailscale: Bool {
        count == 4 && self[0] == 100 && (64...127).contains(self[1])
    }
}

/// Minimal RFC 5389 STUN Binding Codec for same-socket `srflx` & sequential delta classification on iOS.
enum RemoteDesktopStunCodec {
    static let magicCookie: UInt32 = 0x2112A442
    static let relayStunPorts: [UInt16] = [34780, 34781]
    static let chinaStunHosts: [(host: String, port: UInt16)] = [
        ("stun.miwifi.com", 3478),
        ("stun.chat.bilibili.com", 3478),
        ("stun.hitv.com", 3478),
        ("stun.douyucdn.cn", 18000),
    ]

    static func relayStunHosts(relayUrl: String?) -> [(host: String, port: UInt16)] {
        var list: [(host: String, port: UInt16)] = []
        if let raw = relayUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
           !raw.isEmpty,
           let parsed = URL(string: raw),
           let host = parsed.host?.trimmingCharacters(in: CharacterSet(charactersIn: "[]")),
           !host.isEmpty {
            let lower = host.lowercased()
            let isLoopback = lower == "localhost" || lower == "::1" || lower == "0.0.0.0" || lower.hasPrefix("127.")
            if !isLoopback {
                for port in relayStunPorts {
                    list.append((host, port))
                }
            }
        }
        if list.count < 2 {
            list.append(("stun.cloudflare.com", 3478))
        }
        return list
    }

    static func isStunDatagram(_ data: Data) -> Bool {
        guard data.count >= 20 else { return false }
        let s = data.startIndex
        guard (data[s] & 0xc0) == 0 else { return false }
        let cookie = (UInt32(data[s + 4]) << 24)
            | (UInt32(data[s + 5]) << 16)
            | (UInt32(data[s + 6]) << 8)
            | UInt32(data[s + 7])
        return cookie == magicCookie
    }

    static func encodeBindingRequest() -> (packet: Data, txHex: String) {
        var tx = [UInt8](repeating: 0, count: 12)
        for i in 0..<12 { tx[i] = UInt8.random(in: 0...255) }
        var out = Data(capacity: 20)
        out.append(contentsOf: [0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xa4, 0x42])
        out.append(contentsOf: tx)
        let hex = tx.map { String(format: "%02x", $0) }.joined()
        return (out, hex)
    }

    static func decodeBindingResponse(_ data: Data) -> (txHex: String, address: String, port: Int)? {
        guard isStunDatagram(data) else { return nil }
        let s = data.startIndex
        let msgType = (UInt16(data[s]) << 8) | UInt16(data[s + 1])
        let msgLen = Int((UInt16(data[s + 2]) << 8) | UInt16(data[s + 3]))
        guard msgType == 0x0101, 20 + msgLen <= data.count else { return nil }
        let txBytes = Array(data[(s + 8)..<(s + 20)])
        let txHex = txBytes.map { String(format: "%02x", $0) }.joined()
        let cookieBytes: [UInt8] = [0x21, 0x12, 0xa4, 0x42]

        var fallback: (String, String, Int)?
        var offset = s + 20
        let end = s + 20 + msgLen
        while offset + 4 <= end {
            let attrType = (UInt16(data[offset]) << 8) | UInt16(data[offset + 1])
            let attrLen = Int((UInt16(data[offset + 2]) << 8) | UInt16(data[offset + 3]))
            let valStart = offset + 4
            let valEnd = valStart + attrLen
            if valEnd > end { break }
            if (attrType == 0x0020 || attrType == 0x0001) && attrLen >= 8 {
                let isXor = attrType == 0x0020
                let family = data[valStart + 1]
                let rawPort = (UInt16(data[valStart + 2]) << 8) | UInt16(data[valStart + 3])
                let port = Int(isXor ? (rawPort ^ 0x2112) : rawPort)
                if (1...65_535).contains(port) && family == 0x01 {
                    let octs = (0..<4).map { i -> Int in
                        let b = data[valStart + 4 + i]
                        return Int(isXor ? (b ^ cookieBytes[i]) : b)
                    }
                    let ip = "\(octs[0]).\(octs[1]).\(octs[2]).\(octs[3])"
                    if isXor { return (txHex, ip, port) }
                    if fallback == nil { fallback = (txHex, ip, port) }
                }
            }
            offset = valStart + ((attrLen + 3) & ~3)
        }
        return fallback
    }

    static func extractStunHost(fromServerKey serverKey: String?) -> String? {
        guard let serverKey, !serverKey.isEmpty else { return nil }
        guard let lastSeg = serverKey.split(separator: "|").last?.trimmingCharacters(in: .whitespaces),
              !lastSeg.isEmpty else { return nil }
        if let colonIdx = lastSeg.lastIndex(of: ":"), colonIdx > lastSeg.startIndex {
            let host = String(lastSeg[..<colonIdx]).trimmingCharacters(in: .whitespaces).lowercased()
            return host.isEmpty ? nil : host
        }
        return lastSeg.lowercased()
    }

    static func classifySamples(
        _ samples: [(ip: String, port: Int)],
        serverKeys: [String?] = []
    ) -> (natKind: String, portDelta: Int?) {
        guard samples.count >= 2 else { return ("unknown", nil) }
        let ip0 = samples[0].ip
        let p0 = samples[0].port
        if samples.contains(where: { $0.ip != ip0 }) { return ("hard_sym", nil) }
        if samples.allSatisfy({ $0.port == p0 }) { return ("cone", nil) }
        if !serverKeys.isEmpty {
            var byHost: [String: [String: Int]] = [:]
            for idx in samples.indices where idx < serverKeys.count {
                guard let srvKey = serverKeys[idx],
                      let host = extractStunHost(fromServerKey: srvKey) else { continue }
                let entries = byHost[host] ?? [:]
                if entries.contains(where: { $0.key != srvKey && $0.value == samples[idx].port }) {
                    return ("easy_sym", 0)
                }
                var updated = entries
                updated[srvKey] = samples[idx].port
                byHost[host] = updated
            }
        }
        var firstDelta = 0
        for i in 1..<samples.count {
            let step = samples[i].port - samples[i - 1].port
            if step == 0 { continue }
            if abs(step) > 16 { return ("hard_sym", nil) }
            if firstDelta == 0 {
                firstDelta = step
            } else if (firstDelta > 0) != (step > 0) {
                return ("hard_sym", nil)
            }
        }
        return firstDelta != 0 ? ("easy_sym", firstDelta) : ("hard_sym", nil)
    }

    static func birthdayOpenerTtl(stage: String, refreshPass: Int = 0, useShortTtl: Bool = true) -> Int32 {
        guard useShortTtl else { return 64 }
        switch stage {
        case "wave1": return 3
        case "wave2": return 5
        case "refresh": return refreshPass <= 1 ? 7 : 64
        default: return 64
        }
    }

    static func buildBirthdayScanPorts(
        basePorts: [Int] = [],
        excludedPorts: Set<Int> = [],
        maxProbes: Int = 2_496,
        seed: UInt32? = nil
    ) -> [UInt16] {
        let limit = max(0, min(8_192, maxProbes))
        guard limit > 0 else { return [] }

        var excludedWords = [UInt64](repeating: 0, count: 1_024)
        var emittedWords = [UInt64](repeating: 0, count: 1_024)
        @inline(__always)
        func isExcluded(_ port: Int) -> Bool {
            (excludedWords[port >> 6] & (UInt64(1) << UInt64(port & 63))) != 0
        }
        @inline(__always)
        func markExcluded(_ port: Int) {
            excludedWords[port >> 6] |= (UInt64(1) << UInt64(port & 63))
        }
        @inline(__always)
        func isEmitted(_ port: Int) -> Bool {
            (emittedWords[port >> 6] & (UInt64(1) << UInt64(port & 63))) != 0
        }
        @inline(__always)
        func markEmitted(_ port: Int) {
            emittedWords[port >> 6] |= (UInt64(1) << UInt64(port & 63))
        }

        markExcluded(4_500)
        var usedCount = 1
        for p in excludedPorts where (1024...65_535).contains(p) && !isExcluded(p) {
            markExcluded(p)
            usedCount += 1
        }

        var validBases: [Int] = []
        for rawBase in basePorts where (1024...65_535).contains(rawBase) {
            if !validBases.contains(rawBase) {
                validBases.append(rawBase)
                if validBases.count >= 6 { break }
            }
        }

        var out: [UInt16] = []
        out.reserveCapacity(limit)
        @inline(__always)
        func tryEmit(_ port: Int) {
            guard out.count < limit, (1024...65_535).contains(port) else { return }
            guard !isExcluded(port), !isEmitted(port) else { return }
            markEmitted(port)
            usedCount += 1
            out.append(UInt16(port))
        }

        if let primaryBase = validBases.first {
            let blockStart = max(1024, primaryBase & ~0xff)
            let blockEnd = min(65_535, (primaryBase & ~0xff) + 255)
            for step in 0...255 {
                if out.count >= limit { break }
                let plus = primaryBase + step
                if (blockStart...blockEnd).contains(plus) { tryEmit(plus) }
                if step > 0 {
                    let minus = primaryBase - step
                    if (blockStart...blockEnd).contains(minus) { tryEmit(minus) }
                }
            }
            for extraBase in validBases.dropFirst() {
                if out.count >= limit { break }
                let bStart = max(1024, extraBase & ~63)
                let bEnd = min(65_535, (extraBase & ~63) + 63)
                for step in 0...63 {
                    if out.count >= limit { break }
                    let plus = extraBase + step
                    if (bStart...bEnd).contains(plus) { tryEmit(plus) }
                    if step > 0 {
                        let minus = extraBase - step
                        if (bStart...bEnd).contains(minus) { tryEmit(minus) }
                    }
                }
            }
        }

        var rng = seed ?? UInt32.random(in: 1...UInt32.max)
        if rng == 0 { rng = 0x9e37_79b9 }
        @inline(__always)
        func nextRand(_ bound: Int) -> Int {
            rng ^= rng << 13
            rng ^= rng >> 17
            rng ^= rng << 5
            return Int(rng % UInt32(bound))
        }

        let totalAssignable = 64_512
        let stride = 64
        let bucketCount = 1_008
        let phase1 = nextRand(stride)
        let phase2 = (phase1 + 32) & 63
        let phase3 = (phase1 + 16) & 63

        @inline(__always)
        func emitBucketPhase(_ bucketIdx: Int, _ phase: Int) {
            guard out.count < limit else { return }
            let bucketBase = 1024 + bucketIdx * stride
            if isEmitted(bucketBase + phase) { return }
            for d in 0..<stride {
                let cand = bucketBase + ((phase + d) & 63)
                if !isExcluded(cand) && !isEmitted(cand) {
                    tryEmit(cand)
                    return
                }
            }
        }

        if !validBases.isEmpty && out.count < limit {
            for phase in [phase1, phase2] {
                for delta in 1...24 {
                    if out.count >= limit { break }
                    for rawBase in validBases {
                        if out.count >= limit { break }
                        let baseBucket = (rawBase - 1024) >> 6
                        if baseBucket + delta < bucketCount { emitBucketPhase(baseBucket + delta, phase) }
                        if baseBucket - delta >= 0 { emitBucketPhase(baseBucket - delta, phase) }
                    }
                }
            }
        }

        var buckets = Array(0..<bucketCount)
        for phase in [phase1, phase2, phase3] {
            if out.count >= limit || usedCount >= totalAssignable { break }
            for i in 0..<(bucketCount - 1) {
                let j = i + nextRand(bucketCount - i)
                buckets.swapAt(i, j)
            }
            for idx in 0..<bucketCount {
                if out.count >= limit || usedCount >= totalAssignable { break }
                emitBucketPhase(buckets[idx], phase)
            }
        }

        var fallbackPort = 1024
        while out.count < limit && usedCount < totalAssignable {
            var chosen: Int?
            for _ in 0..<64 {
                let cand = 1024 + nextRand(totalAssignable)
                if !isExcluded(cand) && !isEmitted(cand) {
                    chosen = cand
                    break
                }
            }
            if chosen == nil {
                while fallbackPort <= 65_535 && (isExcluded(fallbackPort) || isEmitted(fallbackPort)) {
                    fallbackPort += 1
                }
                if fallbackPort <= 65_535 {
                    chosen = fallbackPort
                    fallbackPort += 1
                }
            }
            guard let picked = chosen else { break }
            tryEmit(picked)
        }
        return out
    }
}

/// Unconnected dual-stack POSIX UDP client (`AF_INET` + `AF_INET6` `IPV6_V6ONLY`) supporting:
/// - Peer-Reflexive (`prflx`) inbound acceptance from any Campus/ISP Symmetric NAT port via `recvfrom`
/// - Same-socket RFC 5389 STUN `srflx` public IP:port discovery + sequential delta classification
/// - Bidirectional CERNET2 / China 5G IPv6 Stateful SPI Firewall pinhole punching
/// - `ORBU kind=5` selective chunk NACK + 30ms reorder buffer + 900ms fast stall detection + `NWPathMonitor` ICE Restart
final class RemoteDesktopUdpClient {
    private static let clientLivenessTimeoutNs: UInt64 = 1_800_000_000
    private static let mediaBlackholeTimeoutNs: UInt64 = 2_200_000_000
    private static let baseNackReorderHoldNs: UInt64 = 35_000_000
    private static let maxHeldFrames: Int = RemoteDesktopUdpReassembler.maxHeldFrames
    private static let fdHeadroomRaised: Bool = {
        var rl = rlimit()
        if Darwin.getrlimit(RLIMIT_NOFILE, &rl) == 0, rl.rlim_cur < 1024 {
            let target: rlim_t = min(rl.rlim_max, 2048)
            if target > rl.rlim_cur {
                rl.rlim_cur = target
                _ = Darwin.setrlimit(RLIMIT_NOFILE, &rl)
            }
        }
        return true
    }()

    private struct UdpEndpoint: Equatable {
        let address: String
        let port: UInt16
        let isIPv6: Bool
        let rawSockaddr: Data
    }

    private let queue = DispatchQueue(label: "com.orbis.remote-desktop.udp", qos: .userInteractive)
    private let reassembler = RemoteDesktopUdpReassembler()
    private var sock4: Int32 = -1
    private var overlaySock4: Int32 = -1
    private var sock6: Int32 = -1
    private var overlaySock6: Int32 = -1
    private var boundPort4: Int = 0
    private var overlayBoundPort4: Int = 0
    private var boundPort6: Int = 0
    private var overlayBoundPort6: Int = 0
    private var readSource4: DispatchSourceRead?
    private var overlayReadSource4: DispatchSourceRead?
    private var readSource6: DispatchSourceRead?
    private var overlayReadSource6: DispatchSourceRead?
    private var ipv4BoundIfIndex: UInt32 = 0
    private var birthdayMode: String = "none"
    private var birthdaySignature: String = ""
    private var exhaustedBirthdaySignature: String = ""
    private var birthdayStartItem: DispatchWorkItem?
    private var birthdayExhaustItem: DispatchWorkItem?
    private var birthdayTimer: DispatchSourceTimer?
    private var birthdayAuxSockets: [(fd: Int32, port: Int, source: DispatchSourceRead)] = []
    private var retainedBirthdaySocket: (fd: Int32, port: Int, source: DispatchSourceRead)?
    private var candidateEndpoints: [UdpEndpoint] = []
    private var initialPrimaryEndpoints: [UdpEndpoint] = []
    private var deferredSpentStunEndpoints: [UdpEndpoint] = []
    private var dualSequentialEasySymActive: Bool = false
    private var predictedEndpoints: [UdpEndpoint] = []
    private var verifiedPeer: UdpEndpoint?
    private var verifiedSockFd: Int32 = -1
    private var candidateGeneration = 0
    private var activeOffer: RemoteDesktopUdpOffer?
    // Owner changes permissions on the same serial queue as selection and keepalives.
    private var hostAllowsV2 = true
    private var explicitNomination: Bool { hostAllowsV2 && activeOffer?.supportsExplicitNomination == true }
    func setHostAllowsV2(_ allowed: Bool) {
        queue.async { [weak self] in self?.hostAllowsV2 = allowed }
    }
    private var symmetricKey: SymmetricKey?
    private var pingTimer: DispatchSourceTimer?
    private var recoveryTimer: DispatchSourceTimer?
    private var pathMonitor: NWPathMonitor?
    private var lastPathSignature: String?
    private var reprobeWorkItem: DispatchWorkItem?
    private var advertisedLocalSignature: String?
    private var pendingStunTx: [String: (serverKey: String, sendOrder: Int)] = [:]
    private var srflxSamples: [(serverKey: String, ip: String, port: Int, sendOrder: Int)] = []
    private var nextStunSendOrder: Int = 0
    private var initialCandidateWaiters: [([RemoteDesktopUdpCandidate], String, Int?) -> Void] = []
    private var detectedNatKind: String = "unknown"
    private var detectedPortDelta: Int?
    private struct QueuedReliableControl {
        let jsonData: Data
        let onAcked: (() -> Void)?
        let onFallback: (() -> Void)?
    }

    private struct InFlightReliableControl {
        let seq: UInt32
        let packet: Data
        let onAcked: (() -> Void)?
        let onFallback: (() -> Void)?
    }

    private var pingCount = 0
    private var nextPingSeq: UInt32 = 1
    private var pingSentAtNs: [UInt32: UInt64] = [:]
    private var nextControlSeq: UInt32 = 1
    private var inFlightReliableControl: InFlightReliableControl?
    private var reliableControlQueue: [QueuedReliableControl] = []
    private var reliableControlCooldownUntilNs: UInt64 = 0
    private var peerActivatedAtNs: UInt64 = 0
    private var lastInboundAtNs: UInt64 = 0
    private var lastMediaInboundAtNs: UInt64 = 0
    private var penalizedPeersUntilNs: [String: UInt64] = [:]
    private var latestRttMs: Int = 35
    private var heldFrames: [(frame: RemoteDesktopMediaFrame, storedAtNs: UInt64)] = []
    private var markedActive = false
    private var stopped = true

    var onMediaFrame: ((RemoteDesktopMediaFrame) -> Void)?
    var onAudioPacket: ((RemoteDesktopAudioPacket) -> Void)?
    var onKcpPacket: ((Data) -> Void)?
    var onActiveChanged: ((Bool) -> Void)?
    var onPeerLanChanged: ((Bool) -> Void)?
    var onRttMs: ((Int) -> Void)?
    var onLocalCandidatesRefreshed: (([RemoteDesktopUdpCandidate], String, Int?, Int) -> Void)?
    var relayUrlProvider: (() -> String?)?
    var isWaitingForKeyframeProvider: (() -> Bool)?
    var livenessTimeoutNs: UInt64 = clientLivenessTimeoutNs
    var steadyKeepaliveTickInterval: Int = 2
    var allowPrivateBirthdayTargetsForTesting: Bool = false
    var stunTargetsOverrideForTesting: [(host: String, port: UInt16)]?
    var birthdayAuxSocketCount: Int = 96
    var birthdayScanMaxProbes: Int = 2_496
    var birthdayOpenerDelayMs: Int = 20
    var birthdayScanDelayMs: Int = 340

    private func currentReorderHoldNs() -> UInt64 {
        let holdMs = min(115, max(35, (latestRttMs * 3) / 2 + 20))
        return max(Self.baseNackReorderHoldNs, UInt64(holdMs) * 1_000_000)
    }

    private func currentNackRetryGapNs() -> UInt64 {
        UInt64(min(100, max(25, latestRttMs))) * 1_000_000
    }

    func hasActiveKeyframeInProgress() -> Bool {
        reassembler.hasActiveKeyframeInProgress()
    }

    func hasStuckIncompleteFrame(thresholdMs: Int) -> Bool {
        let thresholdNs = UInt64(max(50, thresholdMs)) * 1_000_000
        return reassembler.hasStuckIncompleteFrame(thresholdNs: thresholdNs)
    }

    func connect(offer incoming: RemoteDesktopUdpOffer) {
        queue.async { [weak self] in
            guard let self, let offer = reconcileUdpOffer(self.activeOffer, incoming) else { return }
            if !self.stopped, self.activeOffer == offer {
                if !self.markedActive {
                    self.pingCount = 0
                    self.probeAllCandidates(includePredicted: true)
                    self.reconcileBirthdayPunchOnQueue()
                }
                return
            }
            let hadSockets = !self.stopped && (self.sock4 >= 0 || self.sock6 >= 0)
            guard let key = try? RemoteDesktopUdpPacket.symmetricKey(fromBase64URL: offer.sessionKey) else {
                return
            }
            let sameSession = !self.stopped
                && self.activeOffer?.sessionKey == offer.sessionKey
                && self.activeOffer?.token == offer.token
            let preserveActivePeer = sameSession && self.markedActive && self.verifiedPeer != nil

            let advanced = (offer.candidateGeneration ?? 0) > (self.activeOffer?.candidateGeneration ?? 0)
            let checkCandidates = offer.candidateGeneration != nil && (advanced || offer.candidates != self.activeOffer?.candidates)
            if !sameSession || advanced {
                self.exhaustedBirthdaySignature = ""
                self.teardownBirthdayStateOnQueue(keepFd: preserveActivePeer ? self.verifiedSockFd : -1)
            }
            self.activeOffer = offer
            self.symmetricKey = key
            self.stopped = false
            if !preserveActivePeer {
                let wasActive = self.markedActive
                if !sameSession || wasActive {
                    self.exhaustedBirthdaySignature = ""
                }
                self.markedActive = false
                self.pingCount = 0
                self.verifiedPeer = nil
                self.verifiedSockFd = -1
                self.peerActivatedAtNs = 0
                self.lastInboundAtNs = 0
                self.lastMediaInboundAtNs = 0
                self.failAllReliableControlsToFallbackOnQueue(applyCooldown: false)
                self.flushAllHeldFrames()
                self.reassembler.reset()
                if wasActive {
                    self.onActiveChanged?(false)
                }
            }

            if !hadSockets {
                self.bindSocketsOnQueue()
            } else if !sameSession {
                self.advertisedLocalSignature = nil
                self.emitLocalCandidatesIfChanged()
            }
            self.resolveOfferEndpointsOnQueue(offer: offer)
            if !preserveActivePeer || checkCandidates {
                self.probeAllCandidates(includePredicted: true)
            }

            if self.pingTimer == nil {
                self.startPingTimer()
            }
            if self.recoveryTimer == nil {
                self.startRecoveryTimer()
            }
            if self.pathMonitor == nil {
                self.startPathMonitorOnQueue()
            }
        }
    }

    func restartProbing() {
        queue.async { [weak self] in
            self?.rebuildAndReprobeOnQueue()
        }
    }

    func wakeOnForeground() {
        queue.async { [weak self] in
            guard let self, !self.stopped, self.activeOffer != nil else { return }
            self.penalizedPeersUntilNs.removeAll()
            if self.markedActive, let peer = self.verifiedPeer {
                self.sendPing(to: [peer])
            } else {
                self.exhaustedBirthdaySignature = ""
                self.pingCount = 0
                self.probeAllCandidates(includePredicted: true)
                self.reconcileBirthdayPunchOnQueue()
            }
        }
    }

    /// Binds physical + IPv6 UDP sockets ahead of `host.p2p.open`, triggers STUN discovery,
    /// and collects initial local + `srflx` candidates within `maxWaitMs` while reusing the exact
    /// same bound sockets when `connect(offer:)` arrives.
    func prepareInitialCandidates(
        maxWaitMs: Int = 140,
        completion: @escaping ([RemoteDesktopUdpCandidate], String, Int?) -> Void
    ) {
        queue.async { [weak self] in
            guard let self else {
                completion([], "unknown", nil)
                return
            }
            if self.stopped || (self.sock4 < 0 && self.sock6 < 0) {
                self.stopped = false
                self.bindSocketsOnQueue()
            }
            if self.srflxSamples.count >= 2 || self.sock4 < 0 || maxWaitMs <= 0 {
                completion(self.currentMergedCandidatesOnQueue(), self.detectedNatKind, self.detectedPortDelta)
                return
            }
            var completed = false
            let finish: ([RemoteDesktopUdpCandidate], String, Int?) -> Void = { cands, kind, delta in
                guard !completed else { return }
                completed = true
                completion(cands, kind, delta)
            }
            self.initialCandidateWaiters.append(finish)
            self.queue.asyncAfter(deadline: .now() + .milliseconds(maxWaitMs)) { [weak self] in
                guard let self else {
                    finish([], "unknown", nil)
                    return
                }
                guard !self.stopped else {
                    finish([], "unknown", nil)
                    return
                }
                finish(self.currentMergedCandidatesOnQueue(), self.detectedNatKind, self.detectedPortDelta)
            }
        }
    }

    func sendKcpDatagram(_ compoundKcp: Data) {
        queue.async { [weak self] in
            guard let self,
                  !self.stopped,
                  let peer = self.verifiedPeer,
                  let key = self.symmetricKey,
                  let packet = try? RemoteDesktopUdpPacket.encodeKcpDatagram(compoundKcp, key: key) else {
                return
            }
            self.sendRaw(packet, to: peer, isProbing: false)
        }
    }

    func sendMicAudioDatagram(_ orbaPayload: Data, onFallback: @escaping () -> Void) {
        queue.async { [weak self] in
            guard let self,
                  !self.stopped,
                  self.markedActive,
                  let peer = self.verifiedPeer,
                  let offer = self.activeOffer,
                  let key = self.symmetricKey,
                  let packet = try? RemoteDesktopUdpPacket.encodeMicAudioDatagram(
                      token: offer.token,
                      orbaPayload: orbaPayload,
                      key: key
                  ) else {
                onFallback()
                return
            }
            self.sendRaw(packet, to: peer, isProbing: false)
        }
    }

    private func failAllReliableControlsToFallbackOnQueue(applyCooldown: Bool) {
        if applyCooldown {
            reliableControlCooldownUntilNs = DispatchTime.now().uptimeNanoseconds &+ 2_000_000_000
        }
        var fallbacks: [() -> Void] = []
        if let active = inFlightReliableControl {
            inFlightReliableControl = nil
            if let fb = active.onFallback {
                fallbacks.append(fb)
            }
        }
        if !reliableControlQueue.isEmpty {
            let queued = reliableControlQueue
            reliableControlQueue.removeAll()
            for item in queued {
                if let fb = item.onFallback {
                    fallbacks.append(fb)
                }
            }
        }
        for fb in fallbacks {
            fb()
        }
    }

    private func pumpReliableControlQueueOnQueue() {
        guard inFlightReliableControl == nil, !reliableControlQueue.isEmpty else { return }
        let nowNs = DispatchTime.now().uptimeNanoseconds
        guard !stopped,
              markedActive,
              nowNs >= reliableControlCooldownUntilNs,
              let peer = verifiedPeer,
              let offer = activeOffer,
              offer.supportsDirectControl,
              let key = symmetricKey else {
            failAllReliableControlsToFallbackOnQueue(applyCooldown: false)
            return
        }
        let next = reliableControlQueue.removeFirst()
        let seq = nextControlSeq
        nextControlSeq &+= 1
        if nextControlSeq == 0 { nextControlSeq = 1 }
        guard let packet = try? RemoteDesktopUdpPacket.encodeDirectControl(
            token: offer.token,
            controlSeq: seq,
            jsonData: next.jsonData,
            requiresAck: true,
            key: key
        ) else {
            next.onFallback?()
            pumpReliableControlQueueOnQueue()
            return
        }
        inFlightReliableControl = InFlightReliableControl(
            seq: seq,
            packet: packet,
            onAcked: next.onAcked,
            onFallback: next.onFallback
        )
        sendRaw(packet, to: peer, isProbing: false)
        scheduleDirectControlRetry(seq: seq, attempt: 1)
    }

    func sendDirectControl(
        jsonData: Data,
        requiresAck: Bool,
        onAcked: (() -> Void)? = nil,
        onFallback: (() -> Void)? = nil
    ) {
        queue.async { [weak self] in
            guard let self else {
                onFallback?()
                return
            }
            if !requiresAck {
                guard !self.stopped,
                      self.markedActive,
                      let peer = self.verifiedPeer,
                      let offer = self.activeOffer,
                      offer.supportsDirectControl,
                      let key = self.symmetricKey else {
                    onFallback?()
                    return
                }
                let seq = self.nextControlSeq
                self.nextControlSeq &+= 1
                if self.nextControlSeq == 0 { self.nextControlSeq = 1 }
                guard let packet = try? RemoteDesktopUdpPacket.encodeDirectControl(
                    token: offer.token,
                    controlSeq: seq,
                    jsonData: jsonData,
                    requiresAck: false,
                    key: key
                ) else {
                    onFallback?()
                    return
                }
                self.sendRaw(packet, to: peer, isProbing: false)
                return
            }

            let nowNs = DispatchTime.now().uptimeNanoseconds
            if self.inFlightReliableControl == nil && self.reliableControlQueue.isEmpty {
                guard !self.stopped,
                      self.markedActive,
                      nowNs >= self.reliableControlCooldownUntilNs,
                      self.verifiedPeer != nil,
                      let offer = self.activeOffer,
                      offer.supportsDirectControl,
                      self.symmetricKey != nil else {
                    onFallback?()
                    return
                }
            }
            self.reliableControlQueue.append(
                QueuedReliableControl(
                    jsonData: jsonData,
                    onAcked: onAcked,
                    onFallback: onFallback
                )
            )
            self.pumpReliableControlQueueOnQueue()
        }
    }

    private func scheduleDirectControlRetry(
        seq: UInt32,
        attempt: Int
    ) {
        let delayMs: Int = attempt == 1 ? 28 : (attempt == 2 ? 42 : 65)
        queue.asyncAfter(deadline: .now() + .milliseconds(delayMs)) { [weak self] in
            guard let self,
                  !self.stopped,
                  let active = self.inFlightReliableControl,
                  active.seq == seq else {
                return
            }
            guard self.markedActive, let peer = self.verifiedPeer else {
                self.failAllReliableControlsToFallbackOnQueue(applyCooldown: false)
                return
            }
            if attempt <= 2 {
                self.sendRaw(active.packet, to: peer, isProbing: false)
                self.scheduleDirectControlRetry(seq: seq, attempt: attempt + 1)
            } else {
                self.failAllReliableControlsToFallbackOnQueue(applyCooldown: true)
            }
        }
    }

    func stop() {
        queue.async { [weak self] in
            self?.stopOnQueue()
        }
    }

    private static func makeEndpoint(ip: String, port: Int) -> UdpEndpoint? {
        guard (1...65_535).contains(port) else { return nil }
        let port16 = UInt16(port)
        let clean = ip.trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: "%", maxSplits: 1)
            .first
            .map(String.init) ?? ip
        if !clean.contains(":") {
            var sin = sockaddr_in()
            sin.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            sin.sin_family = sa_family_t(AF_INET)
            sin.sin_port = port16.bigEndian
            guard clean.withCString({ inet_pton(AF_INET, $0, &sin.sin_addr) }) == 1 else { return nil }
            let raw = withUnsafeBytes(of: &sin) { Data($0) }
            return UdpEndpoint(address: clean, port: port16, isIPv6: false, rawSockaddr: raw)
        } else {
            var sin6 = sockaddr_in6()
            sin6.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
            sin6.sin6_family = sa_family_t(AF_INET6)
            sin6.sin6_port = port16.bigEndian
            guard clean.withCString({ inet_pton(AF_INET6, $0, &sin6.sin6_addr) }) == 1 else { return nil }
            let raw = withUnsafeBytes(of: &sin6) { Data($0) }
            return UdpEndpoint(address: clean, port: port16, isIPv6: true, rawSockaddr: raw)
        }
    }

    private static func extractEndpoint(from storage: inout sockaddr_storage, length: socklen_t) -> UdpEndpoint? {
        let family = Int32(storage.ss_family)
        guard family == AF_INET || family == AF_INET6 else { return nil }
        var hostBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
        var servBuf = [CChar](repeating: 0, count: Int(NI_MAXSERV))
        let rc = withUnsafePointer(to: &storage) { ptr -> Int32 in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                getnameinfo(
                    sa,
                    length,
                    &hostBuf,
                    socklen_t(hostBuf.count),
                    &servBuf,
                    socklen_t(servBuf.count),
                    NI_NUMERICHOST | NI_NUMERICSERV
                )
            }
        }
        guard rc == 0, let port = UInt16(String(cString: servBuf)), port > 0 else { return nil }
        let rawIp = String(cString: hostBuf)
        let cleanIp = rawIp.split(separator: "%", maxSplits: 1).first.map(String.init) ?? rawIp
        let rawData = withUnsafeBytes(of: &storage) { Data($0.prefix(Int(length))) }
        return UdpEndpoint(address: cleanIp, port: port, isIPv6: family == AF_INET6, rawSockaddr: rawData)
    }

    private static func isTailscaleIpv4(_ ip: String) -> Bool {
        let parts = ip.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 4 else { return false }
        return parts[0] == 100 && (64...127).contains(parts[1])
    }

    private static func isPrivateOrOverlayIpv4(_ ip: String) -> Bool {
        let parts = ip.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 4 else { return false }
        let a = parts[0], b = parts[1]
        if a == 10 { return true }
        if a == 192 && b == 168 { return true }
        if a == 172 && (16...31).contains(b) { return true }
        if a == 100 && (64...127).contains(b) { return true }
        return false
    }

    private struct DarwinPhysicalBindStrategy {
        let ipv4BoundIfIndex: UInt32
        let ipv6BoundIfIndex: UInt32
        let needsOverlaySocket: Bool
        let needsOverlayIpv6Socket: Bool
    }

    /// Queries the Darwin kernel routing table via zero-packet UDPv4 & UDPv6 `connect()` probes:
    /// - When a VPN tunnel (`utun*` from Shadowrocket / Surge / Clash / Sing-box / WireGuard) hijacks
    ///   `0.0.0.0/1` or `2000::/3`, binds `sock4` via `IP_BOUND_IF` and `sock6` via `IPV6_BOUND_IF` (`125`)
    ///   directly to the active physical `en*` / `pdp_ip*` interface while keeping unbound overlay sockets
    ///   for Tailscale / corporate VPN candidates.
    /// - When IPv4-only Wi-Fi (`en0`) lacks Global IPv6 while 5G Cellular (`pdp_ip*`) possesses Global IPv6,
    ///   binds `sock6` via `IPV6_BOUND_IF` to `pdp_ip*` so Global IPv6 hole-punching rescues symmetric Wi-Fi NAT!
    private static func detectPhysicalBindStrategy() -> DarwinPhysicalBindStrategy {
        var defaultRouteIp: String?
        for targetIp in ["223.5.5.5", "1.1.1.1"] {
            let probeFd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
            guard probeFd >= 0 else { continue }
            defer { Darwin.close(probeFd) }
            var dst = sockaddr_in()
            dst.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            dst.sin_family = sa_family_t(AF_INET)
            dst.sin_port = UInt16(53).bigEndian
            guard targetIp.withCString({ inet_pton(AF_INET, $0, &dst.sin_addr) }) == 1 else { continue }
            let connected = withUnsafePointer(to: &dst) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    Darwin.connect(probeFd, sa, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0
                }
            }
            guard connected else { continue }
            var local = sockaddr_in()
            var localLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let gotName = withUnsafeMutablePointer(to: &local) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    getsockname(probeFd, sa, &localLen) == 0
                }
            }
            guard gotName else { continue }
            var hostBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            let gotIp = withUnsafePointer(to: &local) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    getnameinfo(sa, localLen, &hostBuf, socklen_t(hostBuf.count), nil, 0, NI_NUMERICHOST) == 0
                }
            }
            if gotIp {
                let ip = String(cString: hostBuf)
                if !ip.isEmpty && ip != "0.0.0.0" && !ip.hasPrefix("127.") {
                    defaultRouteIp = ip
                    break
                }
            }
        }

        var defaultRouteIp6: String?
        for targetIp6 in ["2400:3200::1", "2606:4700:4700::1111"] {
            let probeFd6 = Darwin.socket(AF_INET6, SOCK_DGRAM, IPPROTO_UDP)
            guard probeFd6 >= 0 else { continue }
            defer { Darwin.close(probeFd6) }
            var dst6 = sockaddr_in6()
            dst6.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
            dst6.sin6_family = sa_family_t(AF_INET6)
            dst6.sin6_port = UInt16(53).bigEndian
            guard targetIp6.withCString({ inet_pton(AF_INET6, $0, &dst6.sin6_addr) }) == 1 else { continue }
            let connected6 = withUnsafePointer(to: &dst6) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    Darwin.connect(probeFd6, sa, socklen_t(MemoryLayout<sockaddr_in6>.size)) == 0
                }
            }
            guard connected6 else { continue }
            var local6 = sockaddr_in6()
            var localLen6 = socklen_t(MemoryLayout<sockaddr_in6>.size)
            let gotName6 = withUnsafeMutablePointer(to: &local6) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    getsockname(probeFd6, sa, &localLen6) == 0
                }
            }
            guard gotName6 else { continue }
            var hostBuf6 = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            let gotIp6 = withUnsafePointer(to: &local6) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    getnameinfo(sa, localLen6, &hostBuf6, socklen_t(hostBuf6.count), nil, 0, NI_NUMERICHOST) == 0
                }
            }
            if gotIp6 {
                let raw6 = String(cString: hostBuf6)
                let ip6 = (raw6.split(separator: "%", maxSplits: 1).first.map(String.init) ?? raw6).lowercased()
                if !ip6.isEmpty && ip6 != "::" && ip6 != "::1" {
                    defaultRouteIp6 = ip6
                    break
                }
            }
        }

        var ifaddrPtr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddrPtr) == 0, let first = ifaddrPtr else {
            return DarwinPhysicalBindStrategy(
                ipv4BoundIfIndex: 0,
                ipv6BoundIfIndex: 0,
                needsOverlaySocket: false,
                needsOverlayIpv6Socket: false
            )
        }
        defer { freeifaddrs(ifaddrPtr) }

        var proxyTunIfNames = Set<String>()
        var scanCursor: UnsafeMutablePointer<ifaddrs>? = first
        while let current = scanCursor {
            let entry = current.pointee
            scanCursor = entry.ifa_next
            let flags = Int32(entry.ifa_flags)
            guard (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0, let addr = entry.ifa_addr else { continue }
            let name = String(cString: entry.ifa_name)
            if isDarwinProxyTunInterfaceNameOnly(name) {
                proxyTunIfNames.insert(name)
                continue
            }
            let fam = Int32(addr.pointee.sa_family)
            guard fam == AF_INET || fam == AF_INET6 else { continue }
            var hostBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(addr, socklen_t(addr.pointee.sa_len), &hostBuf, socklen_t(hostBuf.count), nil, 0, NI_NUMERICHOST) == 0 {
                let rawIp = String(cString: hostBuf)
                let clean = rawIp.split(separator: "%", maxSplits: 1).first.map(String.init) ?? rawIp
                if isDarwinProxyTunAddress(ifName: name, ip: clean) {
                    proxyTunIfNames.insert(name)
                }
            }
        }

        var hasAnyTunnelUp = false
        var hasOverlayIpv6 = false
        var defaultRoute6IsTunnel = false
        var physicalDefaultV4Index: UInt32 = 0
        var physicalDefaultV6Index: UInt32 = 0
        var bestPhysicalV4Rank = Int.max
        var bestPhysicalV4Index: UInt32 = 0
        var bestPhysicalV6Rank = Int.max
        var bestPhysicalV6Index: UInt32 = 0

        var cursor: UnsafeMutablePointer<ifaddrs>? = first
        while let current = cursor {
            let entry = current.pointee
            cursor = entry.ifa_next
            let flags = Int32(entry.ifa_flags)
            guard (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0, let addr = entry.ifa_addr else {
                continue
            }
            let fam = Int32(addr.pointee.sa_family)
            guard fam == AF_INET || fam == AF_INET6 else { continue }
            let name = String(cString: entry.ifa_name)
            if isDarwinVirtualBridgeInterfaceName(name) { continue }
            var hostBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            guard getnameinfo(addr, socklen_t(addr.pointee.sa_len), &hostBuf, socklen_t(hostBuf.count), nil, 0, NI_NUMERICHOST) == 0 else {
                continue
            }
            let rawIp = String(cString: hostBuf)
            let ip = rawIp.split(separator: "%", maxSplits: 1).first.map(String.init) ?? rawIp

            if fam == AF_INET {
                let isTunnel = proxyTunIfNames.contains(name)
                    || isDarwinTunnelInterfaceName(name)
                    || isDarwinProxyTunAddress(ifName: name, ip: ip)
                if isTunnel {
                    hasAnyTunnelUp = true
                    continue
                }
                guard classifyRemoteDesktopUdpIpv4(ip, allowLoopback: false) != nil else { continue }
                let idx = if_nametoindex(entry.ifa_name)
                if ip == defaultRouteIp && idx > 0 {
                    physicalDefaultV4Index = idx
                }
                let rank = name.hasPrefix("en") ? 0 : (name.hasPrefix("pdp_ip") ? 1 : 2)
                if rank < bestPhysicalV4Rank && idx > 0 {
                    bestPhysicalV4Rank = rank
                    bestPhysicalV4Index = idx
                }
            } else if fam == AF_INET6 {
                let lower = ip.lowercased()
                if lower == "::" || lower == "::1"
                    || lower.hasPrefix("fe8") || lower.hasPrefix("fe9")
                    || lower.hasPrefix("fea") || lower.hasPrefix("feb")
                    || lower.hasPrefix("ff") || lower.hasPrefix("::ffff:") {
                    continue
                }
                let isTunnel = proxyTunIfNames.contains(name)
                    || isDarwinTunnelInterfaceName(name)
                    || isDarwinProxyTunAddress(ifName: name, ip: lower)
                if isTunnel {
                    hasAnyTunnelUp = true
                    if lower.hasPrefix("fd7a:115c:a1e0:") {
                        hasOverlayIpv6 = true
                    }
                    if lower == defaultRouteIp6 {
                        defaultRoute6IsTunnel = true
                    }
                    continue
                }
                if lower.hasPrefix("fc") || lower.hasPrefix("fd") || isBogusOrFakeDarwinGlobalIpv6(lower) {
                    continue
                }
                guard lower.hasPrefix("2") || lower.hasPrefix("3") else { continue }
                let idx = if_nametoindex(entry.ifa_name)
                if lower == defaultRouteIp6 && idx > 0 {
                    physicalDefaultV6Index = idx
                }
                let rank = name.hasPrefix("en") ? 0 : (name.hasPrefix("pdp_ip") ? 1 : 2)
                if rank < bestPhysicalV6Rank && idx > 0 {
                    bestPhysicalV6Rank = rank
                    bestPhysicalV6Index = idx
                }
            }
        }

        let v4Bound: UInt32
        let needsOv4: Bool
        let chosenPhysicalV4 = physicalDefaultV4Index > 0 ? physicalDefaultV4Index : bestPhysicalV4Index
        if hasAnyTunnelUp && chosenPhysicalV4 > 0 {
            v4Bound = chosenPhysicalV4
            needsOv4 = true
        } else {
            v4Bound = 0
            needsOv4 = false
        }

        let v6Bound: UInt32
        if bestPhysicalV6Index > 0 {
            if defaultRoute6IsTunnel || (defaultRouteIp6 == nil && hasAnyTunnelUp) || v4Bound > 0 {
                v6Bound = bestPhysicalV6Index
            } else if physicalDefaultV6Index == 0 && physicalDefaultV4Index > 0 && bestPhysicalV6Index != physicalDefaultV4Index {
                v6Bound = bestPhysicalV6Index
            } else {
                v6Bound = 0
            }
        } else {
            v6Bound = 0
        }

        return DarwinPhysicalBindStrategy(
            ipv4BoundIfIndex: v4Bound,
            ipv6BoundIfIndex: v6Bound,
            needsOverlaySocket: needsOv4,
            needsOverlayIpv6Socket: v6Bound > 0 && hasOverlayIpv6
        )
    }

    private static func promoteSocketBuffers(_ fd: Int32) {
        guard fd >= 0 else { return }
        var ttl: Int32 = 64
        _ = setsockopt(fd, IPPROTO_IP, IP_TTL, &ttl, socklen_t(MemoryLayout<Int32>.size))
        var rcvBuf: Int32 = 4 * 1024 * 1024
        var sndBuf: Int32 = 1024 * 1024
        _ = setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &rcvBuf, socklen_t(MemoryLayout<Int32>.size))
        _ = setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &sndBuf, socklen_t(MemoryLayout<Int32>.size))
    }

    private static func setIpv4UnicastTtl(_ fd: Int32, ttl: Int32) {
        guard fd >= 0 else { return }
        var v = max(1, min(255, ttl))
        _ = setsockopt(fd, IPPROTO_IP, IP_TTL, &v, socklen_t(MemoryLayout<Int32>.size))
    }

    private func bindOneSocket(
        isIPv6: Bool,
        boundIfIndex: UInt32 = 0,
        lightweightBuffers: Bool = false
    ) -> (fd: Int32, port: Int, source: DispatchSourceRead)? {
        _ = Self.fdHeadroomRaised
        let fd = Darwin.socket(isIPv6 ? AF_INET6 : AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { return nil }
        let flags = fcntl(fd, F_GETFL, 0)
        _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
        var one: Int32 = 1
        _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
        var rcvBuf: Int32 = lightweightBuffers ? 64 * 1024 : 4 * 1024 * 1024
        var sndBuf: Int32 = lightweightBuffers ? 64 * 1024 : 1024 * 1024
        _ = setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &rcvBuf, socklen_t(MemoryLayout<Int32>.size))
        _ = setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &sndBuf, socklen_t(MemoryLayout<Int32>.size))
        if isIPv6 {
            _ = setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &one, socklen_t(MemoryLayout<Int32>.size))
            if boundIfIndex > 0 {
                var ifIdx = boundIfIndex
                _ = setsockopt(fd, IPPROTO_IPV6, kDarwinIpv6BoundIf, &ifIdx, socklen_t(MemoryLayout<UInt32>.size))
            }
        } else if boundIfIndex > 0 {
            var ifIdx = boundIfIndex
            _ = setsockopt(fd, IPPROTO_IP, IP_BOUND_IF, &ifIdx, socklen_t(MemoryLayout<UInt32>.size))
        }

        let bindOk: Bool
        var assignedPort = 0
        if isIPv6 {
            var sin6 = sockaddr_in6()
            sin6.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
            sin6.sin6_family = sa_family_t(AF_INET6)
            sin6.sin6_port = 0
            bindOk = withUnsafePointer(to: &sin6) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    Darwin.bind(fd, sa, socklen_t(MemoryLayout<sockaddr_in6>.size)) == 0
                }
            }
            if bindOk {
                var out6 = sockaddr_in6()
                var len = socklen_t(MemoryLayout<sockaddr_in6>.size)
                _ = withUnsafeMutablePointer(to: &out6) { ptr in
                    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                        getsockname(fd, sa, &len)
                    }
                }
                assignedPort = Int(UInt16(bigEndian: out6.sin6_port))
            }
        } else {
            var sin = sockaddr_in()
            sin.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            sin.sin_family = sa_family_t(AF_INET)
            sin.sin_port = 0
            sin.sin_addr.s_addr = INADDR_ANY
            bindOk = withUnsafePointer(to: &sin) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    Darwin.bind(fd, sa, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0
                }
            }
            if bindOk {
                var out4 = sockaddr_in()
                var len = socklen_t(MemoryLayout<sockaddr_in>.size)
                _ = withUnsafeMutablePointer(to: &out4) { ptr in
                    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                        getsockname(fd, sa, &len)
                    }
                }
                assignedPort = Int(UInt16(bigEndian: out4.sin_port))
            }
        }

        guard bindOk, assignedPort > 0 else {
            Darwin.close(fd)
            return nil
        }

        let src = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        src.setEventHandler { [weak self] in
            self?.drainReadableSocket(fd: fd)
        }
        src.setCancelHandler {
            Darwin.close(fd)
        }
        src.resume()
        return (fd, assignedPort, src)
    }

    private func bindSocketsOnQueue() {
        teardownSocketsOnQueue()
        pendingStunTx.removeAll()
        srflxSamples.removeAll()
        nextStunSendOrder = 0
        detectedNatKind = "unknown"
        detectedPortDelta = nil

        let strategy = Self.detectPhysicalBindStrategy()
        ipv4BoundIfIndex = strategy.ipv4BoundIfIndex
        if let b4 = bindOneSocket(isIPv6: false, boundIfIndex: strategy.ipv4BoundIfIndex) {
            sock4 = b4.fd
            boundPort4 = b4.port
            readSource4 = b4.source
        } else if strategy.ipv4BoundIfIndex > 0, let fallback4 = bindOneSocket(isIPv6: false, boundIfIndex: 0) {
            ipv4BoundIfIndex = 0
            sock4 = fallback4.fd
            boundPort4 = fallback4.port
            readSource4 = fallback4.source
        }
        if strategy.needsOverlaySocket, let ov4 = bindOneSocket(isIPv6: false, boundIfIndex: 0) {
            overlaySock4 = ov4.fd
            overlayBoundPort4 = ov4.port
            overlayReadSource4 = ov4.source
        }
        if let b6 = bindOneSocket(isIPv6: true, boundIfIndex: strategy.ipv6BoundIfIndex) {
            sock6 = b6.fd
            boundPort6 = b6.port
            readSource6 = b6.source
        } else if strategy.ipv6BoundIfIndex > 0, let fallback6 = bindOneSocket(isIPv6: true, boundIfIndex: 0) {
            sock6 = fallback6.fd
            boundPort6 = fallback6.port
            readSource6 = fallback6.source
        }
        if strategy.needsOverlayIpv6Socket, let ov6 = bindOneSocket(isIPv6: true, boundIfIndex: 0) {
            overlaySock6 = ov6.fd
            overlayBoundPort6 = ov6.port
            overlayReadSource6 = ov6.source
        }

        if sock4 >= 0 || sock6 >= 0 { candidateGeneration += 1 }
        emitLocalCandidatesIfChanged()
        launchStunDiscoveryAsync()
    }

    private func effectiveSrflxSamplesOnQueue() -> [(serverKey: String, ip: String, port: Int, sendOrder: Int)] {
        let ordered = srflxSamples.sorted { $0.sendOrder < $1.sendOrder }
        let tier0 = ordered.filter { $0.serverKey.hasPrefix("t0|") }
        if !tier0.isEmpty {
            let provenWanIps = Set(tier0.map(\.ip))
            return ordered.filter { $0.serverKey.hasPrefix("t0|") || provenWanIps.contains($0.ip) }
        }
        return ordered
    }

    private func currentMergedCandidatesOnQueue() -> [RemoteDesktopUdpCandidate] {
        var merged = discoverLocalRemoteDesktopUdpCandidates(
            port: boundPort4,
            ipv6Port: boundPort6,
            overlayPort: overlayBoundPort4,
            overlayIpv6Port: overlayBoundPort6
        )
        var seen = Set(merged.map { "\($0.family)|\($0.address)|\($0.port)" })
        for sample in effectiveSrflxSamplesOnQueue() {
            let key = "ipv4|\(sample.ip)|\(sample.port)"
            if seen.insert(key).inserted {
                merged.append(RemoteDesktopUdpCandidate(address: sample.ip, port: sample.port, family: "ipv4"))
            }
            if merged.count >= 16 { break }
        }
        return merged
    }

    private func emitLocalCandidatesIfChanged() {
        let merged = currentMergedCandidatesOnQueue()
        guard !merged.isEmpty else { return }
        let sig = merged.map { "\($0.family):\($0.address):\($0.port)" }.joined(separator: ",")
            + "|\(detectedNatKind)|\(detectedPortDelta ?? 0)"
        guard sig != advertisedLocalSignature else { return }
        advertisedLocalSignature = sig
        onLocalCandidatesRefreshed?(merged, detectedNatKind, detectedPortDelta, candidateGeneration)
    }

    private func launchStunDiscoveryAsync() {
        guard sock4 >= 0 else { return }
        let expectedPort4 = boundPort4
        if let overrideTargets = stunTargetsOverrideForTesting, !overrideTargets.isEmpty {
            sendStunTierAsync(targets: overrideTargets, tierTag: "t0", expectedPort4: expectedPort4, allowLoopback: true)
            return
        }
        let activeRelayUrl = relayUrlProvider?()
        let relayTargets = RemoteDesktopStunCodec.relayStunHosts(relayUrl: activeRelayUrl)
        let preferRelayFirst = relayTargets.contains { Self.isPrivateOrOverlayIpv4($0.host) }
        let tier0Targets = preferRelayFirst ? relayTargets : RemoteDesktopStunCodec.chinaStunHosts
        let tier1Targets = preferRelayFirst ? RemoteDesktopStunCodec.chinaStunHosts : relayTargets
        sendStunTierAsync(targets: tier0Targets, tierTag: "t0", expectedPort4: expectedPort4)
        queue.asyncAfter(deadline: .now() + .milliseconds(95)) { [weak self] in
            guard let self, !self.stopped, self.sock4 >= 0, self.boundPort4 == expectedPort4 else { return }
            if self.srflxSamples.filter({ $0.serverKey.hasPrefix("t0|") }).count < 2 {
                self.sendStunTierAsync(targets: tier0Targets, tierTag: "t0", expectedPort4: expectedPort4)
            }
        }
        guard !tier1Targets.isEmpty else { return }
        queue.asyncAfter(deadline: .now() + .milliseconds(160)) { [weak self] in
            guard let self, !self.stopped, self.sock4 >= 0, self.boundPort4 == expectedPort4 else { return }
            if self.srflxSamples.filter({ $0.serverKey.hasPrefix("t0|") }).count < 2 || self.detectedNatKind == "hard_sym" {
                self.sendStunTierAsync(targets: tier1Targets, tierTag: "t1", expectedPort4: expectedPort4)
            }
        }
    }

    private static func resolveNonFakeStunIpv4(host: String, port: UInt16) -> String? {
        if classifyRemoteDesktopUdpIpv4(host, allowLoopback: false) != nil {
            return host
        }
        var hints = addrinfo()
        hints.ai_family = AF_INET
        hints.ai_socktype = SOCK_DGRAM
        var resPtr: UnsafeMutablePointer<addrinfo>?
        if getaddrinfo(host, String(port), &hints, &resPtr) == 0, let first = resPtr {
            defer { freeaddrinfo(resPtr) }
            var hostBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(
                first.pointee.ai_addr,
                first.pointee.ai_addrlen,
                &hostBuf,
                socklen_t(hostBuf.count),
                nil,
                0,
                NI_NUMERICHOST
            ) == 0 {
                let ip = String(cString: hostBuf)
                if classifyRemoteDesktopUdpIpv4(ip, allowLoopback: false) != nil && !ip.hasPrefix("28.") {
                    return ip
                }
            }
        }
        // OS DNS returned a Fake-IP (`198.18.0.0/15` from Shadowrocket / Surge / Clash `utun`);
        // race domestic (`223.5.5.5`) + global (`1.1.1.1`) JSON DoH concurrently over TLS:443
        let encoded = host.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? host
        let dohHosts = ["223.5.5.5", "1.1.1.1", "223.6.6.6"]
        let sem = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var winnerIp: String?
        var remaining = dohHosts.count
        for dohHost in dohHosts {
            let urlStr = ["ht", "tps", ":", "/", "/", dohHost, "/resolve?name=", encoded, "&type=1"].joined()
            guard let url = URL(string: urlStr) else {
                lock.lock()
                remaining -= 1
                let done = (remaining == 0)
                lock.unlock()
                if done { sem.signal() }
                continue
            }
            var req = URLRequest(url: url, timeoutInterval: 1.1)
            req.setValue("application/dns-json", forHTTPHeaderField: "Accept")
            let task = URLSession.shared.dataTask(with: req) { data, resp, _ in
                var found: String?
                if let http = resp as? HTTPURLResponse, http.statusCode == 200,
                   let data,
                   let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let answers = root["Answer"] as? [[String: Any]] {
                    for ans in answers {
                        if (ans["type"] as? Int) == 1,
                           let ip = ans["data"] as? String,
                           classifyRemoteDesktopUdpIpv4(ip, allowLoopback: false) != nil {
                            found = ip
                            break
                        }
                    }
                }
                lock.lock()
                var shouldSignal = false
                if let found, winnerIp == nil {
                    winnerIp = found
                    shouldSignal = true
                }
                remaining -= 1
                if remaining == 0 && winnerIp == nil {
                    shouldSignal = true
                }
                lock.unlock()
                if shouldSignal {
                    sem.signal()
                }
            }
            task.resume()
        }
        _ = sem.wait(timeout: .now() + .milliseconds(1250))
        lock.lock()
        let finalIp = winnerIp
        lock.unlock()
        return finalIp
    }

    private func sendStunTierAsync(
        targets: [(host: String, port: UInt16)],
        tierTag: String,
        expectedPort4: Int,
        allowLoopback: Bool = false
    ) {
        for srv in targets {
            DispatchQueue.global(qos: .utility).async { [weak self] in
                let resolvedIp = allowLoopback && srv.host.hasPrefix("127.")
                    ? srv.host
                    : Self.resolveNonFakeStunIpv4(host: srv.host, port: srv.port)
                guard let ip = resolvedIp,
                      let ep = Self.makeEndpoint(ip: ip, port: Int(srv.port)) else {
                    return
                }
                let serverKey = "\(tierTag)|\(srv.host):\(srv.port)"
                self?.queue.async { [weak self] in
                    guard let self, !self.stopped, self.sock4 >= 0, self.boundPort4 == expectedPort4 else { return }
                    self.nextStunSendOrder += 1
                    let sendOrder = self.nextStunSendOrder
                    let (pkt, txHex) = RemoteDesktopStunCodec.encodeBindingRequest()
                    self.pendingStunTx[txHex] = (serverKey: serverKey, sendOrder: sendOrder)
                    self.sendRaw(pkt, to: ep, preferredFd: self.sock4)
                }
            }
        }
    }

    private func resolveOfferEndpointsOnQueue(offer: RemoteDesktopUdpOffer) {
        let sorted = rankRemoteDesktopUdpCandidates(offer.candidates, allowLoopback: true, maxCount: 16)
        let localIsSequentialEasySym = detectedNatKind == "easy_sym" && (detectedPortDelta ?? 0) != 0
        let remoteIsSequentialEasySym = offer.natKind == "easy_sym"
            && offer.portDelta != nil
            && offer.portDelta != 0
            && abs(offer.portDelta!) <= 64
        var latestPublicPortByIp: [String: Int] = [:]
        if localIsSequentialEasySym {
            for cand in sorted where cand.family == "ipv4" && !cand.address.hasPrefix("127.") && !Self.isPrivateOrOverlayIpv4(cand.address) {
                latestPublicPortByIp[cand.address] = cand.port
            }
        }
        let localPublicIps = Set(srflxSamples.map(\.ip).filter { !$0.hasPrefix("127.") && !Self.isPrivateOrOverlayIpv4($0) })
        let sameWanHairpinRisk = sorted.contains {
            $0.family == "ipv4" && !Self.isPrivateOrOverlayIpv4($0.address) && localPublicIps.contains($0.address)
        }
        dualSequentialEasySymActive = localIsSequentialEasySym && remoteIsSequentialEasySym && !sameWanHairpinRisk
        let localSubnet24Prefixes: Set<String> = Set(
            discoverLocalRemoteDesktopUdpCandidates(
                port: boundPort4,
                ipv6Port: boundPort6,
                overlayPort: overlayBoundPort4,
                overlayIpv6Port: overlayBoundPort6
            )
            .filter { $0.family == "ipv4" && Self.isPrivateOrOverlayIpv4($0.address) }
            .compactMap { cand in
                let p = cand.address.split(separator: ".")
                return p.count == 4 ? "\(p[0]).\(p[1]).\(p[2])." : nil
            }
        )
        initialPrimaryEndpoints.removeAll()
        deferredSpentStunEndpoints.removeAll()
        candidateEndpoints = sorted.compactMap { cand in
            if let latest = latestPublicPortByIp[cand.address], cand.port != latest {
                return nil
            }
            guard let ep = Self.makeEndpoint(ip: cand.address, port: cand.port) else { return nil }
            let sameSubnet24 = cand.address.hasPrefix("127.")
                || localSubnet24Prefixes.contains(where: { cand.address.hasPrefix($0) })
            if dualSequentialEasySymActive && !ep.isIPv6 && !sameSubnet24 {
                deferredSpentStunEndpoints.append(ep)
            } else {
                initialPrimaryEndpoints.append(ep)
            }
            return ep
        }
        predictedEndpoints.removeAll()
        let intranetHairpinBypassCand = sameWanHairpinRisk
            ? sorted.last(where: { $0.family == "ipv4" && !$0.address.hasPrefix("127.") && Self.isPrivateOrOverlayIpv4($0.address) })
            : nil
        let publicBaseCand = intranetHairpinBypassCand
            ?? sorted.last(where: { $0.family == "ipv4" && !Self.isPrivateOrOverlayIpv4($0.address) })
        let fallbackBaseCand = sorted.last(where: { $0.family == "ipv4" })
        if offer.natKind == "easy_sym",
           let delta = offer.portDelta,
           delta != 0,
           abs(delta) <= 64,
           let baseCand = publicBaseCand ?? fallbackBaseCand {
            var seenPorts = Set(candidateEndpoints.filter { !$0.isIPv6 && $0.address == baseCand.address }.map { Int($0.port) })
            for k in 1...16 {
                let p = baseCand.port + delta * k
                if (1024...65_535).contains(p),
                   seenPorts.insert(p).inserted,
                   let ep = Self.makeEndpoint(ip: baseCand.address, port: p) {
                    predictedEndpoints.append(ep)
                }
            }
        } else if detectedNatKind != "hard_sym",
                  let baseCand = publicBaseCand,
                  (intranetHairpinBypassCand != nil
                    || offer.natKind == nil
                    || offer.natKind == "unknown"
                    || offer.natKind == "hard_sym"
                    || (offer.natKind == "easy_sym" && (offer.portDelta ?? 0) == 0)) {
            var seenPorts = Set(candidateEndpoints.filter { !$0.isIPv6 && $0.address == baseCand.address }.map { Int($0.port) })
                for off in [1, 2, 3, 4, 5, 6, -1, -2] {
                let p = baseCand.port + off
                if (1024...65_535).contains(p),
                   seenPorts.insert(p).inserted,
                   let ep = Self.makeEndpoint(ip: baseCand.address, port: p) {
                    predictedEndpoints.append(ep)
                }
            }
        }
        reconcileBirthdayPunchOnQueue()
    }

    private func isEligibleBirthdayTargetIpv4(_ address: String) -> Bool {
        if address.contains(":") { return false }
        if allowPrivateBirthdayTargetsForTesting && address.hasPrefix("127.") {
            return classifyRemoteDesktopUdpIpv4(address, allowLoopback: true) != nil
        }
        guard classifyRemoteDesktopUdpIpv4(address, allowLoopback: false) != nil else { return false }
        return !address.hasPrefix("127.") && !Self.isPrivateOrOverlayIpv4(address)
    }

    private func teardownBirthdayStateOnQueue(keepFd: Int32 = -1) {
        birthdayStartItem?.cancel()
        birthdayStartItem = nil
        birthdayExhaustItem?.cancel()
        birthdayExhaustItem = nil
        birthdayTimer?.cancel()
        birthdayTimer = nil
        birthdayMode = "none"
        birthdaySignature = ""

        let oldAux = birthdayAuxSockets
        birthdayAuxSockets.removeAll()
        for entry in oldAux {
            if keepFd >= 0 && entry.fd == keepFd {
                Self.promoteSocketBuffers(entry.fd)
                if let prev = retainedBirthdaySocket, prev.fd != entry.fd {
                    prev.source.cancel()
                }
                retainedBirthdaySocket = entry
            } else {
                entry.source.cancel()
            }
        }
        if let prev = retainedBirthdaySocket, (keepFd < 0 || prev.fd != keepFd) {
            retainedBirthdaySocket = nil
            prev.source.cancel()
        }
    }

    /// Coordinates Asymmetric Birthday Collision over IPv4 when one peer is `cone` (`EIM`) and the
    /// other is `hard_sym` (`APDM` 5G CGNAT):
    /// - `hard_sym` opens 96 lightweight `IP_BOUND_IF` auxiliary UDP sockets (`4` every `4ms`) toward the
    ///   `cone` peer's fixed `srflx` endpoint, retiring the other 95 FDs immediately upon handshake lock.
    /// - `cone` scans `1024..65535` (PBA-block spiral + Fisher-Yates shuffle) from its single `sock4` at
    ///   400 pps (`4` every `10ms`). Dual `hard_sym x hard_sym` never triggers scanning or auxiliary FDs.
    private func reconcileBirthdayPunchOnQueue() {
        guard !stopped, !markedActive, sock4 >= 0, let offer = activeOffer else {
            if birthdayMode != "none" {
                teardownBirthdayStateOnQueue(keepFd: markedActive ? verifiedSockFd : -1)
            }
            return
        }
        let localKind = detectedNatKind
        let remoteKind = offer.natKind ?? "unknown"
        let ranked = rankRemoteDesktopUdpCandidates(offer.candidates, allowLoopback: true, maxCount: 16)
        let nowNs = DispatchTime.now().uptimeNanoseconds
        let localPublicIps = Set(srflxSamples.map(\.ip).filter { !$0.hasPrefix("127.") && !Self.isPrivateOrOverlayIpv4($0) })
        let remoteHasPrivateIpv4 = ranked.contains { $0.family == "ipv4" && Self.isPrivateOrOverlayIpv4($0.address) }

        let localHasEligiblePublicSrflx = srflxSamples.contains { isEligibleBirthdayTargetIpv4($0.ip) }
        let localEligibleForOpener = localKind == "hard_sym"
            || (localKind == "unknown" && localHasEligiblePublicSrflx)
        let remoteHasFixedPortPerIp = remoteKind == "cone"
            || (remoteKind == "easy_sym" && (offer.portDelta ?? 0) == 0)
        if localEligibleForOpener && remoteHasFixedPortPerIp {
            guard let coneCand = ranked.last(where: {
                $0.family == "ipv4"
                    && (1...65_535).contains($0.port)
                    && isEligibleBirthdayTargetIpv4($0.address)
                    && !(remoteHasPrivateIpv4 && localPublicIps.contains($0.address))
                    && !isPeerPenalized($0.address, nowNs: nowNs)
            }),
            let coneEndpoint = Self.makeEndpoint(ip: coneCand.address, port: coneCand.port) else {
                if birthdayMode != "none" { teardownBirthdayStateOnQueue(keepFd: -1) }
                return
            }
            let sig = birthdayOpenerSignature(coneCand.address, offer.candidates)
            if exhaustedBirthdaySignature == sig { return }
            if birthdayMode == "opener" && birthdaySignature == sig { return }
            exhaustedBirthdaySignature = ""
            teardownBirthdayStateOnQueue(keepFd: -1)
            birthdayMode = "opener"
            birthdaySignature = sig

            let totalAux = max(0, min(256, birthdayAuxSocketCount))
            guard totalAux > 0 else { return }

            let useShortTtl = !allowPrivateBirthdayTargetsForTesting && !coneCand.address.hasPrefix("127.")
            let wave1HoleTtl = RemoteDesktopStunCodec.birthdayOpenerTtl(stage: "wave1", useShortTtl: useShortTtl)
            let wave2HoleTtl = RemoteDesktopStunCodec.birthdayOpenerTtl(stage: "wave2", useShortTtl: useShortTtl)

            let startWork = DispatchWorkItem { [weak self] in
                guard let self,
                      !self.stopped,
                      !self.markedActive,
                      self.birthdayMode == "opener",
                      self.birthdaySignature == sig else {
                    return
                }
                var opened = 0
                var wave2Sent = false
                var refreshTick = 0
                var refreshesDone = 0
                let timer = DispatchSource.makeTimerSource(queue: self.queue)
                timer.schedule(deadline: .now(), repeating: .milliseconds(5))
                timer.setEventHandler { [weak self] in
                    guard let self,
                          !self.stopped,
                          !self.markedActive,
                          self.birthdayMode == "opener",
                          self.birthdaySignature == sig else {
                        self?.birthdayTimer?.cancel()
                        self?.birthdayTimer = nil
                        return
                    }
                    if opened < totalAux {
                        let batch = min(4, totalAux - opened)
                        opened += batch
                        for _ in 0..<batch {
                            let bound = self.bindOneSocket(
                                isIPv6: false,
                                boundIfIndex: self.ipv4BoundIfIndex,
                                lightweightBuffers: true
                            ) ?? (self.ipv4BoundIfIndex > 0
                                ? self.bindOneSocket(isIPv6: false, boundIfIndex: 0, lightweightBuffers: true)
                                : nil)
                            guard let aux = bound else { continue }
                            Self.setIpv4UnicastTtl(aux.fd, ttl: wave1HoleTtl)
                            self.birthdayAuxSockets.append(aux)
                            self.sendPing(to: [coneEndpoint], preferredFd: aux.fd)
                        }
                        return
                    }
                    refreshTick += 1
                    if !wave2Sent && refreshTick >= 36 {
                        wave2Sent = true
                        refreshTick = 0
                        for aux in self.birthdayAuxSockets {
                            Self.setIpv4UnicastTtl(aux.fd, ttl: wave2HoleTtl)
                            self.sendPing(to: [coneEndpoint], preferredFd: aux.fd)
                        }
                        return
                    }
                    if refreshTick >= 320 {
                        refreshTick = 0
                        refreshesDone += 1
                        let passTtl = RemoteDesktopStunCodec.birthdayOpenerTtl(
                            stage: "refresh",
                            refreshPass: refreshesDone,
                            useShortTtl: useShortTtl
                        )
                        for aux in self.birthdayAuxSockets {
                            Self.setIpv4UnicastTtl(aux.fd, ttl: passTtl)
                            self.sendPing(to: [coneEndpoint], preferredFd: aux.fd)
                        }
                        if refreshesDone >= 5 {
                            self.birthdayTimer?.cancel()
                            self.birthdayTimer = nil
                            let reapWork = DispatchWorkItem { [weak self] in
                                guard let self,
                                      !self.stopped,
                                      !self.markedActive,
                                      self.birthdayMode == "opener",
                                      self.birthdaySignature == sig else {
                                    return
                                }
                                self.exhaustedBirthdaySignature = sig
                                self.teardownBirthdayStateOnQueue(keepFd: -1)
                            }
                            self.birthdayExhaustItem = reapWork
                            self.queue.asyncAfter(deadline: .now() + .milliseconds(2500), execute: reapWork)
                        }
                    }
                }
                self.birthdayTimer = timer
                timer.resume()
            }
            birthdayStartItem = startWork
            let baseOpenerDelay = max(0, birthdayOpenerDelayMs)
            let unknownOpenerFloor = birthdayOpenerDelayMs != 20 ? max(baseOpenerDelay, 25) : 220
            let effectiveOpenerDelay = localKind == "hard_sym"
                ? baseOpenerDelay
                : max(baseOpenerDelay, unknownOpenerFloor)
            queue.asyncAfter(deadline: .now() + .milliseconds(effectiveOpenerDelay), execute: startWork)
            return
        }

        let localCanScanFixedPort = localKind == "cone"
            || (localKind == "easy_sym" && (detectedPortDelta ?? 0) == 0)
        let remoteEligibleForScan = remoteKind == "hard_sym" || remoteKind == "unknown"
        if localCanScanFixedPort && remoteEligibleForScan {
            var targets: [(address: String, basePorts: [Int])] = []
            var targetIndexByIp: [String: Int] = [:]
            for cand in ranked.reversed() where cand.family == "ipv4" && (1...65_535).contains(cand.port) {
                if !isEligibleBirthdayTargetIpv4(cand.address) { continue }
                if remoteHasPrivateIpv4 && localPublicIps.contains(cand.address) { continue }
                if isPeerPenalized(cand.address, nowNs: nowNs) { continue }
                if let idx = targetIndexByIp[cand.address] {
                    if !targets[idx].basePorts.contains(cand.port) && targets[idx].basePorts.count < 6 {
                        targets[idx].basePorts.append(cand.port)
                    }
                } else if targets.count < 2 {
                    targetIndexByIp[cand.address] = targets.count
                    targets.append((cand.address, [cand.port]))
                }
            }
            guard !targets.isEmpty else {
                if birthdayMode != "none" { teardownBirthdayStateOnQueue(keepFd: -1) }
                return
            }
            let sig = "scanner|" + targets.map(\.address).joined(separator: ",")
            if birthdayMode == "scanner" && birthdaySignature == sig { return }
            teardownBirthdayStateOnQueue(keepFd: -1)
            birthdayMode = "scanner"
            birthdaySignature = sig

            let totalBudget = max(0, birthdayScanMaxProbes)
            guard totalBudget > 0 else { return }
            var excluded = Set<Int>()
            for ep in candidateEndpoints where !ep.isIPv6 { excluded.insert(Int(ep.port)) }
            for ep in predictedEndpoints where !ep.isIPv6 { excluded.insert(Int(ep.port)) }
            let perTargetLimit = max(1, (totalBudget + targets.count - 1) / targets.count)
            let schedules: [(address: String, ports: [UInt16])] = targets.compactMap { tgt in
                let pts = RemoteDesktopStunCodec.buildBirthdayScanPorts(
                    basePorts: tgt.basePorts,
                    excludedPorts: excluded,
                    maxProbes: perTargetLimit
                )
                return pts.isEmpty ? nil : (tgt.address, pts)
            }
            guard !schedules.isEmpty else { return }

            let startWork = DispatchWorkItem { [weak self] in
                guard let self,
                      !self.stopped,
                      !self.markedActive,
                      self.birthdayMode == "scanner",
                      self.birthdaySignature == sig else {
                    return
                }
                var cursors = [Int](repeating: 0, count: schedules.count)
                var totalSent = 0
                var rrIdx = 0
                let timer = DispatchSource.makeTimerSource(queue: self.queue)
                timer.schedule(deadline: .now(), repeating: .milliseconds(10))
                timer.setEventHandler { [weak self] in
                    guard let self,
                          !self.stopped,
                          !self.markedActive,
                          self.birthdayMode == "scanner",
                          self.birthdaySignature == sig,
                          self.sock4 >= 0 else {
                        self?.birthdayTimer?.cancel()
                        self?.birthdayTimer = nil
                        return
                    }
                    var batchEndpoints: [UdpEndpoint] = []
                    batchEndpoints.reserveCapacity(4)
                    while batchEndpoints.count < 4 && totalSent < totalBudget {
                        var progressed = false
                        for _ in 0..<schedules.count {
                            let idx = rrIdx % schedules.count
                            rrIdx += 1
                            if cursors[idx] < schedules[idx].ports.count {
                                let port = Int(schedules[idx].ports[cursors[idx]])
                                cursors[idx] += 1
                                totalSent += 1
                                if let ep = Self.makeEndpoint(ip: schedules[idx].address, port: port) {
                                    batchEndpoints.append(ep)
                                }
                                progressed = true
                                break
                            }
                        }
                        if !progressed { break }
                    }
                    if !batchEndpoints.isEmpty {
                        self.sendPing(to: batchEndpoints, preferredFd: self.sock4)
                    }
                    let hasMore = totalSent < totalBudget && schedules.indices.contains(where: { cursors[$0] < schedules[$0].ports.count })
                    if !hasMore {
                        self.birthdayTimer?.cancel()
                        self.birthdayTimer = nil
                    }
                }
                self.birthdayTimer = timer
                timer.resume()
            }
            birthdayStartItem = startWork
            let baseScanDelay = max(0, birthdayScanDelayMs)
            let unknownScanFloor = birthdayScanDelayMs != 340 ? max(baseScanDelay, 40) : 460
            let effectiveScanDelay = remoteKind == "hard_sym"
                ? baseScanDelay
                : max(baseScanDelay, unknownScanFloor)
            queue.asyncAfter(deadline: .now() + .milliseconds(effectiveScanDelay), execute: startWork)
            return
        }

        if birthdayMode != "none" {
            teardownBirthdayStateOnQueue(keepFd: -1)
        }
    }

    private func rebuildAndReprobeOnQueue() {
        guard !stopped, let offer = activeOffer else { return }
        if markedActive {
            markedActive = false
            onActiveChanged?(false)
        }
        verifiedPeer = nil
        verifiedSockFd = -1
        failAllReliableControlsToFallbackOnQueue(applyCooldown: false)
        pingCount = 0
        exhaustedBirthdaySignature = ""
        advertisedLocalSignature = nil
        bindSocketsOnQueue()
        resolveOfferEndpointsOnQueue(offer: offer)
        probeAllCandidates(includePredicted: true)
    }

    private func startPathMonitorOnQueue() {
        let monitor = NWPathMonitor()
        lastPathSignature = nil
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self, !self.stopped else { return }
            let ifaceSig = path.availableInterfaces
                .map { "\($0.name):\($0.type)" }
                .sorted()
                .joined(separator: ",")
            let sig = "\(path.status)|\(ifaceSig)"
            if self.lastPathSignature == nil {
                self.lastPathSignature = sig
                return
            }
            guard sig != self.lastPathSignature else { return }
            self.lastPathSignature = sig
            self.reprobeWorkItem?.cancel()
            let item = DispatchWorkItem { [weak self] in
                guard let self, !self.stopped, path.status == .satisfied else { return }
                self.rebuildAndReprobeOnQueue()
            }
            self.reprobeWorkItem = item
            self.queue.asyncAfter(deadline: .now() + .milliseconds(350), execute: item)
        }
        pathMonitor = monitor
        monitor.start(queue: queue)
    }

    private func startRecoveryTimer() {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + .milliseconds(25), repeating: .milliseconds(25))
        timer.setEventHandler { [weak self] in
            guard let self, !self.stopped else { return }
            let nowNs = DispatchTime.now().uptimeNanoseconds
            self.flushExpiredHeldFrames(nowNs: nowNs)
            if self.markedActive, let peer = self.verifiedPeer {
                let missing = self.reassembler.drainPendingNacks(
                    nowNs: nowNs,
                    minRetryGapNs: self.currentNackRetryGapNs(),
                    waitingForKeyframe: self.isWaitingForKeyframeProvider?() ?? false
                )
                if !missing.isEmpty {
                    self.sendNack(to: peer, missing: missing)
                }
            }
        }
        recoveryTimer = timer
        timer.resume()
    }

    private func startPingTimer() {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + .milliseconds(120), repeating: .milliseconds(220))
        timer.setEventHandler { [weak self] in
            guard let self, !self.stopped else { return }
            let nowNs = DispatchTime.now().uptimeNanoseconds
            self.flushExpiredHeldFrames(nowNs: nowNs)

            let totalSilenceStall = self.lastInboundAtNs > 0
                && nowNs > self.lastInboundAtNs
                && (nowNs - self.lastInboundAtNs) >= self.livenessTimeoutNs
            let mediaBlackholeTimeout = max(self.livenessTimeoutNs, Self.mediaBlackholeTimeoutNs)
            let mediaRefNs = self.lastMediaInboundAtNs > 0 ? self.lastMediaInboundAtNs : self.peerActivatedAtNs
            let mediaBlackholeStall = (self.isWaitingForKeyframeProvider?() == true)
                && mediaRefNs > 0
                && nowNs > mediaRefNs
                && (nowNs - mediaRefNs) >= mediaBlackholeTimeout
            if self.markedActive && (totalSilenceStall || mediaBlackholeStall) {
                if mediaBlackholeStall && !totalSilenceStall, let peerAddr = self.verifiedPeer?.address.lowercased() {
                    self.penalizedPeersUntilNs[peerAddr] = nowNs + 15_000_000_000
                }
                self.markedActive = false
                self.verifiedPeer = nil
                self.verifiedSockFd = -1
                self.failAllReliableControlsToFallbackOnQueue(applyCooldown: false)
                self.exhaustedBirthdaySignature = ""
                self.teardownBirthdayStateOnQueue(keepFd: -1)
                self.peerActivatedAtNs = 0
                self.lastMediaInboundAtNs = 0
                self.pingCount = 0
                self.onPeerLanChanged?(false)
                self.onActiveChanged?(false)
                self.reconcileBirthdayPunchOnQueue()
            }

            self.pingCount += 1
            if self.markedActive {
                let keepaliveInterval = max(1, self.steadyKeepaliveTickInterval)
                // A transparent NAT rebind interrupts the downlink but does not change NWPath.
                let silent = nowNs >= self.lastInboundAtNs && nowNs - self.lastInboundAtNs >= 250_000_000
                if (self.pingCount % keepaliveInterval) == 0 || (self.explicitNomination && silent) {
                    if let peer = self.verifiedPeer {
                        self.sendPing(to: [peer])
                    } else {
                        self.probeAllCandidates(includePredicted: false)
                    }
                }
            } else if self.pingCount <= 8 {
                self.probeAllCandidates(includePredicted: self.pingCount <= 2)
            } else if (self.pingCount % 36) == 0 || (self.pingCount % 36) == 1 {
                self.probeAllCandidates(includePredicted: false)
            }
        }
        pingTimer = timer
        timer.resume()
    }

    private func fdsForEndpoint(_ endpoint: UdpEndpoint, isProbing: Bool) -> [Int32] {
        if !isProbing, let peer = verifiedPeer, peer == endpoint, verifiedSockFd >= 0 {
            return [verifiedSockFd]
        }
        if endpoint.isIPv6 {
            let lower6 = endpoint.address.lowercased()
            if overlaySock6 >= 0 {
                if lower6 == "::1" || lower6.hasPrefix("fd7a:115c:a1e0:") {
                    return [overlaySock6]
                }
                if isProbing && (lower6.hasPrefix("fc") || lower6.hasPrefix("fd")) {
                    return sock6 >= 0 ? [sock6, overlaySock6] : [overlaySock6]
                }
            }
            return sock6 >= 0 ? [sock6] : (overlaySock6 >= 0 ? [overlaySock6] : [])
        }
        if overlaySock4 >= 0 {
            if endpoint.address.hasPrefix("127.") {
                return [overlaySock4]
            }
            // Happy-Eyeballs dual-path probe for RFC1918 private AND ambiguous RFC 6598 (`100.64.0.0/10`) addresses:
            // covers physical Wi-Fi / Campus IPoE (`100.64/10`) AND routed VPN tunnels (Tailscale, WireGuard, ZeroTier, Corporate VPN)!
            if isProbing && Self.isPrivateOrOverlayIpv4(endpoint.address) {
                return sock4 >= 0 ? [sock4, overlaySock4] : [overlaySock4]
            }
            if !isProbing && Self.isTailscaleIpv4(endpoint.address) {
                return [overlaySock4]
            }
        }
        return sock4 >= 0 ? [sock4] : []
    }

    private func sendRaw(
        _ packet: Data,
        to endpoint: UdpEndpoint,
        isProbing: Bool = false,
        preferredFd: Int32 = -1
    ) {
        let fds = preferredFd >= 0 ? [preferredFd] : fdsForEndpoint(endpoint, isProbing: isProbing)
        guard !fds.isEmpty else { return }
        for fd in fds {
            _ = packet.withUnsafeBytes { pktBuf in
                endpoint.rawSockaddr.withUnsafeBytes { addrBuf in
                    guard let pktBase = pktBuf.baseAddress,
                          let saBase = addrBuf.baseAddress?.assumingMemoryBound(to: sockaddr.self) else {
                        return -1
                    }
                    return Darwin.sendto(fd, pktBase, packet.count, 0, saBase, socklen_t(endpoint.rawSockaddr.count))
                }
            }
        }
    }

    private func isPeerPenalized(_ address: String, nowNs: UInt64) -> Bool {
        let key = address.lowercased()
        guard let until = penalizedPeersUntilNs[key] else { return false }
        if nowNs >= until {
            penalizedPeersUntilNs.removeValue(forKey: key)
            return false
        }
        return true
    }

    private func probeAllCandidates(includePredicted: Bool) {
        let nowNs = DispatchTime.now().uptimeNanoseconds
        let filterPool: ([UdpEndpoint]) -> [UdpEndpoint] = { pool in
            let unpenalized = pool.filter { !self.isPeerPenalized($0.address, nowNs: nowNs) }
            return unpenalized.isEmpty ? pool : unpenalized
        }
        if includePredicted && !predictedEndpoints.isEmpty && dualSequentialEasySymActive {
            var targets = filterPool(initialPrimaryEndpoints)
            targets.append(contentsOf: predictedEndpoints)
            targets.append(contentsOf: filterPool(deferredSpentStunEndpoints))
            sendPing(to: targets, scanning: true)
            return
        }
        var targets = filterPool(candidateEndpoints)
        if includePredicted && !predictedEndpoints.isEmpty {
            targets.append(contentsOf: predictedEndpoints)
        }
        sendPing(to: targets, scanning: true)
    }

    private func sendPing(to endpoints: [UdpEndpoint], preferredFd: Int32 = -1, scanning: Bool = false) {
        guard !endpoints.isEmpty,
              let offer = activeOffer,
              let key = symmetricKey else { return }
        let seq = nextPingSeq
        nextPingSeq &+= 1
        if nextPingSeq == 0 { nextPingSeq = 1 }
        let nominate = !scanning && explicitNomination && endpoints.count == 1 && endpoints.first == verifiedPeer
            && verifiedSockFd >= 0 && (preferredFd == verifiedSockFd || (preferredFd < 0 && markedActive))
        guard let packet = try? RemoteDesktopUdpPacket.encodePing(
            token: offer.token, key: key, clientSeq: seq, nominate: nominate
        ) else { return }
        let nowNs = DispatchTime.now().uptimeNanoseconds
        pingSentAtNs[seq] = nowNs
        if pingSentAtNs.count > 32 {
            let cutoff = nowNs > 10_000_000_000 ? nowNs - 10_000_000_000 : 0
            pingSentAtNs = pingSentAtNs.filter { $0.value >= cutoff }
        }
        let isProbing = scanning || !markedActive
        for ep in endpoints {
            sendRaw(packet, to: ep, isProbing: isProbing, preferredFd: preferredFd)
        }
    }

    private func sendNack(to fallbackPeer: UdpEndpoint, missing: [RemoteDesktopUdpPacket.ChunkRef]) {
        guard !missing.isEmpty,
              let offer = activeOffer,
              let key = symmetricKey else {
            return
        }
        let targetPeer = verifiedPeer ?? fallbackPeer
        var offset = 0
        while offset < missing.count {
            let end = min(missing.count, offset + RemoteDesktopUdpPacket.maxNackEntries)
            let batch = Array(missing[offset..<end])
            if let packet = try? RemoteDesktopUdpPacket.encodeNack(token: offer.token, key: key, missing: batch) {
                sendRaw(packet, to: targetPeer)
            }
            offset = end
        }
    }

    private func drainReadableSocket(fd: Int32) {
        guard !stopped, fd >= 0 else { return }
        var buf = [UInt8](repeating: 0, count: 2048)
        while !stopped {
            var storage = sockaddr_storage()
            var addrLen = socklen_t(MemoryLayout<sockaddr_storage>.size)
            let n = buf.withUnsafeMutableBytes { rawBuf -> Int in
                guard let base = rawBuf.baseAddress else { return -1 }
                return withUnsafeMutablePointer(to: &storage) { ptr in
                    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                        Darwin.recvfrom(fd, base, rawBuf.count, 0, sa, &addrLen)
                    }
                }
            }
            if n < 20 {
                break
            }
            let data = Data(bytes: buf, count: n)
            guard let sender = Self.extractEndpoint(from: &storage, length: addrLen) else {
                continue
            }
            handleDatagram(data, from: sender, viaFd: fd)
        }
    }

    private func handleDatagram(_ data: Data, from sender: UdpEndpoint, viaFd: Int32) {
        if RemoteDesktopStunCodec.isStunDatagram(data) {
            if let stun = RemoteDesktopStunCodec.decodeBindingResponse(data),
               let pendingMeta = pendingStunTx.removeValue(forKey: stun.txHex) {
                let srvKey = pendingMeta.serverKey
                let prevSample = srflxSamples.first(where: { $0.serverKey == srvKey })
                let effectiveOrder = (prevSample?.ip == stun.address && prevSample?.port == stun.port)
                    ? (prevSample?.sendOrder ?? pendingMeta.sendOrder)
                    : pendingMeta.sendOrder
                srflxSamples.removeAll { $0.serverKey == srvKey }
                srflxSamples.append((srvKey, stun.address, stun.port, effectiveOrder))
                srflxSamples.sort { $0.sendOrder < $1.sendOrder }
                let samplePool = effectiveSrflxSamplesOnQueue()
                let classified = RemoteDesktopStunCodec.classifySamples(
                    samplePool.map { (ip: $0.ip, port: $0.port) },
                    serverKeys: samplePool.map { Optional($0.serverKey) }
                )
                detectedNatKind = classified.natKind
                detectedPortDelta = classified.portDelta
                if let offer = activeOffer {
                    resolveOfferEndpointsOnQueue(offer: offer)
                }
                emitLocalCandidatesIfChanged()
                if srflxSamples.count >= 2 && !initialCandidateWaiters.isEmpty {
                    let waiters = initialCandidateWaiters
                    initialCandidateWaiters.removeAll()
                    let merged = currentMergedCandidatesOnQueue()
                    for w in waiters {
                        w(merged, detectedNatKind, detectedPortDelta)
                    }
                }
            }
            return
        }

        guard let offer = activeOffer, let key = symmetricKey else { return }
        let s = data.startIndex
        guard data.count >= 28,
              data[s] == remoteDesktopUdpMagic[0],
              data[s + 1] == remoteDesktopUdpMagic[1],
              data[s + 2] == remoteDesktopUdpMagic[2],
              data[s + 3] == remoteDesktopUdpMagic[3] else {
            return
        }
        let nowNs = DispatchTime.now().uptimeNanoseconds
        let kind = data[s + 4]
        if kind == RemoteDesktopUdpPacket.pongType || kind == RemoteDesktopUdpPacket.pingType {
            if let decoded = try? RemoteDesktopUdpPacket.decodeHandshakeWithSeq(
                data,
                expectedType: kind,
                key: key,
                expectedToken: offer.token
            ), decoded.token == offer.token {
                if kind == RemoteDesktopUdpPacket.pongType, let seq = decoded.clientSeq, seq > 0, let sentAtNs = pingSentAtNs.removeValue(forKey: seq) {
                    if nowNs >= sentAtNs {
                        let rtt = min(9_999, max(0, Int((nowNs - sentAtNs) / 1_000_000)))
                        latestRttMs = min(500, max(1, rtt))
                        onRttMs?(rtt)
                    }
                }
                let nominatedOrChanged = noteActive(from: sender, viaFd: viaFd, nowNs: nowNs)
                // v2 sent the first nomination inside noteActive, including when a media packet won.
                let alreadyNominated = nominatedOrChanged && explicitNomination
                if !alreadyNominated && (nominatedOrChanged || decoded.clientSeq == 0) {
                    sendPing(to: [sender], preferredFd: viaFd)
                }
            }
            return
        }
        if kind == RemoteDesktopUdpPacket.controlAckType {
            if let decoded = try? RemoteDesktopUdpPacket.decodeHandshakeWithSeq(
                data,
                expectedType: RemoteDesktopUdpPacket.controlAckType,
                key: key,
                expectedToken: offer.token
            ), decoded.token == offer.token, let ackSeq = decoded.clientSeq {
                noteActive(from: sender, viaFd: viaFd, nowNs: nowNs)
                if let active = inFlightReliableControl, active.seq == ackSeq {
                    inFlightReliableControl = nil
                    active.onAcked?()
                    pumpReliableControlQueueOnQueue()
                }
            }
            return
        }
        if kind == RemoteDesktopUdpPacket.audioType {
            if let orbaData = try? RemoteDesktopUdpPacket.decodeAudioDatagram(data, key: key),
               let audioPacket = try? RemoteDesktopAudioPacket.decode(orbaData) {
                lastMediaInboundAtNs = nowNs
                noteActive(from: sender, viaFd: viaFd, nowNs: nowNs, fromMediaPacket: true)
                onAudioPacket?(audioPacket)
            }
            return
        }
        if kind == RemoteDesktopUdpPacket.kcpType {
            if let kcpPayload = try? RemoteDesktopUdpPacket.decodeKcpDatagram(data, key: key) {
                noteActive(from: sender, viaFd: viaFd, nowNs: nowNs, fromMediaPacket: true)
                onKcpPacket?(kcpPayload)
            }
            return
        }
        guard kind == RemoteDesktopUdpPacket.mediaChunkType,
              let chunk = try? RemoteDesktopUdpPacket.decodeMediaChunk(data, key: key) else {
            return
        }
        let assembled = reassembler.ingest(chunk, nowNs: nowNs)
        let provesMtuOrFrame = assembled != nil || data.count > 940
        if provesMtuOrFrame {
            lastMediaInboundAtNs = nowNs
        }
        noteActive(from: sender, viaFd: viaFd, nowNs: nowNs, fromMediaPacket: provesMtuOrFrame)
        let missing = reassembler.drainPendingNacks(
            nowNs: nowNs,
            minRetryGapNs: currentNackRetryGapNs(),
            waitingForKeyframe: isWaitingForKeyframeProvider?() ?? false
        )
        if !missing.isEmpty {
            sendNack(to: sender, missing: missing)
        }
        guard let assembled,
              let mediaFrame = try? RemoteDesktopMediaFrame.decode(assembled.data) else {
            return
        }
        deliverOrderedMediaFrame(mediaFrame, nowNs: nowNs)
    }

    private func deliverOrderedMediaFrame(_ frame: RemoteDesktopMediaFrame, nowNs: UInt64) {
        flushExpiredHeldFrames(nowNs: nowNs)
        if frame.keyframe {
            // Fresh IDR keyframe supersedes all older incomplete and held delta P-frames immediately!
            reassembler.dropOlderThan(frame.seq)
            heldFrames.removeAll { $0.frame.seq <= frame.seq }
            onMediaFrame?(frame)
            while let next = heldFrames.first, !reassembler.hasOlderInFlightFrame(before: next.frame.seq) {
                heldFrames.removeFirst()
                onMediaFrame?(next.frame)
            }
            return
        }
        if reassembler.hasOlderInFlightFrame(before: frame.seq) {
            if heldFrames.count >= Self.maxHeldFrames {
                let evicted = heldFrames.removeFirst()
                onMediaFrame?(evicted.frame)
            }
            heldFrames.append((frame: frame, storedAtNs: nowNs))
            heldFrames.sort { $0.frame.seq < $1.frame.seq }
            return
        }
        while let first = heldFrames.first, first.frame.seq <= frame.seq {
            heldFrames.removeFirst()
            if first.frame.seq < frame.seq {
                onMediaFrame?(first.frame)
            }
        }
        onMediaFrame?(frame)
        while let next = heldFrames.first, !reassembler.hasOlderInFlightFrame(before: next.frame.seq) {
            heldFrames.removeFirst()
            onMediaFrame?(next.frame)
        }
    }

    private func flushExpiredHeldFrames(nowNs: UInt64) {
        guard !heldFrames.isEmpty else { return }
        let holdLimitNs = currentReorderHoldNs()
        while let first = heldFrames.first,
              nowNs < first.storedAtNs || (nowNs - first.storedAtNs) >= holdLimitNs {
            heldFrames.removeFirst()
            onMediaFrame?(first.frame)
        }
    }

    private func flushAllHeldFrames() {
        for entry in heldFrames {
            onMediaFrame?(entry.frame)
        }
        heldFrames.removeAll()
    }

    @discardableResult
    private func noteActive(from sender: UdpEndpoint, viaFd: Int32, nowNs: UInt64, fromMediaPacket: Bool = false) -> Bool {
        if fromMediaPacket {
            penalizedPeersUntilNs.removeValue(forKey: sender.address.lowercased())
        } else if isPeerPenalized(sender.address, nowNs: nowNs) {
            return false
        }
        if let current = verifiedPeer, current != sender || (viaFd >= 0 && verifiedSockFd != viaFd) {
            let remote = remoteDesktopCandidatePriorityRank(sender.address)
            let currentRemote = remoteDesktopCandidatePriorityRank(current.address)
            func localRank(_ fd: Int32) -> Int { fd >= 0 && (fd == overlaySock4 || fd == overlaySock6) ? 3 : 1 }
            let legacyMedia = fromMediaPacket && !explicitNomination && remote == currentRemote
            if !legacyMedia && !decidePathNomination(.probe, ageMs: (nowNs &- lastInboundAtNs) / 1_000_000,
                remoteRank: remote, localRank: localRank(viaFd), currentRemoteRank: currentRemote,
                currentLocalRank: localRank(verifiedSockFd)).accept { return false }
        }
        let sockChanged = viaFd >= 0 && verifiedSockFd >= 0 && verifiedSockFd != viaFd
        let peerChanged = verifiedPeer != sender || sockChanged
        lastInboundAtNs = nowNs
        verifiedPeer = sender
        if viaFd >= 0 {
            verifiedSockFd = viaFd
        }
        if peerChanged && !fromMediaPacket {
            lastMediaInboundAtNs = 0
        }
        let becameActive = !markedActive
        if becameActive || peerChanged {
            peerActivatedAtNs = nowNs
            let keepBirthdayFd: Int32 = (
                viaFd >= 0 &&
                (retainedBirthdaySocket?.fd == viaFd || birthdayAuxSockets.contains(where: { $0.fd == viaFd }))
            ) ? viaFd : -1
            teardownBirthdayStateOnQueue(keepFd: keepBirthdayFd) // Restore normal TTL before the first nomination.
            if explicitNomination { sendPing(to: [sender], preferredFd: viaFd) }
            let viaOverlay = (overlaySock4 >= 0 && viaFd == overlaySock4) || (overlaySock6 >= 0 && viaFd == overlaySock6)
            onPeerLanChanged?(isPhysicalLanUdpPeer(address: sender.address, viaOverlaySocket: viaOverlay))
        }
        if becameActive {
            markedActive = true
            onActiveChanged?(true)
        }
        return becameActive || peerChanged
    }

    private func teardownSocketsOnQueue() {
        exhaustedBirthdaySignature = ""
        teardownBirthdayStateOnQueue(keepFd: -1)
        verifiedPeer = nil
        verifiedSockFd = -1
        peerActivatedAtNs = 0
        penalizedPeersUntilNs.removeAll()
        candidateEndpoints.removeAll()
        initialPrimaryEndpoints.removeAll()
        deferredSpentStunEndpoints.removeAll()
        dualSequentialEasySymActive = false
        predictedEndpoints.removeAll()
        sock4 = -1
        overlaySock4 = -1
        sock6 = -1
        overlaySock6 = -1
        boundPort4 = 0
        overlayBoundPort4 = 0
        boundPort6 = 0
        overlayBoundPort6 = 0
        if let s4 = readSource4 {
            readSource4 = nil
            s4.cancel()
        }
        if let ov4 = overlayReadSource4 {
            overlayReadSource4 = nil
            ov4.cancel()
        }
        if let s6 = readSource6 {
            readSource6 = nil
            s6.cancel()
        }
        if let ov6 = overlayReadSource6 {
            overlayReadSource6 = nil
            ov6.cancel()
        }
        if !initialCandidateWaiters.isEmpty {
            let waiters = initialCandidateWaiters
            initialCandidateWaiters.removeAll()
            for w in waiters {
                w([], "unknown", nil)
            }
        }
        flushAllHeldFrames()
    }

    private func stopOnQueue() {
        let wasActive = markedActive
        stopped = true
        markedActive = false
        activeOffer = nil
        candidateGeneration = 0
        symmetricKey = nil
        lastInboundAtNs = 0
        lastMediaInboundAtNs = 0
        advertisedLocalSignature = nil
        pendingStunTx.removeAll()
        inFlightReliableControl = nil
        reliableControlQueue.removeAll()
        reliableControlCooldownUntilNs = 0
        srflxSamples.removeAll()
        reprobeWorkItem?.cancel()
        reprobeWorkItem = nil
        pathMonitor?.cancel()
        pathMonitor = nil
        lastPathSignature = nil
        pingTimer?.cancel()
        pingTimer = nil
        recoveryTimer?.cancel()
        recoveryTimer = nil
        teardownSocketsOnQueue()
        reassembler.reset()
        if wasActive {
            onActiveChanged?(false)
        }
    }

    deinit {
        birthdayStartItem?.cancel()
        birthdayTimer?.cancel()
        for aux in birthdayAuxSockets {
            aux.source.cancel()
        }
        retainedBirthdaySocket?.source.cancel()
        reprobeWorkItem?.cancel()
        pathMonitor?.cancel()
        pingTimer?.cancel()
        recoveryTimer?.cancel()
        readSource4?.cancel()
        overlayReadSource4?.cancel()
        readSource6?.cancel()
        overlayReadSource6?.cancel()
    }
}

// MARK: - Hardware H.264 + JPEG Decoder

final class RemoteDesktopVideoDecoder {
    struct DecodedDesktopFrame {
        let sessionId: String
        let seq: UInt32
        let codec: RemoteDesktopCodec
        let keyframe: Bool
        let width: Int
        let height: Int
        let scalePercent: Int
        let decodeMs: Double
        let cgImage: CGImage?
        let displaySampleBuffer: CMSampleBuffer?
    }

    struct H264AccessUnit: Equatable {
        let sps: Data?
        let pps: Data?
        let avccData: Data
        let hasIDR: Bool
    }

    struct HevcAccessUnit: Equatable {
        let vps: Data?
        let sps: Data?
        let pps: Data?
        let hvccData: Data
        let hasIDR: Bool
    }

    private let queue = DispatchQueue(label: "com.orbis.remote-desktop.decode", qos: .userInteractive)
    private let stateLock = NSLock()
    private var awaitingKeyframeFlag = true
    private var currentSessionId: String?
    private var lastProcessedSeq: UInt32?
    private var lastDecodedSeq: UInt32?
    private var awaitingKeyframe = true {
        didSet {
            stateLock.lock()
            awaitingKeyframeFlag = awaitingKeyframe
            stateLock.unlock()
        }
    }
    private var activeCodecType: RemoteDesktopCodec?
    private var activeVPS: Data?
    private var activeSPS: Data?
    private var activePPS: Data?
    private var formatDescription: CMVideoFormatDescription?
    private var decompressionSession: VTDecompressionSession?
    private var backgroundSuspended = false
    private var pendingBackgroundKeyframe: (sessionId: String, frame: RemoteDesktopMediaFrame)?
    private var lastDecodedKeyframe: (sessionId: String, sps: Data, pps: Data, frame: RemoteDesktopMediaFrame)?
    private var lastDecodedHevcKeyframe: (sessionId: String, vps: Data, sps: Data, pps: Data, frame: RemoteDesktopMediaFrame)?

    var isAwaitingKeyframe: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return awaitingKeyframeFlag
    }

    var onDecodedFrame: ((DecodedDesktopFrame) -> Void)?
    var onFrameAck: ((_ sessionId: String, _ lastSeq: Int, _ decodeMs: Double, _ requestKeyframe: Bool) -> Void)?

    /// Splits an Annex-B byte stream (`00 00 00 01` or `00 00 01` start codes) into raw NAL units.
    static func splitAnnexBNalus(_ annexB: Data) -> [Data] {
        guard annexB.count >= 4 else { return [] }
        return annexB.withUnsafeBytes { raw -> [Data] in
            guard let bytes = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return [] }
            let count = annexB.count
            var naluRanges: [(start: Int, end: Int)] = []
            var currentNaluStart: Int? = nil
            var i = 0

            while i < count {
                if i + 3 < count && bytes[i] == 0 && bytes[i + 1] == 0 && bytes[i + 2] == 0 && bytes[i + 3] == 1 {
                    if let start = currentNaluStart, i > start {
                        naluRanges.append((start, i))
                    }
                    currentNaluStart = i + 4
                    i += 4
                    continue
                }
                if i + 2 < count && bytes[i] == 0 && bytes[i + 1] == 0 && bytes[i + 2] == 1 {
                    if let start = currentNaluStart, i > start {
                        naluRanges.append((start, i))
                    }
                    currentNaluStart = i + 3
                    i += 3
                    continue
                }
                i += 1
            }
            if let start = currentNaluStart, count > start {
                naluRanges.append((start, count))
            }

            var out: [Data] = []
            out.reserveCapacity(naluRanges.count)
            for range in naluRanges {
                var end = range.end
                while end > range.start && bytes[end - 1] == 0 {
                    // Only strip trailing zero padding between start codes if followed by another NALU;
                    // preserve the final NALU's valid RBSP stop bit bytes.
                    if range.end == count { break }
                    end -= 1
                }
                if end > range.start {
                    out.append(Data(bytes: bytes.advanced(by: range.start), count: end - range.start))
                }
            }
            return out
        }
    }

    /// Extracts SPS (7), PPS (8), and converts VCL slices (1...5) to 4-byte BE length-prefixed AVCC format.
    static func extractH264AccessUnit(_ annexB: Data) -> H264AccessUnit {
        let nalus = splitAnnexBNalus(annexB)
        var sps: Data? = nil
        var pps: Data? = nil
        var hasIDR = false
        var avcc = Data(capacity: annexB.count)

        for nalu in nalus where !nalu.isEmpty {
            let nalType = nalu[nalu.startIndex] & 0x1f
            switch nalType {
            case 7:
                sps = nalu
            case 8:
                pps = nalu
            case 1...5:
                if nalType == 5 { hasIDR = true }
                let len = UInt32(nalu.count)
                avcc.append(UInt8((len >> 24) & 0xff))
                avcc.append(UInt8((len >> 16) & 0xff))
                avcc.append(UInt8((len >> 8) & 0xff))
                avcc.append(UInt8(len & 0xff))
                avcc.append(nalu)
            default:
                break
            }
        }
        return H264AccessUnit(sps: sps, pps: pps, avccData: avcc, hasIDR: hasIDR)
    }

    /// Extracts VPS (32), SPS (33), PPS (34), and converts VCL slices (0...31) to 4-byte BE length-prefixed HVCC format.
    static func extractHevcAccessUnit(_ annexB: Data) -> HevcAccessUnit {
        let nalus = splitAnnexBNalus(annexB)
        var vps: Data? = nil
        var sps: Data? = nil
        var pps: Data? = nil
        var hasIDR = false
        var hvcc = Data(capacity: annexB.count)

        for nalu in nalus where nalu.count >= 2 {
            let nalType = (nalu[nalu.startIndex] >> 1) & 0x3f
            switch nalType {
            case 32:
                vps = nalu
            case 33:
                sps = nalu
            case 34:
                pps = nalu
            case 0...31:
                if (16...21).contains(nalType) { hasIDR = true }
                let len = UInt32(nalu.count)
                hvcc.append(UInt8((len >> 24) & 0xff))
                hvcc.append(UInt8((len >> 16) & 0xff))
                hvcc.append(UInt8((len >> 8) & 0xff))
                hvcc.append(UInt8(len & 0xff))
                hvcc.append(nalu)
            default:
                break
            }
        }
        return HevcAccessUnit(vps: vps, sps: sps, pps: pps, hvccData: hvcc, hasIDR: hasIDR)
    }

    func reset(sessionId: String? = nil) {
        queue.async { [weak self] in
            self?.resetOnQueue(sessionId: sessionId)
        }
    }

    func setBackgroundSuspended(_ suspended: Bool) {
        queue.async { [weak self] in
            guard let self else { return }
            guard self.backgroundSuspended != suspended else { return }
            self.backgroundSuspended = suspended
            if suspended {
                if let session = self.decompressionSession {
                    VTDecompressionSessionInvalidate(session)
                    self.decompressionSession = nil
                }
                self.awaitingKeyframe = true
                self.lastDecodedSeq = nil
                return
            }
            guard let sid = self.currentSessionId else { return }
            if let cached = self.pendingBackgroundKeyframe, cached.sessionId == sid {
                self.pendingBackgroundKeyframe = nil
                let latestSeen = self.lastProcessedSeq
                let hasNewerSeq = (latestSeen ?? 0) > cached.frame.seq
                self.lastProcessedSeq = cached.frame.seq > 0 ? cached.frame.seq - 1 : nil
                self.decodeOnQueue(cached.frame, sessionId: sid, isReplay: true, suppressErrorAck: hasNewerSeq)
                if let latestSeen, hasNewerSeq {
                    self.lastProcessedSeq = max(self.lastProcessedSeq ?? 0, latestSeen)
                    self.lastDecodedSeq = nil
                    self.awaitingKeyframe = true
                    self.onFrameAck?(sid, Int(latestSeen), 0, true)
                }
            } else if let prevHevcKf = self.lastDecodedHevcKeyframe, prevHevcKf.sessionId == sid,
                      (self.lastDecodedKeyframe == nil || prevHevcKf.frame.seq >= (self.lastDecodedKeyframe?.frame.seq ?? 0)) {
                let latestSeen = self.lastProcessedSeq
                let hasNewerSeq = (latestSeen ?? 0) > prevHevcKf.frame.seq
                if self.activeVPS == nil { self.activeVPS = prevHevcKf.vps }
                if self.activeSPS == nil { self.activeSPS = prevHevcKf.sps }
                if self.activePPS == nil { self.activePPS = prevHevcKf.pps }
                self.lastProcessedSeq = prevHevcKf.frame.seq > 0 ? prevHevcKf.frame.seq - 1 : nil
                self.decodeOnQueue(prevHevcKf.frame, sessionId: sid, isReplay: true, suppressErrorAck: hasNewerSeq)
                if let latestSeen, hasNewerSeq {
                    self.lastProcessedSeq = max(self.lastProcessedSeq ?? 0, latestSeen)
                    self.lastDecodedSeq = nil
                    self.awaitingKeyframe = true
                    self.onFrameAck?(sid, Int(latestSeen), 0, true)
                }
            } else if let prevKf = self.lastDecodedKeyframe, prevKf.sessionId == sid {
                let latestSeen = self.lastProcessedSeq
                let hasNewerSeq = (latestSeen ?? 0) > prevKf.frame.seq
                if self.activeSPS == nil { self.activeSPS = prevKf.sps }
                if self.activePPS == nil { self.activePPS = prevKf.pps }
                self.lastProcessedSeq = prevKf.frame.seq > 0 ? prevKf.frame.seq - 1 : nil
                self.decodeOnQueue(prevKf.frame, sessionId: sid, isReplay: true, suppressErrorAck: hasNewerSeq)
                if let latestSeen, hasNewerSeq {
                    self.lastProcessedSeq = max(self.lastProcessedSeq ?? 0, latestSeen)
                    self.lastDecodedSeq = nil
                    self.awaitingKeyframe = true
                    self.onFrameAck?(sid, Int(latestSeen), 0, true)
                }
            } else if let latestSeen = self.lastProcessedSeq {
                self.awaitingKeyframe = true
                self.onFrameAck?(sid, Int(latestSeen), 0, true)
            }
        }
    }

    func enqueue(_ frame: RemoteDesktopMediaFrame, sessionId: String) {
        queue.async { [weak self] in
            self?.decodeOnQueue(frame, sessionId: sessionId)
        }
    }

    private func resetOnQueue(sessionId: String?) {
        currentSessionId = sessionId
        lastProcessedSeq = nil
        lastDecodedSeq = nil
        awaitingKeyframe = true
        activeCodecType = nil
        activeVPS = nil
        activeSPS = nil
        activePPS = nil
        formatDescription = nil
        pendingBackgroundKeyframe = nil
        lastDecodedKeyframe = nil
        lastDecodedHevcKeyframe = nil
        if let session = decompressionSession {
            VTDecompressionSessionInvalidate(session)
            decompressionSession = nil
        }
    }

    private func decodeOnQueue(
        _ frame: RemoteDesktopMediaFrame,
        sessionId: String,
        isReplay: Bool = false,
        suppressErrorAck: Bool = false
    ) {
        if currentSessionId != sessionId {
            resetOnQueue(sessionId: sessionId)
        }

        // Ignore duplicate deliveries (e.g., race between UDP P2P and E2EE fallback).
        if let lastSeq = lastProcessedSeq, frame.seq <= lastSeq, (lastSeq - frame.seq) < 32_768 {
            return
        }

        if backgroundSuspended {
            lastProcessedSeq = frame.seq
            awaitingKeyframe = true
            if frame.codec == .hevc {
                let au = Self.extractHevcAccessUnit(frame.data)
                if let vps = au.vps { activeVPS = vps }
                if let sps = au.sps { activeSPS = sps }
                if let pps = au.pps { activePPS = pps }
                if (frame.keyframe || au.hasIDR), let vps = activeVPS, let sps = activeSPS, let pps = activePPS {
                    pendingBackgroundKeyframe = (sessionId, frame)
                    lastDecodedHevcKeyframe = (sessionId, vps, sps, pps, frame)
                }
            } else if frame.codec == .h264 {
                let au = Self.extractH264AccessUnit(frame.data)
                if let sps = au.sps { activeSPS = sps }
                if let pps = au.pps { activePPS = pps }
                if (frame.keyframe || au.hasIDR), let sps = activeSPS, let pps = activePPS {
                    pendingBackgroundKeyframe = (sessionId, frame)
                    lastDecodedKeyframe = (sessionId, sps, pps, frame)
                }
            }
            onFrameAck?(sessionId, Int(frame.seq), 0, false)
            return
        }

        let startNs = DispatchTime.now().uptimeNanoseconds

        switch frame.codec {
        case .jpeg:
            lastProcessedSeq = frame.seq
            let options: [CFString: Any] = [
                kCGImageSourceShouldCacheImmediately: kCFBooleanTrue as Any,
                kCGImageSourceShouldAllowFloat: kCFBooleanFalse as Any,
            ]
            guard let source = CGImageSourceCreateWithData(frame.data as CFData, nil),
                  let cgImage = CGImageSourceCreateImageAtIndex(source, 0, options as CFDictionary) else {
                if !suppressErrorAck {
                    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                    onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                }
                return
            }
            lastDecodedSeq = frame.seq
            awaitingKeyframe = false
            let decodeMs = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
            let displaySB = Self.makeDisplaySampleBufferFromCGImage(cgImage, timestampMs: frame.timestampMs)
            let out = DecodedDesktopFrame(
                sessionId: sessionId,
                seq: frame.seq,
                codec: .jpeg,
                keyframe: true,
                width: frame.width,
                height: frame.height,
                scalePercent: frame.scalePercent,
                decodeMs: decodeMs,
                cgImage: cgImage,
                displaySampleBuffer: displaySB
            )
            onDecodedFrame?(out)
            if !isReplay {
                onFrameAck?(sessionId, Int(frame.seq), decodeMs, false)
            }

        case .h264:
            let au = Self.extractH264AccessUnit(frame.data)
            let isIDR = frame.keyframe || au.hasIDR

            if !isIDR {
                let hasSequenceGap: Bool
                if let prev = lastDecodedSeq {
                    hasSequenceGap = frame.seq != (prev &+ 1)
                } else {
                    hasSequenceGap = true
                }
                if awaitingKeyframe || hasSequenceGap {
                    lastProcessedSeq = frame.seq
                    awaitingKeyframe = true
                    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                    onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                    return
                }
            }

            lastProcessedSeq = frame.seq

            let nextSPS = au.sps ?? activeSPS
            let nextPPS = au.pps ?? activePPS
            guard let sps = nextSPS, let pps = nextPPS, !au.avccData.isEmpty else {
                awaitingKeyframe = true
                if !suppressErrorAck {
                    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                    onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                }
                return
            }

            if activeCodecType != .h264 || sps != activeSPS || pps != activePPS || formatDescription == nil {
                guard let newDesc = Self.makeH264FormatDescription(sps: sps, pps: pps) else {
                    awaitingKeyframe = true
                    if !suppressErrorAck {
                        let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                        onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                    }
                    return
                }
                activeCodecType = .h264
                activeSPS = sps
                activePPS = pps
                formatDescription = newDesc
                if let existing = decompressionSession,
                   !VTDecompressionSessionCanAcceptFormatDescription(existing, formatDescription: newDesc) {
                    VTDecompressionSessionInvalidate(existing)
                    decompressionSession = nil
                }
            }

            guard let fmt = formatDescription else {
                awaitingKeyframe = true
                if !suppressErrorAck {
                    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                    onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                }
                return
            }

            if decompressionSession == nil {
                decompressionSession = Self.makeDecompressionSession(formatDescription: fmt)
            }

            guard let session = decompressionSession,
                  let sampleBuffer = Self.makeAVCCSampleBuffer(avccData: au.avccData, formatDescription: fmt, timestampMs: frame.timestampMs) else {
                awaitingKeyframe = true
                if !suppressErrorAck {
                    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                    onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                }
                return
            }

            var decodedPixelBuffer: CVPixelBuffer?
            var callbackStatus: OSStatus = noErr
            var infoFlags = VTDecodeInfoFlags()
            let decodeStatus = VTDecompressionSessionDecodeFrame(
                session,
                sampleBuffer: sampleBuffer,
                flags: [._1xRealTimePlayback],
                infoFlagsOut: &infoFlags
            ) { status, _, imageBuffer, _, _ in
                callbackStatus = status
                decodedPixelBuffer = imageBuffer
            }
            if decodeStatus == noErr && decodedPixelBuffer == nil {
                VTDecompressionSessionWaitForAsynchronousFrames(session)
            }

            guard decodeStatus == noErr,
                  callbackStatus == noErr,
                  let pixelBuffer = decodedPixelBuffer else {
                VTDecompressionSessionInvalidate(session)
                decompressionSession = nil
                awaitingKeyframe = true
                if !suppressErrorAck {
                    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                    onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                }
                return
            }

            // Keep H.264 hardware playback zero-copy via AVSampleBufferDisplayLayer;
            // avoid per-frame CPU BGRA VTCreateCGImageFromCVPixelBuffer readback.
            let displaySB = Self.makeDisplaySampleBuffer(pixelBuffer: pixelBuffer, timestampMs: frame.timestampMs)
            awaitingKeyframe = false
            lastDecodedSeq = frame.seq
            if isIDR {
                lastDecodedKeyframe = (sessionId, sps, pps, frame)
            }
            let decodeMs = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0

            let out = DecodedDesktopFrame(
                sessionId: sessionId,
                seq: frame.seq,
                codec: .h264,
                keyframe: isIDR,
                width: frame.width,
                height: frame.height,
                scalePercent: frame.scalePercent,
                decodeMs: decodeMs,
                cgImage: nil,
                displaySampleBuffer: displaySB
            )
            onDecodedFrame?(out)
            if !isReplay {
                onFrameAck?(sessionId, Int(frame.seq), decodeMs, false)
            }

        case .hevc:
            let au = Self.extractHevcAccessUnit(frame.data)
            let isIDR = frame.keyframe || au.hasIDR

            if !isIDR {
                let hasSequenceGap: Bool
                if let prev = lastDecodedSeq {
                    hasSequenceGap = frame.seq != (prev &+ 1)
                } else {
                    hasSequenceGap = true
                }
                if awaitingKeyframe || hasSequenceGap {
                    lastProcessedSeq = frame.seq
                    awaitingKeyframe = true
                    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                    onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                    return
                }
            }

            lastProcessedSeq = frame.seq

            let nextVPS = au.vps ?? activeVPS
            let nextSPS = au.sps ?? activeSPS
            let nextPPS = au.pps ?? activePPS
            guard let vps = nextVPS, let sps = nextSPS, let pps = nextPPS, !au.hvccData.isEmpty else {
                awaitingKeyframe = true
                if !suppressErrorAck {
                    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                    onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                }
                return
            }

            if activeCodecType != .hevc || vps != activeVPS || sps != activeSPS || pps != activePPS || formatDescription == nil {
                guard let newDesc = Self.makeHevcFormatDescription(vps: vps, sps: sps, pps: pps) else {
                    awaitingKeyframe = true
                    if !suppressErrorAck {
                        let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                        onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                    }
                    return
                }
                activeCodecType = .hevc
                activeVPS = vps
                activeSPS = sps
                activePPS = pps
                formatDescription = newDesc
                if let existing = decompressionSession,
                   !VTDecompressionSessionCanAcceptFormatDescription(existing, formatDescription: newDesc) {
                    VTDecompressionSessionInvalidate(existing)
                    decompressionSession = nil
                }
            }

            guard let fmt = formatDescription else {
                awaitingKeyframe = true
                if !suppressErrorAck {
                    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                    onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                }
                return
            }

            if decompressionSession == nil {
                decompressionSession = Self.makeDecompressionSession(formatDescription: fmt)
            }

            guard let session = decompressionSession,
                  let sampleBuffer = Self.makeAVCCSampleBuffer(avccData: au.hvccData, formatDescription: fmt, timestampMs: frame.timestampMs) else {
                awaitingKeyframe = true
                if !suppressErrorAck {
                    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                    onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                }
                return
            }

            var decodedPixelBuffer: CVPixelBuffer?
            var callbackStatus: OSStatus = noErr
            var infoFlags = VTDecodeInfoFlags()
            let decodeStatus = VTDecompressionSessionDecodeFrame(
                session,
                sampleBuffer: sampleBuffer,
                flags: [._1xRealTimePlayback],
                infoFlagsOut: &infoFlags
            ) { status, _, imageBuffer, _, _ in
                callbackStatus = status
                decodedPixelBuffer = imageBuffer
            }
            if decodeStatus == noErr && decodedPixelBuffer == nil {
                VTDecompressionSessionWaitForAsynchronousFrames(session)
            }

            guard decodeStatus == noErr,
                  callbackStatus == noErr,
                  let pixelBuffer = decodedPixelBuffer else {
                VTDecompressionSessionInvalidate(session)
                decompressionSession = nil
                awaitingKeyframe = true
                if !suppressErrorAck {
                    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                    onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                }
                return
            }

            let displaySB = Self.makeDisplaySampleBuffer(pixelBuffer: pixelBuffer, timestampMs: frame.timestampMs)
            awaitingKeyframe = false
            lastDecodedSeq = frame.seq
            if isIDR {
                lastDecodedHevcKeyframe = (sessionId, vps, sps, pps, frame)
            }
            let decodeMs = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0

            let out = DecodedDesktopFrame(
                sessionId: sessionId,
                seq: frame.seq,
                codec: .hevc,
                keyframe: isIDR,
                width: frame.width,
                height: frame.height,
                scalePercent: frame.scalePercent,
                decodeMs: decodeMs,
                cgImage: nil,
                displaySampleBuffer: displaySB
            )
            onDecodedFrame?(out)
            if !isReplay {
                onFrameAck?(sessionId, Int(frame.seq), decodeMs, false)
            }
        }
    }

    private static func makeH264FormatDescription(sps: Data, pps: Data) -> CMVideoFormatDescription? {
        var desc: CMVideoFormatDescription?
        let status: OSStatus = sps.withUnsafeBytes { spsRaw in
            pps.withUnsafeBytes { ppsRaw in
                guard let spsPtr = spsRaw.baseAddress?.assumingMemoryBound(to: UInt8.self),
                      let ppsPtr = ppsRaw.baseAddress?.assumingMemoryBound(to: UInt8.self) else {
                    return kCMFormatDescriptionError_InvalidParameter
                }
                let ptrs: [UnsafePointer<UInt8>] = [spsPtr, ppsPtr]
                let sizes: [Int] = [sps.count, pps.count]
                return ptrs.withUnsafeBufferPointer { ptrBuf in
                    sizes.withUnsafeBufferPointer { sizeBuf in
                        CMVideoFormatDescriptionCreateFromH264ParameterSets(
                            allocator: kCFAllocatorDefault,
                            parameterSetCount: 2,
                            parameterSetPointers: ptrBuf.baseAddress!,
                            parameterSetSizes: sizeBuf.baseAddress!,
                            nalUnitHeaderLength: 4,
                            formatDescriptionOut: &desc
                        )
                    }
                }
            }
        }
        return status == noErr ? desc : nil
    }

    private static func makeHevcFormatDescription(vps: Data, sps: Data, pps: Data) -> CMVideoFormatDescription? {
        var desc: CMVideoFormatDescription?
        let status: OSStatus = vps.withUnsafeBytes { vpsRaw in
            sps.withUnsafeBytes { spsRaw in
                pps.withUnsafeBytes { ppsRaw in
                    guard let vpsPtr = vpsRaw.baseAddress?.assumingMemoryBound(to: UInt8.self),
                          let spsPtr = spsRaw.baseAddress?.assumingMemoryBound(to: UInt8.self),
                          let ppsPtr = ppsRaw.baseAddress?.assumingMemoryBound(to: UInt8.self) else {
                        return kCMFormatDescriptionError_InvalidParameter
                    }
                    let ptrs: [UnsafePointer<UInt8>] = [vpsPtr, spsPtr, ppsPtr]
                    let sizes: [Int] = [vps.count, sps.count, pps.count]
                    return ptrs.withUnsafeBufferPointer { ptrBuf in
                        sizes.withUnsafeBufferPointer { sizeBuf in
                            CMVideoFormatDescriptionCreateFromHEVCParameterSets(
                                allocator: kCFAllocatorDefault,
                                parameterSetCount: 3,
                                parameterSetPointers: ptrBuf.baseAddress!,
                                parameterSetSizes: sizeBuf.baseAddress!,
                                nalUnitHeaderLength: 4,
                                extensions: nil,
                                formatDescriptionOut: &desc
                            )
                        }
                    }
                }
            }
        }
        return status == noErr ? desc : nil
    }

    private static func makeDecompressionSession(formatDescription: CMVideoFormatDescription) -> VTDecompressionSession? {
        let destAttrs: [CFString: Any] = [
            kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
            kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
        ]
        let hwSpec: [CFString: Any] = [
            kVTVideoDecoderSpecification_EnableHardwareAcceleratedVideoDecoder: kCFBooleanTrue as Any,
        ]

        var session: VTDecompressionSession?
        var status = VTDecompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            formatDescription: formatDescription,
            decoderSpecification: hwSpec as CFDictionary,
            imageBufferAttributes: destAttrs as CFDictionary,
            outputCallback: nil,
            decompressionSessionOut: &session
        )
        if status != noErr || session == nil {
            status = VTDecompressionSessionCreate(
                allocator: kCFAllocatorDefault,
                formatDescription: formatDescription,
                decoderSpecification: nil,
                imageBufferAttributes: destAttrs as CFDictionary,
                outputCallback: nil,
                decompressionSessionOut: &session
            )
        }
        guard status == noErr, let session else { return nil }
        VTSessionSetProperty(session, key: kVTDecompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        return session
    }

    static func makeAVCCSampleBuffer(
        avccData: Data,
        formatDescription: CMVideoFormatDescription,
        timestampMs: UInt32
    ) -> CMSampleBuffer? {
        var blockBuffer: CMBlockBuffer?
        let createStatus = CMBlockBufferCreateWithMemoryBlock(
            allocator: kCFAllocatorDefault,
            memoryBlock: nil,
            blockLength: avccData.count,
            blockAllocator: kCFAllocatorDefault,
            customBlockSource: nil,
            offsetToData: 0,
            dataLength: avccData.count,
            flags: 0,
            blockBufferOut: &blockBuffer
        )
        guard createStatus == kCMBlockBufferNoErr, let blockBuffer else { return nil }
        guard CMBlockBufferAssureBlockMemory(blockBuffer) == kCMBlockBufferNoErr else { return nil }

        let copyStatus = avccData.withUnsafeBytes { raw -> OSStatus in
            guard let base = raw.baseAddress else { return kCMBlockBufferBadPointerParameterErr }
            return CMBlockBufferReplaceDataBytes(
                with: base,
                blockBuffer: blockBuffer,
                offsetIntoDestination: 0,
                dataLength: avccData.count
            )
        }
        guard copyStatus == kCMBlockBufferNoErr else { return nil }

        var timing = CMSampleTimingInfo(
            duration: .invalid,
            presentationTimeStamp: CMTime(value: Int64(timestampMs), timescale: 1000),
            decodeTimeStamp: .invalid
        )
        var sampleSize = avccData.count
        var sampleBuffer: CMSampleBuffer?
        let sbStatus = CMSampleBufferCreateReady(
            allocator: kCFAllocatorDefault,
            dataBuffer: blockBuffer,
            formatDescription: formatDescription,
            sampleCount: 1,
            sampleTimingEntryCount: 1,
            sampleTimingArray: &timing,
            sampleSizeEntryCount: 1,
            sampleSizeArray: &sampleSize,
            sampleBufferOut: &sampleBuffer
        )
        guard sbStatus == noErr, let sampleBuffer else { return nil }
        markDisplayImmediately(sampleBuffer)
        return sampleBuffer
    }

    private static func makeDisplaySampleBuffer(pixelBuffer: CVPixelBuffer, timestampMs: UInt32) -> CMSampleBuffer? {
        var formatDesc: CMVideoFormatDescription?
        guard CMVideoFormatDescriptionCreateForImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pixelBuffer,
            formatDescriptionOut: &formatDesc
        ) == noErr, let formatDesc else {
            return nil
        }
        var timing = CMSampleTimingInfo(
            duration: .invalid,
            presentationTimeStamp: CMTime(value: Int64(timestampMs), timescale: 1000),
            decodeTimeStamp: .invalid
        )
        var sampleBuffer: CMSampleBuffer?
        guard CMSampleBufferCreateReadyWithImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pixelBuffer,
            formatDescription: formatDesc,
            sampleTiming: &timing,
            sampleBufferOut: &sampleBuffer
        ) == noErr, let sampleBuffer else {
            return nil
        }
        markDisplayImmediately(sampleBuffer)
        return sampleBuffer
    }

    private static func makeDisplaySampleBufferFromCGImage(_ cgImage: CGImage, timestampMs: UInt32) -> CMSampleBuffer? {
        // Optional helper unused for JPEG CALayer direct display; returns nil so JPEG renders directly via CALayer.contents.
        _ = cgImage
        _ = timestampMs
        return nil
    }

    static func markDisplayImmediately(_ sampleBuffer: CMSampleBuffer) {
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: true),
              CFArrayGetCount(attachments) > 0,
              let rawPtr = CFArrayGetValueAtIndex(attachments, 0) else {
            return
        }
        let dict = Unmanaged<CFMutableDictionary>.fromOpaque(rawPtr).takeUnretainedValue()
        CFDictionarySetValue(
            dict,
            Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
            Unmanaged.passUnretained(kCFBooleanTrue).toOpaque()
        )
    }

    deinit {
        if let session = decompressionSession {
            VTDecompressionSessionInvalidate(session)
        }
    }
}

// MARK: - Low-Latency AVAudioEngine System Audio Player

final class RemoteDesktopAudioPlayer: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.orbis.remote-desktop.audio", qos: .userInteractive)
    private let counterLock = NSLock()
    private var queuedBuffers = 0
    private var enabled = true
    private var mutedForVoiceCapture = false
    private var micPassthroughActive = false
    private var engine: AVAudioEngine?
    private var playerNode: AVAudioPlayerNode?
    private var configuredRate: Int = 0
    private var configuredChannels: Int = 0

    func setMicPassthroughActive(_ active: Bool) {
        queue.async { [weak self] in
            self?.micPassthroughActive = active
        }
    }

    func setEnabled(_ nextEnabled: Bool) {
        queue.async { [weak self] in
            guard let self else { return }
            self.enabled = nextEnabled
            if !nextEnabled {
                self.stopOnQueue()
            }
        }
    }

    func setMutedForVoiceCapture(_ muted: Bool) {
        queue.async { [weak self] in
            guard let self else { return }
            self.mutedForVoiceCapture = muted
            if muted {
                // Stop playback engine during local mic dictation so incoming PC packets
                // neither bleed into the microphone nor reset AVAudioSession to `.playback`.
                self.stopOnQueue()
            }
        }
    }

    func stop() {
        queue.async { [weak self] in
            self?.stopOnQueue()
        }
    }

    func enqueue(_ packet: RemoteDesktopAudioPacket) {
        queue.async { [weak self] in
            self?.playOnQueue(packet)
        }
    }

    private func playOnQueue(_ packet: RemoteDesktopAudioPacket) {
        guard enabled, !mutedForVoiceCapture else { return }

        counterLock.lock()
        let backlog = queuedBuffers
        counterLock.unlock()
        // Cap jitter buffer at 6 packets (~120ms) so audio never drifts behind live video.
        if backlog >= 6 {
            return
        }

        guard let pcm16 = try? packet.decodeInterleavedPcm16(),
              pcm16.count >= packet.sampleFrames * packet.channels else {
            return
        }

        if engine == nil || playerNode == nil || configuredRate != packet.sampleRate || configuredChannels != packet.channels {
            if !configureEngineOnQueue(sampleRate: packet.sampleRate, channels: packet.channels) {
                return
            }
        }

        guard let eng = engine,
              let node = playerNode,
              let format = AVAudioFormat(
                standardFormatWithSampleRate: Double(packet.sampleRate),
                channels: AVAudioChannelCount(packet.channels)
              ),
              let buffer = AVAudioPCMBuffer(
                pcmFormat: format,
                frameCapacity: AVAudioFrameCount(packet.sampleFrames)
              ),
              let channelData = buffer.floatChannelData else {
            return
        }

        buffer.frameLength = AVAudioFrameCount(packet.sampleFrames)
        let invScale: Float = 1.0 / 32768.0
        if packet.channels == 2 {
            let left = channelData[0]
            let right = channelData[1]
            for i in 0..<packet.sampleFrames {
                left[i] = Float(pcm16[i * 2]) * invScale
                right[i] = Float(pcm16[i * 2 + 1]) * invScale
            }
        } else {
            let mono = channelData[0]
            for i in 0..<packet.sampleFrames {
                mono[i] = Float(pcm16[i]) * invScale
            }
        }

        if !eng.isRunning {
            do {
                try eng.start()
            } catch {
                stopOnQueue()
                return
            }
        }
        if !node.isPlaying {
            node.play()
        }

        counterLock.lock()
        queuedBuffers += 1
        counterLock.unlock()

        node.scheduleBuffer(buffer) { [weak self] in
            guard let self else { return }
            self.counterLock.lock()
            self.queuedBuffers = max(0, self.queuedBuffers - 1)
            self.counterLock.unlock()
        }
    }

    private func configureEngineOnQueue(sampleRate: Int, channels: Int) -> Bool {
        stopOnQueue()
        #if canImport(UIKit)
        let audioSession = AVAudioSession.sharedInstance()
        if micPassthroughActive {
            #if compiler(>=6.2)
            let btOption: AVAudioSession.CategoryOptions = .allowBluetoothHFP
            #else
            let btOption: AVAudioSession.CategoryOptions = .allowBluetooth
            #endif
            try? audioSession.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [.defaultToSpeaker, btOption, .allowBluetoothA2DP, .mixWithOthers]
            )
        } else {
            try? audioSession.setCategory(.playback, mode: .default, options: [.mixWithOthers])
        }
        try? audioSession.setPreferredIOBufferDuration(0.01)
        try? audioSession.setActive(true)
        #endif

        guard let format = AVAudioFormat(
            standardFormatWithSampleRate: Double(sampleRate),
            channels: AVAudioChannelCount(channels)
        ) else {
            return false
        }

        let newEngine = AVAudioEngine()
        let newNode = AVAudioPlayerNode()
        newEngine.attach(newNode)
        newEngine.connect(newNode, to: newEngine.mainMixerNode, format: format)
        do {
            try newEngine.start()
            newNode.play()
            engine = newEngine
            playerNode = newNode
            configuredRate = sampleRate
            configuredChannels = channels
            return true
        } catch {
            return false
        }
    }

    private func stopOnQueue() {
        playerNode?.stop()
        engine?.stop()
        playerNode = nil
        engine = nil
        configuredRate = 0
        configuredChannels = 0
        counterLock.lock()
        queuedBuffers = 0
        counterLock.unlock()
    }
}

// MARK: - Low-Latency Phone Virtual Camera Uplink Capturer ("手机摄像头")

final class RemoteDesktopCameraCapturer: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.orbis.remote-desktop.camera", qos: .userInitiated)
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    private var session: AVCaptureSession?
    private var currentFacing: RemoteDesktopCameraFacing = .front
    private var running = false
    private var lastSentNs: UInt64 = 0
    private var onFrame: ((String, Int, Int, Int, RemoteDesktopCameraFacing) -> Void)?
    private var onError: ((String) -> Void)?

    func start(
        facing: RemoteDesktopCameraFacing,
        onFrame: @escaping (String, Int, Int, Int, RemoteDesktopCameraFacing) -> Void,
        onError: @escaping (String) -> Void,
        completion: @escaping (Bool) -> Void
    ) {
        queue.async { [weak self] in
            guard let self else {
                completion(false)
                return
            }
            self.currentFacing = facing
            self.onFrame = onFrame
            self.onError = onError
            let ok = self.configureAndStartOnQueue(facing: facing)
            completion(ok)
        }
    }

    func switchFacing(_ facing: RemoteDesktopCameraFacing) {
        queue.async { [weak self] in
            guard let self, self.running, self.currentFacing != facing else { return }
            self.currentFacing = facing
            _ = self.configureAndStartOnQueue(facing: facing)
        }
    }

    func stop() {
        queue.async { [weak self] in
            guard let self else { return }
            self.running = false
            self.session?.stopRunning()
            self.session = nil
            self.onFrame = nil
            self.onError = nil
        }
    }

    private func configureAndStartOnQueue(facing: RemoteDesktopCameraFacing) -> Bool {
        session?.stopRunning()
        session = nil

        let cap = AVCaptureSession()
        cap.beginConfiguration()
        if cap.canSetSessionPreset(.hd1280x720) {
            cap.sessionPreset = .hd1280x720
        } else if cap.canSetSessionPreset(.medium) {
            cap.sessionPreset = .medium
        }
        let position: AVCaptureDevice.Position = facing == .back ? .back : .front
        guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: position)
            ?? AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              cap.canAddInput(input) else {
            cap.commitConfiguration()
            return false
        }
        cap.addInput(input)

        let output = AVCaptureVideoDataOutput()
        output.videoSettings = [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        ]
        output.alwaysDiscardsLateVideoFrames = true
        output.setSampleBufferDelegate(self, queue: queue)
        guard cap.canAddOutput(output) else {
            cap.commitConfiguration()
            return false
        }
        cap.addOutput(output)
        if let conn = output.connection(with: .video) {
            if #available(iOS 17.0, *) {
                if conn.isVideoRotationAngleSupported(0) {
                    conn.videoRotationAngle = 0
                }
            } else if conn.isVideoOrientationSupported {
                conn.videoOrientation = .landscapeRight
            }
            if facing == .front, conn.isVideoMirroringSupported {
                conn.isVideoMirrored = true
            }
        }
        cap.commitConfiguration()
        cap.startRunning()
        session = cap
        running = true
        lastSentNs = 0
        return true
    }

    func captureOutput(
        _ output: AVCaptureOutput,
        didOutput sampleBuffer: CMSampleBuffer,
        from connection: AVCaptureConnection
    ) {
        guard running, let onFrame else { return }
        let nowNs = DispatchTime.now().uptimeNanoseconds
        if nowNs &- lastSentNs < 66_000_000 { // ~15 fps cap
            return
        }
        lastSentNs = nowNs
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let width = CVPixelBufferGetWidth(pixelBuffer)
        let height = CVPixelBufferGetHeight(pixelBuffer)
        guard width >= 64, height >= 64 else { return }

        let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let jpegData = ciContext.jpegRepresentation(
            of: ciImage,
            colorSpace: colorSpace,
            options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: 0.62]
        ) else {
            return
        }
        let b64 = jpegData.base64EncodedString()
        guard b64.count <= 350_000 else { return }
        onFrame(b64, width, height, 0, currentFacing)
    }
}

// MARK: - Low-Latency 48kHz Mono IMA ADPCM Uplink Microphone Capturer ("手机作为电脑麦克风")

final class RemoteDesktopMicCapturer: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.orbis.remote-desktop.mic", qos: .userInteractive)
    private var engine: AVAudioEngine?
    private var desiredEnabled = false
    private var pausedForDictation = false
    private var generation: UInt64 = 0
    private var onOrbaPacket: ((Data) -> Void)?
    private var onLevelChanged: ((Double) -> Void)?
    private var onError: ((String) -> Void)?

    func start(
        onOrbaPacket: @escaping (Data) -> Void,
        onLevelChanged: @escaping (Double) -> Void,
        onError: @escaping (String) -> Void,
        completion: @escaping (Bool) -> Void
    ) {
        queue.async { [weak self] in
            guard let self else {
                completion(false)
                return
            }
            self.onOrbaPacket = onOrbaPacket
            self.onLevelChanged = onLevelChanged
            self.onError = onError
            self.desiredEnabled = true
            if self.pausedForDictation {
                completion(true)
                return
            }
            let ok = self.startEngineOnQueue()
            if !ok {
                self.desiredEnabled = false
            }
            completion(ok)
        }
    }

    func setPausedForDictation(_ paused: Bool) {
        queue.async { [weak self] in
            guard let self, self.pausedForDictation != paused else { return }
            self.pausedForDictation = paused
            if paused {
                self.stopEngineOnQueue()
                self.onLevelChanged?(0)
            } else if self.desiredEnabled {
                _ = self.startEngineOnQueue()
            }
        }
    }

    func stop() {
        queue.async { [weak self] in
            guard let self else { return }
            self.desiredEnabled = false
            self.stopEngineOnQueue()
            self.onLevelChanged?(0)
        }
    }

    private func stopEngineOnQueue() {
        generation &+= 1
        if let eng = engine {
            eng.inputNode.removeTap(onBus: 0)
            eng.stop()
        }
        engine = nil
    }

    private func startEngineOnQueue() -> Bool {
        stopEngineOnQueue()
        #if canImport(UIKit)
        let audioSession = AVAudioSession.sharedInstance()
        do {
            #if compiler(>=6.2)
            let btOption: AVAudioSession.CategoryOptions = .allowBluetoothHFP
            #else
            let btOption: AVAudioSession.CategoryOptions = .allowBluetooth
            #endif
            try audioSession.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [.defaultToSpeaker, btOption, .allowBluetoothA2DP, .mixWithOthers]
            )
            try? audioSession.setPreferredSampleRate(48_000)
            try? audioSession.setPreferredIOBufferDuration(0.02)
            try audioSession.setActive(true)
        } catch {
            return false
        }
        #endif

        let newEngine = AVAudioEngine()
        let inputNode = newEngine.inputNode
        let hwFormat = inputNode.outputFormat(forBus: 0)
        let srcRate = hwFormat.sampleRate
        let srcChannels = Int(hwFormat.channelCount)
        guard srcRate >= 8_000, srcChannels >= 1 else {
            return false
        }

        let targetRate = 48_000
        let frameSamples = 960 // 20ms @ 48kHz
        let stepRatio = srcRate / Double(targetRate)
        let activeGen = generation
        let packetHandler = onOrbaPacket
        let levelHandler = onLevelChanged

        var accum = [Int16](repeating: 0, count: frameSamples)
        var accumCount = 0
        var srcCursor = 0.0
        var adpcmState = RemoteDesktopImaAdpcm.MonoState()
        var seq: UInt16 = 0
        let t0Ns = DispatchTime.now().uptimeNanoseconds
        var lastLevelNs: UInt64 = 0
        var lastReportedLevel = 0.0

        inputNode.installTap(onBus: 0, bufferSize: 1024, format: hwFormat) { [weak self] buffer, _ in
            guard let self, self.generation == activeGen else { return }
            let nFrames = Int(buffer.frameLength)
            guard nFrames > 0, let floatData = buffer.floatChannelData else { return }
            let ch0 = floatData[0]

            while Int(srcCursor) < nFrames {
                let idx0 = Int(srcCursor)
                let idx1 = min(nFrames - 1, idx0 + 1)
                let frac = Float(srcCursor - Double(idx0))
                var sample = ch0[idx0] * (1.0 - frac) + ch0[idx1] * frac
                if srcChannels >= 2 {
                    let ch1 = floatData[1]
                    let s1 = ch1[idx0] * (1.0 - frac) + ch1[idx1] * frac
                    sample = 0.5 * (sample + s1)
                }
                let clamped = max(-1.0, min(1.0, sample))
                accum[accumCount] = Int16(max(-32768, min(32767, Int((clamped * 32767.0).rounded()))))
                accumCount += 1
                srcCursor += stepRatio

                if accumCount == frameSamples {
                    var peakAbs = 0
                    for k in 0..<frameSamples {
                        let v = abs(Int(accum[k]))
                        if v > peakAbs { peakAbs = v }
                    }
                    let nowNs = DispatchTime.now().uptimeNanoseconds
                    if nowNs - lastLevelNs >= 65_000_000 {
                        let norm = min(1.0, max(0.0, Double(peakAbs) / 18_000.0))
                        if abs(norm - lastReportedLevel) >= 0.025 || (norm == 0 && lastReportedLevel != 0) {
                            lastReportedLevel = norm
                            lastLevelNs = nowNs
                            levelHandler?(norm)
                        }
                    }

                    let adpcmData = accum.withUnsafeBufferPointer { ptr in
                        RemoteDesktopImaAdpcm.encodeMono(ptr, state: &adpcmState)
                    }
                    let elapsedMs = UInt32(((nowNs &- t0Ns) / 1_000_000) & 0xffff_ffff)
                    if let orbaData = try? RemoteDesktopAudioPacket(
                        codec: .adpcmIma,
                        channels: 1,
                        sampleRate: targetRate,
                        sampleFrames: frameSamples,
                        seq: seq,
                        timestampMs: elapsedMs,
                        data: adpcmData
                    ).encode() {
                        packetHandler?(orbaData)
                    }
                    seq &+= 1
                    accumCount = 0
                }
            }
            srcCursor = max(0.0, srcCursor - Double(nFrames))
        }

        do {
            try newEngine.start()
            engine = newEngine
            return true
        } catch {
            inputNode.removeTap(onBus: 0)
            return false
        }
    }
}

// MARK: - MainActor Remote Desktop Session Controller

final class RemoteDesktopStatsTracker {
    private let lock = NSLock()
    private var windowStartMs: Int64?
    private var lastFrameAtMs: Int64?
    private var frameCount: Int = 0
    private var currentFps: Int?
    private var currentRttMs: Int?

    static func defaultNowMs() -> Int64 {
        Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000)
    }

    func recordFrame(atMs: Int64 = defaultNowMs()) -> Int? {
        lock.lock()
        defer { lock.unlock() }
        lastFrameAtMs = atMs
        guard let start = windowStartMs, atMs >= start else {
            windowStartMs = atMs
            frameCount = 1
            return currentFps
        }
        frameCount += 1
        let elapsed = atMs - start
        if elapsed >= 1_000 {
            let measured = max(1, min(240, Int(((Double(frameCount) * 1_000.0) / Double(elapsed)).rounded())))
            currentFps = measured
            windowStartMs = atMs
            frameCount = 0
            return measured
        }
        if currentFps == nil && elapsed >= 400 && frameCount >= 2 {
            let early = max(1, min(240, Int(((Double(frameCount) * 1_000.0) / Double(elapsed)).rounded())))
            currentFps = early
            return early
        }
        return nil
    }

    func sampleIdleFps(atMs: Int64 = defaultNowMs()) -> Int? {
        lock.lock()
        defer { lock.unlock() }
        guard let last = lastFrameAtMs else { return nil }
        if atMs - last >= 2_000 && currentFps != 0 {
            currentFps = 0
            windowStartMs = nil
            frameCount = 0
            return 0
        }
        return nil
    }

    func recordRttMs(_ sampleMs: Int) -> Int {
        lock.lock()
        defer { lock.unlock() }
        let clamped = max(0, min(9_999, sampleMs))
        let next: Int
        if let prev = currentRttMs, abs(clamped - prev) <= 30 {
            next = (prev * 3 + clamped + 2) / 4
        } else {
            next = clamped
        }
        currentRttMs = next
        return next
    }

    func reset() {
        lock.lock()
        defer { lock.unlock() }
        windowStartMs = nil
        lastFrameAtMs = nil
        frameCount = 0
        currentFps = nil
        currentRttMs = nil
    }
}

func formatRemoteDesktopTelemetryLabel(
    width: Int,
    height: Int,
    fps: Int?,
    rttMs: Int?,
    targetFps: Int? = nil,
    routeLabel: String? = nil
) -> String? {
    var parts: [String] = []
    if let routeLabel, !routeLabel.isEmpty {
        parts.append(routeLabel)
    }
    if width > 0 && height > 0 {
        parts.append("\(width)×\(height)")
    }
    if let targetFps, targetFps > 0 {
        if let fps {
            parts.append("\(fps)/\(targetFps) fps")
        } else {
            parts.append("--/\(targetFps) fps")
        }
    } else if let fps {
        parts.append("\(fps) fps")
    }
    if let rttMs {
        parts.append("\(rttMs) ms")
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
}

/// Coalesces outbound `host.desktop.frame.ack` messages on `ctl` (`60/sec -> ~15/sec`) while
/// sending the first ACK of a session and `requestKeyframe = true` (throttled 180ms) immediately.
@MainActor
final class RemoteDesktopAckCoalescer {
    static let coalesceFrames = 4
    static let coalesceMaxMs: Int64 = 50
    static let pliMinIntervalMs: Int64 = 180

    private let nowMs: () -> Int64
    private let onEmitAck: (_ sessionId: String, _ lastSeq: Int, _ decodeMs: Double, _ requestKeyframe: Bool) -> Void

    private var lastAckSessionId: String?
    private var lastSentAtMs: Int64 = Int64.min / 2
    private var lastPliAtMs: Int64 = Int64.min / 2
    private var framesSinceLastAck = 0
    private var pendingSessionId: String?
    private var pendingSeq: Int = -1
    private var pendingMaxDecodeMs: Double = 0
    private var flushTask: Task<Void, Never>?

    init(
        nowMs: @escaping () -> Int64 = { Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000) },
        onEmitAck: @escaping (_ sessionId: String, _ lastSeq: Int, _ decodeMs: Double, _ requestKeyframe: Bool) -> Void
    ) {
        self.nowMs = nowMs
        self.onEmitAck = onEmitAck
    }

    func onFrameDecoded(sessionId: String, seq: Int, decodeMs: Double, requestKeyframe: Bool) {
        let now = nowMs()
        if let lastSid = lastAckSessionId, lastSid != sessionId {
            reset()
        }
        if requestKeyframe {
            if lastAckSessionId != sessionId || (now - lastPliAtMs) >= Self.pliMinIntervalMs {
                flushTask?.cancel()
                flushTask = nil
                pendingSessionId = nil
                framesSinceLastAck = 0
                lastAckSessionId = sessionId
                lastSentAtMs = now
                lastPliAtMs = now
                onEmitAck(sessionId, seq, decodeMs, true)
            }
            return
        }

        framesSinceLastAck += 1
        let peakDecode = pendingSessionId == sessionId ? max(pendingMaxDecodeMs, decodeMs) : decodeMs
        let isFirstOfSession = lastAckSessionId != sessionId
        if isFirstOfSession || framesSinceLastAck >= Self.coalesceFrames || (now - lastSentAtMs) >= Self.coalesceMaxMs {
            flushTask?.cancel()
            flushTask = nil
            pendingSessionId = nil
            pendingMaxDecodeMs = 0
            framesSinceLastAck = 0
            lastAckSessionId = sessionId
            lastSentAtMs = now
            onEmitAck(sessionId, seq, peakDecode, false)
        } else {
            pendingSessionId = sessionId
            pendingSeq = max(pendingSeq, seq)
            pendingMaxDecodeMs = peakDecode
            if flushTask == nil {
                let waitMs = max(10, min(Self.coalesceMaxMs, Self.coalesceMaxMs - (now - lastSentAtMs)))
                flushTask = Task { [weak self] in
                    try? await Task.sleep(for: .milliseconds(waitMs))
                    guard !Task.isCancelled else { return }
                    self?.flushPending()
                }
            }
        }
    }

    func flushPending() {
        flushTask?.cancel()
        flushTask = nil
        guard let sid = pendingSessionId else { return }
        let seq = pendingSeq
        let dec = pendingMaxDecodeMs
        pendingSessionId = nil
        pendingMaxDecodeMs = 0
        framesSinceLastAck = 0
        lastAckSessionId = sid
        lastSentAtMs = nowMs()
        onEmitAck(sid, seq, dec, false)
    }

    func reset() {
        flushTask?.cancel()
        flushTask = nil
        lastAckSessionId = nil
        lastSentAtMs = Int64.min / 2
        lastPliAtMs = Int64.min / 2
        framesSinceLastAck = 0
        pendingSessionId = nil
        pendingSeq = -1
        pendingMaxDecodeMs = 0
    }
}

@MainActor
final class RemoteDesktopController: ObservableObject {
    @Published private(set) var stateSnapshot: HostDesktopStateSnapshot?
    @Published private(set) var activeSessionId: String?
    @Published private(set) var selectedDisplayId: String?
    @Published private(set) var isStarting = false
    @Published private(set) var isStreaming = false
    @Published private(set) var controlEnabled = true
    @Published private(set) var userRequestedViewOnly = false
    @Published private(set) var audioEnabled = true
    @Published private(set) var micEnabled = false
    @Published private(set) var micLevel: Double = 0
    @Published private(set) var cameraEnabled = false
    @Published private(set) var cameraFacing: RemoteDesktopCameraFacing = .front
    @Published private(set) var clipboardSyncEnabled = true
    @Published private(set) var dragLocked = false
    @Published private(set) var mouseSwitchState = StageMouseSwitchState()
    @Published private(set) var quality: RemoteDesktopQualityPreset = .auto
    @Published private(set) var selectedMaxDimension: Int?
    @Published private(set) var selectedMaxFps: Int?
    @Published private(set) var pointerMode: RemoteDesktopPointerMode = .trackpad
    @Published private(set) var stickyModifiers = RemoteDesktopStickyModifiers()
    @Published private(set) var cursorState: RemoteDesktopCursorState?
    @Published private(set) var localCursorNormX: Double = 500
    @Published private(set) var localCursorNormY: Double = 500
    @Published private(set) var activeCodec: RemoteDesktopCodec?
    @Published private(set) var udpDirectActive = false
    @Published private(set) var udpPeerIsLan = false
    @Published private(set) var frameSize: CGSize = .zero
    @Published private(set) var fps: Int?
    @Published private(set) var rttMs: Int?
    @Published private(set) var hasReceivedFrame = false
    @Published private(set) var statusError: String?
    @Published private(set) var endedReason: String?
    @Published private(set) var clipboardFeedback: String?
    @Published private(set) var clipboardBusy = false
    @Published private(set) var fileInputBusy = false
    @Published private(set) var fileInputLabel: String?
    @Published private(set) var fileInputProgress: Double?

    // MARK: - Stage Core State (ADR-0139)

    @Published private(set) var supportsDesktopStage = false
    @Published private(set) var supportsDesktopStagePlugins = false
    @Published private(set) var stagePluginSurface: StagePluginSurface?
    @Published private(set) var stagePluginState: [String: StagePluginValue] = [:]
    @Published private(set) var stagePluginRevision: Int = 0
    private struct PendingStagePluginContinuousPayload {
        let controlId: String
        let event: StagePluginActionEvent
        var value: StagePluginValue?
        var imu: StagePluginImuSample?
    }

    private var pluginSliderGestureProtectedUntilNs: [String: UInt64] = [:]
    private var pluginLastContinuousSentAtNs: [String: UInt64] = [:]
    private var pluginPendingContinuousPayloads: [String: PendingStagePluginContinuousPayload] = [:]
    private var pluginContinuousFlushTasks: [String: Task<Void, Never>] = [:]
    @Published private(set) var supportsDesktopNotifications = false
    @Published private(set) var supportsDesktopHevc = false
    @Published private(set) var supportsDesktopMomentum = false
    static let hardwareHevcDecodeSupported: Bool = VTIsHardwareDecodeSupported(kCMVideoCodecType_HEVC)
    var hardwareHevcDecodeSupportedProvider: () -> Bool = { RemoteDesktopController.hardwareHevcDecodeSupported }
    @Published private(set) var desktopNotificationsEnabled = true
    @Published private(set) var lastDesktopNotification: HostDesktopNotificationEvent?
    @Published private(set) var desiredStageMode: RemoteDesktopStageMode = .stage
    @Published private(set) var stageState: RemoteDesktopStageState?
    @Published private(set) var stageLauncherWindows: [StageLauncherWindow] = []
    @Published private(set) var stageLauncherApps: [StageLauncherApp] = []
    @Published private(set) var stageLauncherLoading = false
    @Published private(set) var stageSwitchingTarget: StageSwitchingTarget?
    @Published private(set) var stageSwitchingOverlayVisible = false
    @Published private(set) var stageLayoutSettling = false
    @Published private(set) var stageTextFocus = StageTextFocusState(focused: false, caretNormRect: nil)
    @Published private(set) var stageTapFocusSettlement: StageTapFocusSettlement?
    private var stageTapFocusSeq: Int = 0
    @Published private(set) var stageLastTapNormY: Double?
    @Published private(set) var stageNotice: String?
    @Published private(set) var stageTextResetToken: Int = 0
    @Published private(set) var stageRequestedLauncherOpenToken: Int = 0
    @Published private(set) var lastStageViewport: RemoteDesktopStageViewport?
    @Published private(set) var stagePrivacyCover = false
    private var desiredStagePrivacyCover = false
    private var lastStageTargetWindowId: String?
    @Published private(set) var stageMenuTopItems: [StageMenuItem] = []
    @Published private(set) var stageMenuChildrenByPathKey: [String: [StageMenuItem]] = [:]
    @Published private(set) var stageMenuSearchItems: [StageMenuItem] = []
    @Published private(set) var stageMenuLoading = false
    private var pendingStageModeRequestId: String?
    private var pendingStageModeDeadlineNs: UInt64 = 0
    private var pendingPrivacyCoverRequestId: String?
    private var pendingPrivacyCoverDeadlineNs: UInt64 = 0
    private var pendingMicRequestId: String?
    private var pendingMicDeadlineNs: UInt64 = 0
    private var pendingCameraRequestId: String?
    private var pendingCameraDeadlineNs: UInt64 = 0
    private var cameraFrameSeq: Int = 0
    private var userPickedStageMode = false

    var isMicSupported: Bool {
        stateSnapshot?.micSupported == true
    }

    var micDeviceName: String? {
        guard let raw = stateSnapshot?.micDeviceName?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    var isCameraSupported: Bool {
        stateSnapshot?.cameraSupported == true
    }

    var cameraDeviceName: String? {
        guard let raw = stateSnapshot?.cameraDeviceName?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    var isStageModeActive: Bool {
        supportsDesktopStage && (stageState?.mode ?? desiredStageMode) == .stage
    }

    /// Keeps iPhone/iPad orientation unlocked (`.allButUpsideDown`, seamless portrait & landscape)
    /// whenever Stage ("原生模式") is the default or selected mode — including during initial connection
    /// and feature negotiation so entering Remote Desktop never triggers a forced 90° landscape spin.
    var prefersStageOrientation: Bool {
        guard desiredStageMode == .stage else { return false }
        if let plat = stateSnapshot?.platform, plat != "darwin" && plat != "win32" {
            return false
        }
        if !supportsDesktopStage && isStreaming {
            return false
        }
        return true
    }

    var supportsNativeStageTouch: Bool {
        isStageModeActive && (stageState?.nativeTouch == true || stageState?.backend == .winIddVirtualDisplay)
    }

    var supportsStageSnapSplit: Bool {
        isStageModeActive && (stateSnapshot?.platform == "win32" || stageState?.backend == .winIddVirtualDisplay)
    }

    var hasStageSecondaryWindow: Bool {
        !(stageState?.secondaryWindowId ?? "").isEmpty
    }

    var currentStageDisplayTitle: String {
        let primary = currentStageAppName
        if let secondary = stageState?.secondaryAppName, !secondary.isEmpty {
            return "\(primary) + \(secondary)"
        }
        if let secId = stageState?.secondaryWindowId, !secId.isEmpty,
           let matched = stageLauncherWindows.first(where: { $0.windowId == secId }),
           !matched.appName.isEmpty {
            return "\(primary) + \(matched.appName)"
        }
        return primary
    }

    private var defaultStageVirtualBackend: RemoteDesktopStageBackend {
        stateSnapshot?.platform == "win32" ? .winIddVirtualDisplay : .cgVirtualDisplay
    }

    var activeStageWindow: StageLauncherWindow? {
        if let activeId = stageState?.activeWindowId,
           let match = stageLauncherWindows.first(where: { $0.windowId == activeId }) {
            return match
        }
        return stageLauncherWindows.first(where: \.isFocused)
    }

    var currentStageAppName: String {
        if let target = stageSwitchingTarget, !target.appName.isEmpty {
            return target.appName
        }
        if let active = stageState?.activeAppName, !active.isEmpty {
            return active
        }
        if let win = activeStageWindow, !win.appName.isEmpty {
            return win.appName
        }
        return L10n.tr("应用与窗口")
    }

    var currentStageBundleId: String? {
        stageSwitchingTarget?.bundleId ?? stageState?.activeBundleId ?? activeStageWindow?.bundleId
    }

    var currentStageDocumentPath: String? {
        guard let path = stageState?.activeDocumentPath?.trimmingCharacters(in: .whitespacesAndNewlines),
              !path.isEmpty else {
            return nil
        }
        return path
    }

    var currentStageAppId: String? {
        if let id = stageSwitchingTarget?.appId, !id.isEmpty { return id }
        if let bid = currentStageBundleId, !bid.isEmpty { return bid }
        if let matched = stageLauncherApps.first(where: { $0.appName == currentStageAppName }) {
            return matched.appId
        }
        return nil
    }

    var currentStageIconPngBase64: String? {
        if let target = stageSwitchingTarget {
            if let b64 = target.iconPngBase64, !b64.isEmpty {
                return b64
            }
            if let targetWid = target.windowId,
               !targetWid.isEmpty,
               let win = stageLauncherWindows.first(where: { $0.windowId == targetWid }),
               let b64 = win.iconPngBase64,
               !b64.isEmpty {
                return b64
            }
            let targetAppId = target.appId ?? target.bundleId
            if let bid = targetAppId,
               !bid.isEmpty,
               let matched = stageLauncherApps.first(where: { $0.appId == bid || $0.bundleId == bid }),
               let b64 = matched.iconPngBase64,
               !b64.isEmpty {
                return b64
            }
            return hostIconStore.lookup(appId: targetAppId, bundleId: target.bundleId)
        }

        let activeBid = stageState?.activeBundleId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let activeWid = stageState?.activeWindowId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let exactWin: StageLauncherWindow? = {
            guard let wid = activeWid, !wid.isEmpty else { return nil }
            return stageLauncherWindows.first(where: { $0.windowId == wid })
        }()
        if let b64 = exactWin?.iconPngBase64, !b64.isEmpty {
            return b64
        }

        let exactWinBid = exactWin?.bundleId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedBundleId = (activeBid?.isEmpty == false) ? activeBid : ((exactWinBid?.isEmpty == false) ? exactWinBid : nil)
        if let bid = resolvedBundleId,
           let matched = stageLauncherApps.first(where: { $0.appId == bid || $0.bundleId == bid }),
           let b64 = matched.iconPngBase64,
           !b64.isEmpty {
            return b64
        }
        return hostIconStore.lookup(appId: resolvedBundleId, bundleId: resolvedBundleId)
    }

    private var latestStageLauncherRequestId: String?
    private var lastStageLauncherRequestAt: TimeInterval = 0
    private var lastStageLauncherRequestKey: String?
    private var latestStageActionRequestId: String?
    private var pendingStageQuitNames: [String: String] = [:]
    private var latestStageMenuSearchRequestId: String?
    private var cachedStageMenuPid: Int?
    private var stageViewportConfigureTask: Task<Void, Never>?
    private var stageNoticeTask: Task<Void, Never>?
    private var stageSwitchingTimeoutTask: Task<Void, Never>?
    private var stageSwitchingOverlayDelayTask: Task<Void, Never>?
    private var stageSwitchingFrameRevealTask: Task<Void, Never>?
    private var stageSwitchingSettleRevealTask: Task<Void, Never>?
    private var stageLayoutSettleTimeoutTask: Task<Void, Never>?
    private var stageLayoutSettleRevealTask: Task<Void, Never>?
    private var stagePendingViewportPrevShownArea: RemoteDesktopStageRect?
    private var stageSwitchingMinFrameCount: Int = 0
    private var stageSwitchingStateConfirmed = false
    private var userPickedPointerMode = false
    private var lastSentStageViewport: RemoteDesktopStageViewport?

    /// Non-published latest decoded frame so 24fps frames bypass SwiftUI view-tree diffing.
    private(set) var latestFrameImage: CGImage?
    private(set) var latestDisplaySampleBuffer: CMSampleBuffer?
    private(set) var latestDecodedFrame: RemoteDesktopVideoDecoder.DecodedDesktopFrame?
    private(set) var decodedFrameCount: Int = 0
    private(set) var decodedAudioPacketCount: Int = 0
    var onFrameRendered: ((RemoteDesktopVideoDecoder.DecodedDesktopFrame) -> Void)?
    private var frameRenderObservers: [UUID: (RemoteDesktopVideoDecoder.DecodedDesktopFrame) -> Void] = [:]
    private var viewportRectProviders: [UUID: () -> ScreenQrNormalizedRect] = [:]
    private var latestViewportProviderOrder: [UUID] = []
    private let screenQrCiContext = CIContext(options: [.useSoftwareRenderer: false])
    var onAudioPacketReceived: ((RemoteDesktopAudioPacket) -> Void)?

    @discardableResult
    func addFrameRenderObserver(
        _ observer: @escaping (RemoteDesktopVideoDecoder.DecodedDesktopFrame) -> Void
    ) -> UUID {
        let token = UUID()
        frameRenderObservers[token] = observer
        return token
    }

    func removeFrameRenderObserver(_ token: UUID) {
        frameRenderObservers.removeValue(forKey: token)
        viewportRectProviders.removeValue(forKey: token)
        latestViewportProviderOrder.removeAll { $0 == token }
    }

    func hasFrameRenderObserver(_ token: UUID) -> Bool {
        frameRenderObservers[token] != nil
    }

    func setViewportRectProvider(_ token: UUID, provider: @escaping () -> ScreenQrNormalizedRect) {
        viewportRectProviders[token] = provider
        latestViewportProviderOrder.removeAll { $0 == token }
        latestViewportProviderOrder.append(token)
    }

    func captureFullFrameCGImage() -> CGImage? {
        if let cgImage = latestFrameImage {
            return cgImage
        }
        if let sampleBuffer = latestDisplaySampleBuffer,
           let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) {
            let width = CVPixelBufferGetWidth(pixelBuffer)
            let height = CVPixelBufferGetHeight(pixelBuffer)
            guard width >= 8, height >= 8 else {
                return nil
            }
            let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
            return screenQrCiContext.createCGImage(
                ciImage,
                from: CGRect(x: 0, y: 0, width: width, height: height)
            )
        }
        return latestDecodedFrame?.cgImage
    }

    func captureVisibleViewportCGImage() -> CGImage? {
        guard let fullImage = captureFullFrameCGImage() else {
            return nil
        }
        let activeRect = latestViewportProviderOrder.last
            .flatMap { viewportRectProviders[$0]?() }
            ?? .full
        return ScreenQrRecognizer.cropNormalized(fullImage, rect: activeRect)
    }

    var isReady: (() -> Bool)?
    var isTransportVerified: (() -> Bool)?
    var monotonicUptime: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    // A missing ready suspends JSON extensions, not the live UDP offer's nomination permission.
    var hostSupportsP2PV2: Bool? {
        didSet { if let hostSupportsP2PV2 { udpClient.setHostAllowsV2(hostSupportsP2PV2) } }
    }
    var requestFeatureRenegotiation: (() -> Void)?
    var send: (([String: Any]) -> Bool)?
    var sendBinary: ((Data) -> Bool)?
    var relayUrlProvider: (() -> String?)? {
        didSet {
            udpClient.relayUrlProvider = relayUrlProvider
        }
    }
    var writeSystemClipboard: ((String) -> Void)?
    var readSystemClipboard: (() -> String?)?

    private let decoder = RemoteDesktopVideoDecoder()
    private let audioPlayer = RemoteDesktopAudioPlayer()
    private let micCapturer = RemoteDesktopMicCapturer()
    private let cameraCapturer = RemoteDesktopCameraCapturer()
    private let udpClient = RemoteDesktopUdpClient()
    private let statsTracker = RemoteDesktopStatsTracker()
    private var pendingStateReadSentAtMs: [String: Int64] = [:]
    private var lastUdpRttAtMs: Int64 = -1_000_000
    private var telemetryTask: Task<Void, Never>?
    private var idrWatchdogTask: Task<Void, Never>?
    private var startDispatchedSessionId: String?
    private var locallyStoppedSessionId: String?
    private var healedControlSessionId: String?
    private(set) var screenMounted = false
    private var pendingStartAfterNegotiation = false
    private var featureRetryCount = 0
    private var featureRetryTask: Task<Void, Never>?

    private final class ActiveDesktopFileUpload {
        let requestId: String
        let fileURL: URL
        let displayName: String
        let size: Int64
        let sha256: String
        let priorBatchBytes: Int64
        let totalBatchBytes: Int64
        var uploadId: String?
        var lastActivityAt: Date = Date()
        var isReadingChunk = false
        var lastSentOffset: Int64 = -1
        var lastSentLength: Int = 0
        var lastSentAt: Date = .distantPast
        var continuation: CheckedContinuation<Result<String, Error>, Never>?
        var settledResult: Result<String, Error>?

        init(
            requestId: String,
            fileURL: URL,
            displayName: String,
            size: Int64,
            sha256: String,
            priorBatchBytes: Int64,
            totalBatchBytes: Int64
        ) {
            self.requestId = requestId
            self.fileURL = fileURL
            self.displayName = displayName
            self.size = size
            self.sha256 = sha256
            self.priorBatchBytes = priorBatchBytes
            self.totalBatchBytes = totalBatchBytes
        }

        func finish(_ result: Result<String, Error>) {
            guard settledResult == nil else { return }
            settledResult = result
            if let cont = continuation {
                continuation = nil
                cont.resume(returning: result)
            }
        }
    }

    private var activeFileUpload: ActiveDesktopFileUpload?
    private var fileInputTask: Task<Void, Never>?
    private var pendingFilePasteCompletions: [String: (Result<[String], Error>) -> Void] = [:]
    private(set) var lastFileInputPasted = true
    private var canUseDirectUdpControl: Bool {
        udpDirectActive && (stateSnapshot?.udpOffer?.supportsDirectControl == true)
    }

    private func dispatchRealtimeControl(_ payload: [String: Any], reliable: Bool) {
        let isInputPayload = (payload["type"] as? String) == "host.desktop.input"
        if canUseDirectUdpControl,
           let jsonData = try? JSONSerialization.data(withJSONObject: payload, options: []),
           jsonData.count <= 1080 {
            let onAcked: (() -> Void)?
            let fallback: (() -> Void)?
            if reliable {
                onAcked = isInputPayload ? { [weak self] in
                    DispatchQueue.main.async {
                        guard let self, !self.mouseSwitchState.heldButtons.isEmpty else { return }
                        self.lastReliableHeldInputUptime = self.monotonicUptime()
                    }
                } : nil
                fallback = { [weak self] in
                    DispatchQueue.main.async {
                        guard let self,
                              let obj = try? JSONSerialization.jsonObject(with: jsonData) as? [String: Any] else {
                            return
                        }
                        if (self.send?(obj) ?? false) && isInputPayload && !self.mouseSwitchState.heldButtons.isEmpty {
                            self.lastReliableHeldInputUptime = self.monotonicUptime()
                        }
                    }
                }
            } else {
                onAcked = nil
                fallback = nil
            }
            udpClient.sendDirectControl(
                jsonData: jsonData,
                requiresAck: reliable,
                onAcked: onAcked,
                onFallback: fallback
            )
            return
        }
        let sentOk = send?(payload) ?? false
        if sentOk && reliable && isInputPayload && !mouseSwitchState.heldButtons.isEmpty {
            lastReliableHeldInputUptime = monotonicUptime()
        }
    }

    private lazy var ackCoalescer = RemoteDesktopAckCoalescer { [weak self] sessionId, lastSeq, decodeMs, requestKeyframe in
        guard let self, self.activeSessionId == sessionId else { return }
        let ack = buildHostDesktopFrameAckMessage(
            sessionId: sessionId,
            lastSeq: lastSeq,
            decodeMs: decodeMs,
            requestKeyframe: requestKeyframe ? true : nil
        )
        self.dispatchRealtimeControl(ack, reliable: requestKeyframe)
    }
    private var pendingClipboardRequests: [String: String] = [:]
    private var clipboardFeedbackTask: Task<Void, Never>?
    private var copySyncReadTask: Task<Void, Never>?
    private var pendingMoveDeltaX: Double = 0
    private var pendingMoveDeltaY: Double = 0
    private var moveFlushTask: Task<Void, Never>?
    private var lastMoveSentNs: UInt64 = 0
    private var lastLocalMoveNs: UInt64 = 0
    private let hostIconStore: StageHostIconDiskStore

    init(iconCacheRootDirectory: URL? = nil) {
        self.hostIconStore = StageHostIconDiskStore(rootDirectory: iconCacheRootDirectory)
        #if canImport(UIKit)
        writeSystemClipboard = { text in
            UIPasteboard.general.string = text
        }
        readSystemClipboard = {
            UIPasteboard.general.string
        }
        #endif
        self.hostIconStore.setOnWarmLoaded { [weak self] in
            Task { @MainActor [weak self] in
                self?.objectWillChange.send()
            }
        }

        decoder.onDecodedFrame = { [weak self] decoded in
            DispatchQueue.main.async {
                guard let self, self.activeSessionId == decoded.sessionId else { return }
                if let cgImage = decoded.cgImage {
                    self.latestFrameImage = cgImage
                } else if decoded.codec == .h264 || decoded.codec == .hevc {
                    self.latestFrameImage = nil
                }
                self.latestDisplaySampleBuffer = decoded.displaySampleBuffer
                self.latestDecodedFrame = decoded
                self.decodedFrameCount += 1
                self.featureRetryCount = 0
                let nextSize = CGSize(width: decoded.width, height: decoded.height)
                if self.frameSize != nextSize {
                    self.frameSize = nextSize
                }
                self.tryScheduleStageRevealOnMatchingFrame()
                if !self.isStreaming {
                    self.isStreaming = true
                    self.isStarting = false
                }
                if !self.hasReceivedFrame {
                    self.hasReceivedFrame = true
                }
                if self.activeCodec != decoded.codec {
                    self.activeCodec = decoded.codec
                }
                self.onFrameRendered?(decoded)
                for observer in self.frameRenderObservers.values {
                    observer(decoded)
                }
            }
        }

        decoder.onFrameAck = { [weak self] sessionId, lastSeq, decodeMs, requestKeyframe in
            DispatchQueue.main.async {
                guard let self, self.activeSessionId == sessionId else { return }
                if let measuredFps = self.statsTracker.recordFrame(), self.fps != measuredFps {
                    self.fps = measuredFps
                }
                self.ackCoalescer.onFrameDecoded(
                    sessionId: sessionId,
                    seq: lastSeq,
                    decodeMs: decodeMs,
                    requestKeyframe: requestKeyframe
                )
            }
        }

        udpClient.isWaitingForKeyframeProvider = { [weak decoder] in
            decoder?.isAwaitingKeyframe ?? true
        }

        udpClient.onMediaFrame = { [weak self] frame in
            guard let self else { return }
            DispatchQueue.main.async {
                guard let sessionId = self.activeSessionId else { return }
                self.decoder.enqueue(frame, sessionId: sessionId)
            }
        }

        udpClient.onAudioPacket = { [weak self] packet in
            guard let self else { return }
            DispatchQueue.main.async {
                guard self.activeSessionId != nil else { return }
                self.decodedAudioPacketCount += 1
                self.onAudioPacketReceived?(packet)
                if self.audioEnabled {
                    self.audioPlayer.enqueue(packet)
                }
            }
        }

        udpClient.onActiveChanged = { [weak self] active in
            DispatchQueue.main.async {
                guard let self else { return }
                if self.udpDirectActive != active {
                    self.udpDirectActive = active
                }
                if !active && self.udpPeerIsLan {
                    self.udpPeerIsLan = false
                }
            }
        }

        udpClient.onPeerLanChanged = { [weak self] isLan in
            DispatchQueue.main.async {
                guard let self else { return }
                if self.udpPeerIsLan != isLan {
                    self.udpPeerIsLan = isLan
                }
            }
        }

        udpClient.onRttMs = { [weak self] sampleMs in
            DispatchQueue.main.async {
                guard let self, self.activeSessionId != nil else { return }
                self.lastUdpRttAtMs = RemoteDesktopStatsTracker.defaultNowMs()
                let smoothed = self.statsTracker.recordRttMs(sampleMs)
                if self.rttMs != smoothed {
                    self.rttMs = smoothed
                }
            }
        }

        udpClient.onLocalCandidatesRefreshed = { [weak self] candidates, natKind, portDelta, generation in
            guard !candidates.isEmpty else { return }
            DispatchQueue.main.async {
                guard let self, let sessionId = self.activeSessionId else { return }
                let reqId = "host-desktop:cfg:ice:" + UUID().uuidString
                _ = self.send?(buildHostDesktopConfigureMessage(
                    requestId: reqId,
                    sessionId: sessionId,
                    udpCandidates: candidates,
                    udpCandidateGeneration: self.hostSupportsP2PV2 == true ? generation : nil,
                    udpNatKind: natKind != "unknown" ? natKind : nil,
                    udpPortDelta: portDelta
                ))
            }
        }
    }

    var activeDisplay: RemoteDesktopDisplay? {
        guard let displays = stateSnapshot?.displays, !displays.isEmpty else { return nil }
        if let selectedDisplayId, let match = displays.first(where: { $0.id == selectedDisplayId }) {
            return match
        }
        if let hostDisplayId = stateSnapshot?.activeDisplayId, let match = displays.first(where: { $0.id == hostDisplayId }) {
            return match
        }
        return displays.first(where: { $0.isPrimary }) ?? displays.first
    }

    func routeLabel(activePath: String?) -> String {
        resolveRemoteDesktopRouteLabel(
            activePath: activePath,
            transportMode: stateSnapshot?.transportMode,
            udpDirectActive: udpDirectActive,
            udpPeerIsLan: udpPeerIsLan
        )
    }

    func transportBadge(activePath: String?) -> String {
        formatRemoteDesktopTransportBadge(
            activePath: activePath,
            transportMode: stateSnapshot?.transportMode,
            udpDirectActive: udpDirectActive,
            codec: activeCodec ?? stateSnapshot?.activeCodec,
            udpPeerIsLan: udpPeerIsLan
        )
    }

    @discardableResult
    func readState() -> Bool {
        let reqId = "host-desktop:state:" + UUID().uuidString
        return send?(buildHostDesktopStateReadMessage(requestId: reqId)) ?? false
    }

    var desiredControlEnabled: Bool {
        !userRequestedViewOnly && (stateSnapshot?.policy.allowInput != false)
    }

    private(set) var isBackgroundSuspended = false
    private var backgroundStopTask: Task<Void, Never>?
    private var backgroundSuspendedAtUptime: TimeInterval = 0
    private var backgroundGraceSeconds: Double = 28.0
    private var pendingForegroundResumeSid: String?

    func setScreenMounted(_ mounted: Bool) {
        screenMounted = mounted
        if mounted {
            featureRetryCount = 0
        } else {
            pendingStartAfterNegotiation = false
            featureRetryTask?.cancel()
            featureRetryTask = nil
        }
    }

    var hasActiveOrPendingSession: Bool {
        activeSessionId != nil || isStarting || pendingStartAfterNegotiation
    }

    func enterBackgroundGrace(graceSeconds: Double = 28.0) {
        guard hasActiveOrPendingSession else {
            setScreenMounted(false)
            return
        }
        releaseAllMouseButtons(sendWireEvents: true)
        stickyModifiers.clear()
        if micEnabled {
            setMicEnabled(false)
        }
        audioPlayer.setEnabled(false)
        isBackgroundSuspended = true
        backgroundSuspendedAtUptime = monotonicUptime()
        backgroundGraceSeconds = max(1.0, graceSeconds)
        pendingForegroundResumeSid = nil
        decoder.setBackgroundSuspended(true)
        backgroundStopTask?.cancel()
        backgroundStopTask = Task { @MainActor [weak self] in
            let ns = UInt64(max(1.0, graceSeconds) * 1_000_000_000)
            do { try await Task.sleep(nanoseconds: ns) } catch { return }
            self?.flushBackgroundStop()
        }
    }

    func flushBackgroundStop(sendStop: Bool = true) {
        backgroundStopTask?.cancel()
        backgroundStopTask = nil
        backgroundSuspendedAtUptime = 0
        pendingForegroundResumeSid = nil
        let shouldStop = isBackgroundSuspended || activeSessionId != nil || isStarting
        if isBackgroundSuspended {
            isBackgroundSuspended = false
            decoder.setBackgroundSuspended(false)
        }
        setScreenMounted(false)
        if shouldStop {
            stopSession(sendStop: sendStop, preserveViewOnlyPreference: true)
        }
    }

    private var pendingResumeConfigureReqId: String? = nil
    private var stageLauncherOpen: Bool = false

    private func sendResumeKeyframeConfigure(sessionId: String) {
        let pendingVp: RemoteDesktopStageViewport? = {
            guard supportsDesktopStage,
                  isStageModeActive,
                  let pending = lastStageViewport,
                  !pending.isApproximatelyEqual(to: lastSentStageViewport) else {
                return nil
            }
            return pending
        }()
        if pendingVp != nil {
            stageViewportConfigureTask?.cancel()
            stageViewportConfigureTask = nil
        }
        let reqId = "cfg:\(sessionId):\(UUID().uuidString.prefix(8))"
        pendingResumeConfigureReqId = reqId
        let ok = send?(buildHostDesktopConfigureMessage(
            requestId: reqId,
            sessionId: sessionId,
            requestKeyframe: true,
            stageMode: pendingVp != nil ? .stage : nil,
            viewportPoints: pendingVp
        )) ?? false
        if ok, let pendingVp {
            lastSentStageViewport = pendingVp
        } else if !ok {
            pendingResumeConfigureReqId = nil
        }
    }

    func onTransportVerified() {
        if isBackgroundSuspended { return }
        if let sessionId = pendingForegroundResumeSid {
            guard activeSessionId == sessionId,
                  startDispatchedSessionId == sessionId,
                  (isReady?() ?? true),
                  (isTransportVerified?() ?? true) else {
                return
            }
            pendingForegroundResumeSid = nil
            sendResumeKeyframeConfigure(sessionId: sessionId)
            return
        }
        if activeSessionId != nil {
            flushPendingStageViewportIfNeeded()
            return
        }
        handleConnectionNegotiated()
    }

    func resumeFromBackground(forceExpired: Bool = false) {
        backgroundStopTask?.cancel()
        backgroundStopTask = nil
        guard isBackgroundSuspended else { return }
        let elapsed = backgroundSuspendedAtUptime > 0
            ? max(0, monotonicUptime() - backgroundSuspendedAtUptime)
            : 0
        let expired = forceExpired || elapsed >= backgroundGraceSeconds
        backgroundSuspendedAtUptime = 0
        if expired {
            let wasMounted = screenMounted
            flushBackgroundStop(sendStop: false)
            if wasMounted {
                setScreenMounted(true)
                _ = startSession()
            }
            return
        }
        isBackgroundSuspended = false
        decoder.setBackgroundSuspended(false)
        audioPlayer.setEnabled(audioEnabled)
        udpClient.wakeOnForeground()
        if let sessionId = activeSessionId,
           startDispatchedSessionId == sessionId {
            if (isReady?() ?? true), (isTransportVerified?() ?? true) {
                pendingForegroundResumeSid = nil
                sendResumeKeyframeConfigure(sessionId: sessionId)
            } else {
                pendingForegroundResumeSid = sessionId
            }
        } else if screenMounted,
                  activeSessionId == nil,
                  !isStarting,
                  endedReason == nil,
                  (isReady?() ?? true) {
            _ = startSession()
        }
    }

    /// ADR-0151 §2.3: Preserves the active `sessionId`, VideoToolbox decoder, and lease-scoped Stage
    /// capabilities (`supportsDesktopStage` / `supportsDesktopHevc` / `supportsDesktopMomentum`,
    /// overwritten authoritatively on the next `device.ready`) across transient E2E re-handshakes
    /// (`hs_reset`) within the Host's 60-second lease.
    func handleTransportRehandshaking() {
        hostSupportsP2PV2 = nil
        guard let sid = activeSessionId, startDispatchedSessionId == sid else {
            if isBackgroundSuspended {
                stopSession(
                    sendStop: false,
                    preserveViewOnlyPreference: true,
                    preserveBackgroundSuspension: true
                )
            } else if activeSessionId != nil || isStarting {
                stopSession(sendStop: false, preserveViewOnlyPreference: true)
            }
            return
        }
        pendingForegroundResumeSid = sid
        releaseAllMouseButtons(sendWireEvents: false)
        stickyModifiers.clear()
        moveFlushTask?.cancel()
        moveFlushTask = nil
        pendingMoveDeltaX = 0
        pendingMoveDeltaY = 0
    }

    func handleConnectionNegotiated() {
        if isBackgroundSuspended {
            return
        }
        if let sessionId = activeSessionId, (isReady?() ?? true) {
            if pendingForegroundResumeSid == sessionId, startDispatchedSessionId == sessionId {
                if isTransportVerified?() ?? true {
                    pendingForegroundResumeSid = nil
                    sendResumeKeyframeConfigure(sessionId: sessionId)
                }
            } else {
                flushPendingStageViewportIfNeeded()
            }
            return
        }
        guard (screenMounted || pendingStartAfterNegotiation),
              activeSessionId == nil,
              endedReason == nil,
              (isReady?() ?? true) else {
            return
        }
        pendingStartAfterNegotiation = false
        _ = readState()
        _ = startSession()
    }

    @discardableResult
    func startSession(displayId: String? = nil, initialControlEnabled: Bool? = nil) -> Bool {
        guard let send else { return false }
        if let explicitControl = initialControlEnabled {
            userRequestedViewOnly = !explicitControl
        }
        if let isReady, !isReady() {
            if let displayId, !displayId.isEmpty {
                selectedDisplayId = displayId
            }
            pendingStartAfterNegotiation = true
            isStarting = true
            statusError = nil
            endedReason = nil
            return false
        }
        pendingStartAfterNegotiation = false
        featureRetryTask?.cancel()
        featureRetryTask = nil
        if activeSessionId != nil {
            stopSession(sendStop: true, preserveViewOnlyPreference: true)
        }
        let sessionId = makeRemoteDesktopSessionId()
        let chosenDisplay = displayId ?? selectedDisplayId ?? stateSnapshot?.displays.first(where: { $0.isPrimary })?.id ?? stateSnapshot?.displays.first?.id
        let effectiveControl = desiredControlEnabled
        activeSessionId = sessionId
        startDispatchedSessionId = nil
        pendingResumeConfigureReqId = nil
        locallyStoppedSessionId = nil
        healedControlSessionId = nil
        selectedDisplayId = chosenDisplay
        controlEnabled = effectiveControl
        releaseAllMouseButtons(sendWireEvents: false)
        stickyModifiers.clear()
        statusError = nil
        endedReason = nil
        isStarting = true
        isStreaming = false
        hasReceivedFrame = false
        udpDirectActive = false
        udpPeerIsLan = false
        fps = nil
        rttMs = nil
        statsTracker.reset()
        pendingStateReadSentAtMs.removeAll()
        lastUdpRttAtMs = -1_000_000
        telemetryTask?.cancel()
        idrWatchdogTask?.cancel()
        telemetryTask = Task { @MainActor [weak self] in
            var tick = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, let self, self.activeSessionId == sessionId else { break }
                guard !self.isBackgroundSuspended else { continue }
                tick += 1
                if let idleFps = self.statsTracker.sampleIdleFps(), self.isStreaming, self.fps != idleFps {
                    self.fps = idleFps
                }
                let udpFresh = (RemoteDesktopStatsTracker.defaultNowMs() - self.lastUdpRttAtMs) < 5_000
                if !udpFresh && tick % 3 == 0 {
                    let pingReqId = "host-desktop:state:" + UUID().uuidString
                    self.pendingStateReadSentAtMs[pingReqId] = RemoteDesktopStatsTracker.defaultNowMs()
                    _ = self.send?(buildHostDesktopStateReadMessage(requestId: pingReqId))
                }
            }
        }
        idrWatchdogTask = Task { @MainActor [weak self] in
            var lastPliAtMs: Int64 = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(180))
                guard !Task.isCancelled, let self, self.activeSessionId == sessionId else { break }
                guard !self.isBackgroundSuspended else { continue }
                guard self.startDispatchedSessionId == sessionId else { continue }
                guard self.pendingForegroundResumeSid != sessionId || (self.isTransportVerified?() ?? true) else { continue }
                let rttGuess = min(400, max(15, self.rttMs ?? 45))
                let stuckThresholdMs = max(180, rttGuess * 2 + 60)
                let needsRecoveryIdr = (!self.isStreaming && self.isStarting)
                    || self.decoder.isAwaitingKeyframe
                    || self.udpClient.hasStuckIncompleteFrame(thresholdMs: stuckThresholdMs)
                guard needsRecoveryIdr else { continue }
                if self.udpClient.hasActiveKeyframeInProgress() {
                    continue
                }
                let repeatIntervalMs = Int64(max(280, rttGuess * 2))
                let nowMs = RemoteDesktopStatsTracker.defaultNowMs()
                if (nowMs - lastPliAtMs) < repeatIntervalMs {
                    continue
                }
                lastPliAtMs = nowMs
                let kfReqId = "host-desktop:cfg:idr:" + UUID().uuidString
                _ = self.send?(buildHostDesktopConfigureMessage(
                    requestId: kfReqId,
                    sessionId: sessionId,
                    requestKeyframe: true
                ))
            }
        }
        latestFrameImage = nil
        latestDisplaySampleBuffer = nil
        latestDecodedFrame = nil
        decodedAudioPacketCount = 0
        audioPlayer.setEnabled(audioEnabled)
        ackCoalescer.reset()
        decoder.reset(sessionId: sessionId)

        let reqId = "host-desktop:start:" + UUID().uuidString
        let useStage = supportsDesktopStage && desiredStageMode == .stage
        if useStage {
            pendingStageModeRequestId = reqId
            pendingStageModeDeadlineNs = DispatchTime.now().uptimeNanoseconds &+ 6_000_000_000
        } else {
            pendingStageModeRequestId = nil
            pendingStageModeDeadlineNs = 0
        }
        let initialViewport = useStage ? lastStageViewport : nil
        let initialTargetWindow = useStage ? (stageState?.activeWindowId ?? lastStageTargetWindowId) : nil
        let initialPrivacyCover: Bool? = (supportsDesktopStage && desiredStagePrivacyCover) ? true : nil
        if supportsDesktopStage {
            stagePrivacyCover = desiredStagePrivacyCover
            if desiredStagePrivacyCover {
                pendingPrivacyCoverRequestId = reqId
                pendingPrivacyCoverDeadlineNs = DispatchTime.now().uptimeNanoseconds &+ 6_000_000_000
            } else {
                pendingPrivacyCoverRequestId = nil
                pendingPrivacyCoverDeadlineNs = 0
            }
        }
        let payload = buildHostDesktopStartMessage(
            requestId: reqId,
            sessionId: sessionId,
            displayId: chosenDisplay,
            quality: quality,
            maxDimension: selectedMaxDimension,
            maxFps: selectedMaxFps,
            clientMaxFps: detectClientDisplayMaxFps(),
            preferredCodecs: (supportsDesktopHevc && hardwareHevcDecodeSupportedProvider()) ? [.hevc, .h264] : [.h264, .jpeg],
            controlEnabled: effectiveControl,
            audioEnabled: audioEnabled,
            udpCandidateGeneration: hostSupportsP2PV2 == true ? 1 : nil,
            stageMode: useStage ? .stage : nil,
            viewportPoints: initialViewport,
            targetWindowId: initialTargetWindow,
            privacyCover: initialPrivacyCover
        )
        let ok = send(payload)
        if ok {
            startDispatchedSessionId = sessionId
            if useStage {
                lastSentStageViewport = initialViewport
            }
        } else {
            idrWatchdogTask?.cancel()
            idrWatchdogTask = nil
            telemetryTask?.cancel()
            telemetryTask = nil
            activeSessionId = nil
            isStarting = false
            statusError = L10n.tr("操作未完成，请稍后重试")
        }
        return ok
    }

    func stopSession(
        sendStop: Bool = true,
        preserveViewOnlyPreference: Bool = true,
        preserveBackgroundSuspension: Bool = false
    ) {
        pendingResumeConfigureReqId = nil
        pendingForegroundResumeSid = nil
        if !preserveBackgroundSuspension {
            backgroundStopTask?.cancel()
            backgroundStopTask = nil
            backgroundSuspendedAtUptime = 0
            if isBackgroundSuspended {
                isBackgroundSuspended = false
                decoder.setBackgroundSuspended(false)
            }
        }
        releaseAllMouseButtons(sendWireEvents: sendStop)
        moveFlushTask?.cancel()
        moveFlushTask = nil
        ackCoalescer.reset()
        idrWatchdogTask?.cancel()
        idrWatchdogTask = nil
        telemetryTask?.cancel()
        telemetryTask = nil
        featureRetryTask?.cancel()
        featureRetryTask = nil
        pendingStartAfterNegotiation = false
        startDispatchedSessionId = nil
        statsTracker.reset()
        pendingStateReadSentAtMs.removeAll()
        lastUdpRttAtMs = -1_000_000
        fps = nil
        rttMs = nil
        pendingMoveDeltaX = 0
        pendingMoveDeltaY = 0
        copySyncReadTask?.cancel()
        copySyncReadTask = nil
        pendingClipboardRequests.removeAll()
        pendingFilePasteCompletions.removeAll()
        clipboardBusy = false
        cancelFileInput(sendCancel: sendStop)
        pendingMicRequestId = nil
        pendingMicDeadlineNs = 0
        if micEnabled {
            micEnabled = false
            micLevel = 0
        }
        audioPlayer.setMicPassthroughActive(false)
        micCapturer.stop()
        pendingCameraRequestId = nil
        pendingCameraDeadlineNs = 0
        if cameraEnabled {
            cameraEnabled = false
        }
        cameraCapturer.stop()
        audioPlayer.stop()
        udpClient.stop()
        udpDirectActive = false
        udpPeerIsLan = false
        stickyModifiers.clear()
        healedControlSessionId = nil
        stageViewportConfigureTask?.cancel()
        stageViewportConfigureTask = nil
        stageNoticeTask?.cancel()
        stageNoticeTask = nil
        pendingStageModeRequestId = nil
        pendingStageModeDeadlineNs = 0
        pendingPrivacyCoverRequestId = nil
        pendingPrivacyCoverDeadlineNs = 0
        clearStageSwitchingState()
        clearStageLayoutSettling()
        stageLauncherLoading = false
        latestStageLauncherRequestId = nil
        lastStageLauncherRequestAt = 0
        lastStageLauncherRequestKey = nil
        latestStageActionRequestId = nil
        stageTextFocus = StageTextFocusState(focused: false, caretNormRect: nil)
        stageTapFocusSettlement = nil
        stageLastTapNormY = nil
        stageNotice = nil
        lastSentStageViewport = nil
        stageTextResetToken &+= 1
        if !preserveViewOnlyPreference {
            userRequestedViewOnly = false
            endedReason = nil
            statusError = nil
        }
        controlEnabled = desiredControlEnabled
        isStarting = false
        isStreaming = false
        hasReceivedFrame = false
        latestFrameImage = nil
        latestDisplaySampleBuffer = nil
        latestDecodedFrame = nil
        if let sessionId = activeSessionId {
            locallyStoppedSessionId = sessionId
            activeSessionId = nil
            decoder.reset(sessionId: nil)
            if sendStop {
                let reqId = "host-desktop:stop:" + UUID().uuidString
                _ = send?(buildHostDesktopStopMessage(requestId: reqId, sessionId: sessionId))
            }
        } else {
            decoder.reset(sessionId: nil)
        }
    }

    func exitScreen() {
        setScreenMounted(false)
        stageLauncherOpen = false
        featureRetryCount = 0
        userPickedStageMode = false
        desiredStageMode = .stage
        desiredStagePrivacyCover = false
        stagePrivacyCover = false
        lastStageTargetWindowId = nil
        stopSession(sendStop: true, preserveViewOnlyPreference: false)
    }

    func handleDisconnect() {
        hostSupportsP2PV2 = nil
        supportsDesktopHevc = false
        supportsDesktopMomentum = false
        let shouldAutoStartOnReconnect = screenMounted || pendingStartAfterNegotiation || activeSessionId != nil || isStarting
        stopSession(sendStop: false, preserveViewOnlyPreference: true)
        pendingStartAfterNegotiation = shouldAutoStartOnReconnect && screenMounted
        stateSnapshot = nil
        controlEnabled = desiredControlEnabled
        cursorState = nil
        activeCodec = nil
        frameSize = .zero
        hasReceivedFrame = false
        latestFrameImage = nil
        latestDisplaySampleBuffer = nil
        latestDecodedFrame = nil
        statusError = nil
        endedReason = nil
        stageState = nil
        stageLauncherWindows = []
        stageLauncherApps = []
        stagePrivacyCover = desiredStagePrivacyCover
        stageMenuTopItems = []
        stageMenuChildrenByPathKey = [:]
        stageMenuSearchItems = []
        stageMenuLoading = false
        cachedStageMenuPid = nil
        resetStagePluginState()
    }

    func selectDisplay(_ displayId: String) {
        guard !displayId.isEmpty else { return }
        selectedDisplayId = displayId
        guard let sessionId = activeSessionId else {
            _ = startSession(displayId: displayId)
            return
        }
        let reqId = "host-desktop:cfg:" + UUID().uuidString
        _ = send?(buildHostDesktopConfigureMessage(
            requestId: reqId,
            sessionId: sessionId,
            displayId: displayId,
            requestKeyframe: true
        ))
    }

    func setQuality(_ preset: RemoteDesktopQualityPreset) {
        guard quality != preset || selectedMaxDimension != nil || selectedMaxFps != nil else { return }
        quality = preset
        selectedMaxDimension = nil
        selectedMaxFps = nil
        guard let sessionId = activeSessionId else { return }
        let reqId = "host-desktop:cfg:" + UUID().uuidString
        _ = send?(buildHostDesktopConfigureMessage(
            requestId: reqId,
            sessionId: sessionId,
            quality: preset,
            requestKeyframe: true
        ))
    }

    func setMaxDimension(_ maxDimension: Int?) {
        let normalized = maxDimension.map { min(4096, max(320, $0)) }
        guard selectedMaxDimension != normalized else { return }
        quality = .auto
        selectedMaxDimension = normalized
        guard let sessionId = activeSessionId else { return }
        let reqId = "host-desktop:cfg:" + UUID().uuidString
        _ = send?(buildHostDesktopConfigureMessage(
            requestId: reqId,
            sessionId: sessionId,
            quality: .auto,
            maxDimension: normalized,
            maxFps: selectedMaxFps,
            requestKeyframe: true
        ))
    }

    func setMaxFps(_ maxFps: Int?) {
        let normalized = maxFps.map { min(120, max(1, $0)) }
        guard selectedMaxFps != normalized else { return }
        quality = .auto
        selectedMaxFps = normalized
        guard let sessionId = activeSessionId else { return }
        let reqId = "host-desktop:cfg:" + UUID().uuidString
        _ = send?(buildHostDesktopConfigureMessage(
            requestId: reqId,
            sessionId: sessionId,
            quality: .auto,
            maxDimension: selectedMaxDimension,
            maxFps: normalized,
            requestKeyframe: true
        ))
    }

    func toggleControlMode() {
        setControlEnabled(!controlEnabled)
    }

    func toggleAudio() {
        setAudioEnabled(!audioEnabled)
    }

    func setVoiceCaptureDucking(_ active: Bool) {
        audioPlayer.setMutedForVoiceCapture(active)
        micCapturer.setPausedForDictation(active)
    }

    private nonisolated func forwardCapturedMicPacket(_ orbaData: Data) {
        Task { @MainActor [weak self] in
            guard let self,
                  self.micEnabled,
                  self.controlEnabled,
                  let sessionId = self.activeSessionId else {
                return
            }
            if self.udpDirectActive {
                self.udpClient.sendMicAudioDatagram(orbaData) { [weak self] in
                    Task { @MainActor in
                        guard let self, self.micEnabled, self.activeSessionId == sessionId else { return }
                        _ = self.send?(buildHostDesktopMicFrameMessage(
                            sessionId: sessionId,
                            dataBase64: orbaData.base64EncodedString()
                        ))
                    }
                }
            } else if self.startDispatchedSessionId == sessionId {
                _ = self.send?(buildHostDesktopMicFrameMessage(
                    sessionId: sessionId,
                    dataBase64: orbaData.base64EncodedString()
                ))
            }
        }
    }

    private func emitMicNotice(_ message: String) {
        stageNotice = message
        stageNoticeTask?.cancel()
        stageNoticeTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            self?.stageNotice = nil
        }
        showClipboardNotice(message)
    }

    func toggleVirtualMic() {
        setMicEnabled(!micEnabled)
    }

    func setMicEnabled(_ enabled: Bool) {
        guard micEnabled != enabled else { return }
        if !enabled {
            micEnabled = false
            micLevel = 0
            audioPlayer.setMicPassthroughActive(false)
            micCapturer.stop()
            sendMicConfigureIfSupported(enabled: false)
            emitMicNotice(L10n.tr("已关闭电脑麦克风"))
            return
        }
        guard controlEnabled, stateSnapshot?.policy.allowInput != false else {
            emitMicNotice(L10n.tr("仅查看模式下无法开启电脑麦克风"))
            return
        }
        if let snap = stateSnapshot, snap.micSupported == false {
            _ = readState()
            emitMicNotice(L10n.tr("正在重新检测电脑端内置虚拟麦克风…"))
            return
        }
        Task { @MainActor [weak self] in
            guard let self else { return }
            let granted: Bool
            switch AVAudioApplication.shared.recordPermission {
            case .granted:
                granted = true
            case .denied:
                granted = false
            case .undetermined:
                granted = await withCheckedContinuation { cont in
                    AVAudioApplication.requestRecordPermission { ok in
                        cont.resume(returning: ok)
                    }
                }
            @unknown default:
                granted = false
            }
            guard granted else {
                self.emitMicNotice(L10n.tr("请在系统设置中允许麦克风权限"))
                return
            }
            guard self.controlEnabled, self.activeSessionId != nil else { return }
            self.audioPlayer.setMicPassthroughActive(true)
            self.micCapturer.start(
                onOrbaPacket: { [weak self] pkt in
                    self?.forwardCapturedMicPacket(pkt)
                },
                onLevelChanged: { [weak self] lvl in
                    Task { @MainActor in
                        guard let self, self.micEnabled else { return }
                        self.micLevel = lvl
                    }
                },
                onError: { [weak self] _ in
                    Task { @MainActor in
                        guard let self else { return }
                        self.micEnabled = false
                        self.micLevel = 0
                        self.audioPlayer.setMicPassthroughActive(false)
                        self.micCapturer.stop()
                        self.emitMicNotice(L10n.tr("手机麦克风采集异常，已自动关闭"))
                    }
                },
                completion: { [weak self] ok in
                    Task { @MainActor in
                        guard let self else { return }
                        if ok {
                            self.micEnabled = true
                            self.sendMicConfigureIfSupported(enabled: true)
                            if let dev = self.micDeviceName {
                                self.emitMicNotice(L10n.tr("手机已作为电脑麦克风（{0}）", dev))
                            } else {
                                self.emitMicNotice(L10n.tr("手机已作为电脑麦克风"))
                            }
                        } else {
                            self.audioPlayer.setMicPassthroughActive(false)
                            self.emitMicNotice(L10n.tr("无法启动手机麦克风"))
                        }
                    }
                }
            )
        }
    }

    private func sendMicConfigureIfSupported(enabled: Bool) {
        guard let sessionId = activeSessionId,
              (supportsDesktopStage || stateSnapshot?.micSupported != nil) else {
            return
        }
        let reqId = "host-desktop:cfg:mic:" + UUID().uuidString
        pendingMicRequestId = reqId
        pendingMicDeadlineNs = DispatchTime.now().uptimeNanoseconds &+ 4_000_000_000
        _ = send?(buildHostDesktopConfigureMessage(
            requestId: reqId,
            sessionId: sessionId,
            micEnabled: enabled
        ))
    }

    func toggleVirtualCamera() {
        setCameraEnabled(!cameraEnabled)
    }

    func setClipboardSyncEnabled(_ enabled: Bool) {
        guard clipboardSyncEnabled != enabled else { return }
        clipboardSyncEnabled = enabled
        guard let sessionId = activeSessionId, supportsDesktopStage else { return }
        _ = send?(buildHostDesktopConfigureMessage(
            requestId: "rd-clip-\(UUID().uuidString.prefix(8))",
            sessionId: sessionId,
            clipboardSyncEnabled: enabled
        ))
    }

    func switchCameraFacing() {
        let next: RemoteDesktopCameraFacing = cameraFacing == .front ? .back : .front
        cameraFacing = next
        if cameraEnabled {
            cameraCapturer.switchFacing(next)
            sendCameraConfigureIfSupported(enabled: true, facing: next)
            emitMicNotice(next == .back ? L10n.tr("已切换至后置摄像头") : L10n.tr("已切换至前置摄像头"))
        }
    }

    func setCameraEnabled(_ enabled: Bool) {
        guard cameraEnabled != enabled else { return }
        if !enabled {
            cameraEnabled = false
            cameraCapturer.stop()
            sendCameraConfigureIfSupported(enabled: false, facing: cameraFacing)
            emitMicNotice(L10n.tr("已关闭手机摄像头"))
            return
        }
        guard controlEnabled, stateSnapshot?.policy.allowInput != false else {
            emitMicNotice(L10n.tr("仅查看模式下无法开启手机摄像头"))
            return
        }
        if let snap = stateSnapshot, snap.cameraSupported == false {
            _ = readState()
            emitMicNotice(L10n.tr("正在重新检测电脑端虚拟摄像头…"))
            return
        }
        Task { @MainActor [weak self] in
            guard let self else { return }
            let granted: Bool
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized:
                granted = true
            case .notDetermined:
                granted = await withCheckedContinuation { cont in
                    AVCaptureDevice.requestAccess(for: .video) { ok in
                        cont.resume(returning: ok)
                    }
                }
            default:
                granted = false
            }
            guard granted else {
                self.emitMicNotice(L10n.tr("请在系统设置中允许相机权限"))
                return
            }
            guard self.controlEnabled, self.activeSessionId != nil else { return }
            let facing = self.cameraFacing
            self.cameraCapturer.start(
                facing: facing,
                onFrame: { [weak self] b64, w, h, rot, usedFacing in
                    self?.forwardCapturedCameraFrame(
                        jpegBase64: b64,
                        width: w,
                        height: h,
                        rotation: rot,
                        facing: usedFacing
                    )
                },
                onError: { [weak self] _ in
                    Task { @MainActor in
                        guard let self else { return }
                        self.cameraEnabled = false
                        self.cameraCapturer.stop()
                        self.emitMicNotice(L10n.tr("手机摄像头启动失败，已自动关闭"))
                    }
                },
                completion: { [weak self] ok in
                    Task { @MainActor in
                        guard let self else { return }
                        if ok {
                            self.cameraEnabled = true
                            self.sendCameraConfigureIfSupported(enabled: true, facing: facing)
                            if let dev = self.cameraDeviceName {
                                self.emitMicNotice(L10n.tr("手机已作为电脑摄像头（{0}）", dev))
                            } else {
                                self.emitMicNotice(L10n.tr("手机已作为电脑摄像头"))
                            }
                        } else {
                            self.emitMicNotice(L10n.tr("无法启动手机摄像头"))
                        }
                    }
                }
            )
        }
    }

    private func sendCameraConfigureIfSupported(enabled: Bool, facing: RemoteDesktopCameraFacing) {
        guard let sessionId = activeSessionId,
              (supportsDesktopStage || stateSnapshot?.cameraSupported != nil) else {
            return
        }
        let reqId = "host-desktop:cfg:cam:" + UUID().uuidString
        pendingCameraRequestId = reqId
        pendingCameraDeadlineNs = DispatchTime.now().uptimeNanoseconds &+ 4_000_000_000
        _ = send?(buildHostDesktopConfigureMessage(
            requestId: reqId,
            sessionId: sessionId,
            cameraEnabled: enabled,
            cameraFacing: facing
        ))
    }

    private func forwardCapturedCameraFrame(
        jpegBase64: String,
        width: Int,
        height: Int,
        rotation: Int,
        facing: RemoteDesktopCameraFacing
    ) {
        Task { @MainActor [weak self] in
            guard let self, self.cameraEnabled, let sessionId = self.activeSessionId else { return }
            self.cameraFrameSeq &+= 1
            let msg = buildHostDesktopCameraFrameMessage(
                sessionId: sessionId,
                seq: self.cameraFrameSeq,
                width: width,
                height: height,
                rotation: rotation,
                facing: facing,
                jpegBase64: jpegBase64
            )
            _ = self.send?(msg)
        }
    }

    func sendRepeatedKeyPress(_ key: String, count: Int) {
        guard controlEnabled, let sessionId = activeSessionId, count > 0, !key.isEmpty else { return }
        _ = stickyModifiers.consume()
        var remaining = min(count, 4096)
        while remaining > 0 {
            let batchCount = min(32, remaining)
            let events = Array(repeating: RemoteDesktopInputEvent.key(action: "press", key: key), count: batchCount)
            dispatchRealtimeControl(
                buildHostDesktopInputMessage(sessionId: sessionId, events: events),
                reliable: true
            )
            remaining -= batchCount
        }
    }

    func setAudioEnabled(_ enabled: Bool) {
        guard audioEnabled != enabled else { return }
        audioEnabled = enabled
        audioPlayer.setEnabled(enabled)
        guard let sessionId = activeSessionId else { return }
        let reqId = "host-desktop:cfg:" + UUID().uuidString
        _ = send?(buildHostDesktopConfigureMessage(
            requestId: reqId,
            sessionId: sessionId,
            audioEnabled: enabled
        ))
    }

    func setControlEnabled(_ enabled: Bool) {
        userRequestedViewOnly = !enabled
        if enabled {
            if let stateSnapshot, !stateSnapshot.policy.allowInput {
                statusError = L10n.tr("电脑端未开启远程操控权限")
                controlEnabled = false
                return
            }
            if let stateSnapshot, stateSnapshot.permissions.accessibility == "denied" {
                statusError = L10n.tr("电脑端缺少辅助功能操控权限")
            } else {
                statusError = nil
            }
        } else {
            releaseAllMouseButtons(sendWireEvents: true)
            let wasMicOn = micEnabled
            if wasMicOn {
                micEnabled = false
                micLevel = 0
                pendingMicRequestId = nil
                pendingMicDeadlineNs = 0
                audioPlayer.setMicPassthroughActive(false)
                micCapturer.stop()
            }
            let wasCameraOn = cameraEnabled
            if wasCameraOn {
                cameraEnabled = false
                pendingCameraRequestId = nil
                pendingCameraDeadlineNs = 0
                cameraCapturer.stop()
            }
            stickyModifiers.clear()
            pendingMoveDeltaX = 0
            pendingMoveDeltaY = 0
            moveFlushTask?.cancel()
            moveFlushTask = nil
            cancelFileInput(sendCancel: true)
            controlEnabled = false
            guard let sessionId = activeSessionId else { return }
            let reqId = "host-desktop:cfg:" + UUID().uuidString
            let sendMicOff = wasMicOn && (supportsDesktopStage || stateSnapshot?.micSupported != nil)
            let sendCamOff = wasCameraOn && (supportsDesktopStage || stateSnapshot?.cameraSupported != nil)
            _ = send?(buildHostDesktopConfigureMessage(
                requestId: reqId,
                sessionId: sessionId,
                controlEnabled: false,
                micEnabled: sendMicOff ? false : nil,
                cameraEnabled: sendCamOff ? false : nil
            ))
            return
        }
        controlEnabled = enabled
        guard let sessionId = activeSessionId else { return }
        let reqId = "host-desktop:cfg:" + UUID().uuidString
        _ = send?(buildHostDesktopConfigureMessage(
            requestId: reqId,
            sessionId: sessionId,
            controlEnabled: enabled
        ))
    }

    func setPointerMode(_ mode: RemoteDesktopPointerMode) {
        userPickedPointerMode = true
        if pointerMode != mode {
            releaseMouseButtonsForTargetSwitch()
        }
        pointerMode = mode
    }

    func setDragLocked(_ locked: Bool) {
        setMouseButtonLatched(.left, locked: locked, source: .capsule, openCapsule: false)
    }

    func toggleDragLock() {
        setDragLocked(!dragLocked)
    }

    private var heldMouseKeepaliveTask: Task<Void, Never>?

    func openStageMouseCapsule(
        arming button: RemoteDesktopMouseButton? = nil,
        latching: Bool = false
    ) {
        guard controlEnabled else { return }
        var next = mouseSwitchState
        next.capsuleVisible = true
        if let button {
            if latching {
                next.setLatched(button, source: .capsule, locked: true)
            } else if next.isLatched(button) {
                next.setLatched(button, locked: false)
                next.armedOneShot = nil
            } else {
                let nextArmed: RemoteDesktopMouseButton? = (next.armedOneShot == button) ? nil : button
                next.armedOneShot = nextArmed
                if nextArmed != nil {
                    next.wheelLocked = false
                }
            }
        }
        applyMouseSwitchState(next, sendWireEvents: true)
    }

    @discardableResult
    func armStageOneShotMouseButton(_ button: RemoteDesktopMouseButton) -> RemoteDesktopMouseButton? {
        guard controlEnabled else { return nil }
        var next = mouseSwitchState
        if next.isLatched(button) {
            next.setLatched(button, locked: false)
            next.armedOneShot = nil
            if !next.wheelLocked
                && next.latched.isEmpty
                && next.momentary.isEmpty
                && next.canvasHeld.isEmpty {
                next.capsuleVisible = false
            }
            applyMouseSwitchState(next, sendWireEvents: true)
            return nil
        }
        let nextArmed: RemoteDesktopMouseButton? = (next.armedOneShot == button) ? nil : button
        next.armedOneShot = nextArmed
        if nextArmed != nil {
            next.wheelLocked = false
        } else if !next.wheelLocked
            && next.latched.isEmpty
            && next.momentary.isEmpty
            && next.canvasHeld.isEmpty {
            next.capsuleVisible = false
        }
        applyMouseSwitchState(next, sendWireEvents: true)
        return nextArmed
    }

    func toggleStageMouseCapsule() {
        if mouseSwitchState.capsuleVisible {
            closeStageMouseCapsule()
        } else {
            openStageMouseCapsule()
        }
    }

    @discardableResult
    func setStageWheelLocked(_ locked: Bool, openCapsule: Bool = true) -> Bool {
        if locked {
            guard controlEnabled, activeSessionId != nil else { return false }
        }
        var next = mouseSwitchState
        next.wheelLocked = locked
        if locked {
            next.armedOneShot = nil
            if openCapsule {
                next.capsuleVisible = true
            }
        }
        applyMouseSwitchState(next, sendWireEvents: false)
        return next.wheelLocked
    }

    @discardableResult
    func toggleStageWheelLocked() -> Bool {
        setStageWheelLocked(!mouseSwitchState.wheelLocked, openCapsule: true)
    }

    func closeStageMouseCapsule() {
        var next = mouseSwitchState
        next.capsuleVisible = false
        next.wheelLocked = false
        next.armedOneShot = nil
        next.clearLatched(source: .capsule)
        next.clearMomentary(source: .capsule)
        applyMouseSwitchState(next, sendWireEvents: true)
    }

    func tapStageMouseCapsuleButton(_ button: RemoteDesktopMouseButton) {
        guard controlEnabled else { return }
        if mouseSwitchState.isLatched(button) {
            setMouseButtonLatched(button, locked: false, openCapsule: true)
            return
        }
        if button == .left {
            sendTrackpadClick(button: "left")
            return
        }
        var next = mouseSwitchState
        next.capsuleVisible = true
        let nextArmed: RemoteDesktopMouseButton? = (next.armedOneShot == button) ? nil : button
        next.armedOneShot = nextArmed
        if nextArmed != nil {
            next.wheelLocked = false
        }
        applyMouseSwitchState(next, sendWireEvents: true)
    }

    func setMouseButtonLatched(
        _ button: RemoteDesktopMouseButton,
        locked: Bool,
        source: StageMousePressSource = .capsule,
        openCapsule: Bool = true,
        normX: Double? = nil,
        normY: Double? = nil
    ) {
        if locked {
            guard controlEnabled, activeSessionId != nil else { return }
        }
        if let normX, let normY {
            localCursorNormX = RemoteDesktopInputGeometry.clampNorm(normX)
            localCursorNormY = RemoteDesktopInputGeometry.clampNorm(normY)
            lastLocalMoveNs = DispatchTime.now().uptimeNanoseconds
        }
        var next = mouseSwitchState
        next.setLatched(button, source: source, locked: locked)
        if locked && openCapsule {
            next.capsuleVisible = true
        }
        applyMouseSwitchState(next, sendWireEvents: true)
    }

    func setMouseButtonMomentary(
        _ button: RemoteDesktopMouseButton,
        source: StageMousePressSource = .capsule,
        pressed: Bool
    ) {
        if pressed {
            guard controlEnabled, activeSessionId != nil else { return }
        }
        var next = mouseSwitchState
        next.setMomentary(button, source: source, pressed: pressed)
        if pressed, next.armedOneShot == button {
            next.armedOneShot = nil
        }
        applyMouseSwitchState(next, sendWireEvents: true)
    }

    func noteCanvasTouch(
        active: Bool,
        surface: StagePointerTouchSurface = .canvas,
        beganNewTouch: Bool = false
    ) {
        var next = mouseSwitchState
        let wasSurfaceActive = next.canvasTouchSources.contains(surface)
        if active {
            next.canvasTouchSources.insert(surface)
        } else {
            next.canvasTouchSources.remove(surface)
        }
        if beganNewTouch || (active && !wasSurfaceActive) {
            next.canvasTouchGeneration &+= 1
        }
        if next != mouseSwitchState {
            mouseSwitchState = next
        }
    }

    func setCanvasHeldButton(
        _ button: RemoteDesktopMouseButton,
        pressed: Bool,
        normX: Double? = nil,
        normY: Double? = nil
    ) {
        if pressed {
            guard controlEnabled, activeSessionId != nil else { return }
        }
        if let normX, let normY {
            localCursorNormX = RemoteDesktopInputGeometry.clampNorm(normX)
            localCursorNormY = RemoteDesktopInputGeometry.clampNorm(normY)
            lastLocalMoveNs = DispatchTime.now().uptimeNanoseconds
        }
        var next = mouseSwitchState
        if pressed {
            next.canvasHeld.insert(button)
        } else {
            next.canvasHeld.remove(button)
        }
        applyMouseSwitchState(next, sendWireEvents: true)
    }

    func consumeArmedOneShotButton() -> RemoteDesktopMouseButton? {
        guard let armed = mouseSwitchState.armedOneShot else { return nil }
        var next = mouseSwitchState
        next.armedOneShot = nil
        applyMouseSwitchState(next, sendWireEvents: false)
        return armed
    }

    func completeOneShotMouseGestureIfIdle() {
        var next = mouseSwitchState
        if !next.wheelLocked
            && next.armedOneShot == nil
            && next.latched.isEmpty
            && next.momentary.isEmpty
            && next.canvasHeld.isEmpty {
            next.capsuleVisible = false
            applyMouseSwitchState(next, sendWireEvents: false)
        }
    }

    func releaseCanvasHeldButtons() {
        guard !mouseSwitchState.canvasHeld.isEmpty else { return }
        var next = mouseSwitchState
        next.canvasHeld.removeAll()
        applyMouseSwitchState(next, sendWireEvents: true)
    }

    func releaseMouseButtonsForTargetSwitch() {
        var next = mouseSwitchState
        next.wheelLocked = false
        next.armedOneShot = nil
        next.clearAllLatched()
        next.momentarySources.removeAll()
        next.canvasHeld.removeAll()
        applyMouseSwitchState(next, sendWireEvents: true)
    }

    private func reconcileMouseHoldForStageTargetTransition(
        previousMode: RemoteDesktopStageMode?,
        previousWindowId: String?,
        nextWindowId: String?,
        nextMode: RemoteDesktopStageMode?
    ) {
        guard !mouseSwitchState.heldButtons.isEmpty
            || mouseSwitchState.armedOneShot != nil
            || mouseSwitchState.wheelLocked else {
            return
        }
        let exitedStage = previousMode == .stage && nextMode == .desktop
        let switchedStageWindow = nextMode == .stage && previousWindowId != nil && previousWindowId != nextWindowId
        if exitedStage || switchedStageWindow {
            releaseMouseButtonsForTargetSwitch()
        }
    }

    func releaseAllMouseButtons(sendWireEvents: Bool) {
        heldMouseKeepaliveTask?.cancel()
        heldMouseKeepaliveTask = nil
        applyMouseSwitchState(StageMouseSwitchState(), sendWireEvents: sendWireEvents)
    }

    private var lastReliableHeldInputUptime: TimeInterval? = nil
    nonisolated private static let heldMouseLeaseRenewIntervalSec: TimeInterval = 5.0

    private func activeModifiersForDiscreteInput() -> [RemoteDesktopModifier] {
        if mouseSwitchState.heldButtons.isEmpty {
            return stickyModifiers.consume()
        }
        return stickyModifiers.orderedList
    }

    private func applyMouseSwitchState(_ next: StageMouseSwitchState, sendWireEvents: Bool) {
        let prev = mouseSwitchState
        if prev == next {
            let expectedLock = next.dragLocked
            if dragLocked != expectedLock {
                dragLocked = expectedLock
            }
            return
        }
        let prevHeld = prev.heldButtons
        let nextHeld = next.heldButtons
        let newlyPressed = RemoteDesktopMouseButton.pressOrder.filter { nextHeld.contains($0) && !prevHeld.contains($0) }
        let newlyReleased = RemoteDesktopMouseButton.releaseOrder.filter { prevHeld.contains($0) && !nextHeld.contains($0) }

        if sendWireEvents, controlEnabled, activeSessionId != nil, (!newlyPressed.isEmpty || !newlyReleased.isEmpty) {
            flushPendingTrackpadMove()
        }

        mouseSwitchState = next
        let nextDragLocked = next.dragLocked
        if dragLocked != nextDragLocked {
            dragLocked = nextDragLocked
        }
        if nextHeld.isEmpty {
            lastReliableHeldInputUptime = nil
        } else if prevHeld.isEmpty && lastReliableHeldInputUptime == nil {
            lastReliableHeldInputUptime = monotonicUptime()
        }

        if sendWireEvents, controlEnabled, let sessionId = activeSessionId, (!newlyPressed.isEmpty || !newlyReleased.isEmpty) {
            var events: [RemoteDesktopInputEvent] = []
            let downMods = stickyModifiers.orderedList
            for btn in newlyPressed {
                events.append(.mouse(
                    action: "down",
                    button: btn.wireName,
                    displayId: activeDisplay?.id,
                    normX: localCursorNormX,
                    normY: localCursorNormY,
                    modifiers: downMods,
                    includeEmptyModifiers: true
                ))
            }
            let upMods = nextHeld.isEmpty ? stickyModifiers.consume() : stickyModifiers.orderedList
            for btn in newlyReleased {
                events.append(.mouse(
                    action: "up",
                    button: btn.wireName,
                    displayId: activeDisplay?.id,
                    normX: localCursorNormX,
                    normY: localCursorNormY,
                    modifiers: upMods,
                    includeEmptyModifiers: true
                ))
            }
            lastLocalMoveNs = DispatchTime.now().uptimeNanoseconds
            dispatchRealtimeControl(buildHostDesktopInputMessage(sessionId: sessionId, events: events), reliable: true)
        }

        syncHeldMouseKeepaliveTask()
    }

    @discardableResult
    func sendHeldMouseLeaseKeepaliveIfDue(
        nowUptime: TimeInterval? = nil,
        leaseIntervalSec: TimeInterval = RemoteDesktopController.heldMouseLeaseRenewIntervalSec
    ) -> Bool {
        guard !mouseSwitchState.heldButtons.isEmpty,
              controlEnabled,
              let sessionId = activeSessionId else {
            return false
        }
        let now = nowUptime ?? monotonicUptime()
        if let last = lastReliableHeldInputUptime, now - last < leaseIntervalSec {
            return false
        }
        let ev: RemoteDesktopInputEvent = .mouse(
            action: "move",
            displayId: activeDisplay?.id,
            normX: localCursorNormX,
            normY: localCursorNormY,
            modifiers: stickyModifiers.orderedList,
            includeEmptyModifiers: true
        )
        let payload = buildHostDesktopInputMessage(sessionId: sessionId, events: [ev])
        let sentOk = send?(payload) ?? false
        if sentOk {
            lastReliableHeldInputUptime = now
        }
        return sentOk
    }

    private func syncHeldMouseKeepaliveTask() {
        if mouseSwitchState.heldButtons.isEmpty || !controlEnabled || activeSessionId == nil {
            heldMouseKeepaliveTask?.cancel()
            heldMouseKeepaliveTask = nil
            return
        }
        guard heldMouseKeepaliveTask == nil else { return }
        heldMouseKeepaliveTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self,
                      !self.mouseSwitchState.heldButtons.isEmpty,
                      self.controlEnabled,
                      self.activeSessionId != nil else {
                    break
                }
                let elapsed: TimeInterval
                if let last = self.lastReliableHeldInputUptime {
                    elapsed = max(0, self.monotonicUptime() - last)
                } else {
                    elapsed = Self.heldMouseLeaseRenewIntervalSec
                }
                let remainingSec = Self.heldMouseLeaseRenewIntervalSec - elapsed
                if remainingSec > 0.05 {
                    let sleepMs = max(100, Int((remainingSec * 1000.0).rounded(.up)))
                    try? await Task.sleep(for: .milliseconds(sleepMs))
                    guard !Task.isCancelled else { break }
                }
                if !self.sendHeldMouseLeaseKeepaliveIfDue() {
                    try? await Task.sleep(for: .milliseconds(250))
                }
            }
            self?.heldMouseKeepaliveTask = nil
        }
    }

    private func syncLiveHeldMouseModifiersOnChange() {
        guard controlEnabled,
              let sessionId = activeSessionId,
              !mouseSwitchState.heldButtons.isEmpty else {
            return
        }
        flushPendingTrackpadMove()
        lastLocalMoveNs = DispatchTime.now().uptimeNanoseconds
        let ev: RemoteDesktopInputEvent = .mouse(
            action: "move",
            displayId: activeDisplay?.id,
            normX: localCursorNormX,
            normY: localCursorNormY,
            modifiers: stickyModifiers.orderedList,
            includeEmptyModifiers: true
        )
        dispatchRealtimeControl(buildHostDesktopInputMessage(sessionId: sessionId, events: [ev]), reliable: true)
    }

    func toggleModifier(_ modifier: RemoteDesktopModifier) {
        if !mouseSwitchState.heldButtons.isEmpty {
            flushPendingTrackpadMove()
        }
        stickyModifiers.toggle(modifier)
        syncLiveHeldMouseModifiersOnChange()
    }

    func toggleLockModifier(_ modifier: RemoteDesktopModifier) {
        if !mouseSwitchState.heldButtons.isEmpty {
            flushPendingTrackpadMove()
        }
        stickyModifiers.toggleLock(modifier)
        syncLiveHeldMouseModifiersOnChange()
    }

    func clearAllModifiers() {
        if !mouseSwitchState.heldButtons.isEmpty {
            flushPendingTrackpadMove()
        }
        stickyModifiers.clear()
        syncLiveHeldMouseModifiersOnChange()
    }

    // MARK: - Input Dispatch

    func sendTrackpadMove(viewDelta: CGSize, videoRectSize: CGSize) {
        guard controlEnabled, activeSessionId != nil else { return }
        let dispSize: CGSize
        if let disp = activeDisplay {
            dispSize = CGSize(width: disp.width, height: disp.height)
        } else if frameSize.width > 0 && frameSize.height > 0 {
            dispSize = frameSize
        } else {
            dispSize = videoRectSize
        }

        let step = RemoteDesktopInputGeometry.advanceTrackpadCursor(
            normX: localCursorNormX,
            normY: localCursorNormY,
            viewDelta: viewDelta,
            videoRectSize: videoRectSize,
            displaySize: dispSize
        )
        localCursorNormX = step.nextNormX
        localCursorNormY = step.nextNormY
        lastLocalMoveNs = DispatchTime.now().uptimeNanoseconds

        pendingMoveDeltaX = RemoteDesktopInputGeometry.clampDelta(pendingMoveDeltaX + step.logicalDeltaX)
        pendingMoveDeltaY = RemoteDesktopInputGeometry.clampDelta(pendingMoveDeltaY + step.logicalDeltaY)

        let now = lastLocalMoveNs
        let moveIntervalNs: UInt64 = canUseDirectUdpControl ? 8_000_000 : 14_000_000
        if now - lastMoveSentNs >= moveIntervalNs {
            flushPendingTrackpadMove()
        } else if moveFlushTask == nil {
            let sleepMs: Int = canUseDirectUdpControl ? 8 : 15
            moveFlushTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(sleepMs))
                guard !Task.isCancelled else { return }
                self?.moveFlushTask = nil
                self?.flushPendingTrackpadMove()
            }
        }
    }

    private func takePendingMoveEvent() -> RemoteDesktopInputEvent? {
        moveFlushTask?.cancel()
        moveFlushTask = nil
        let dx = pendingMoveDeltaX
        let dy = pendingMoveDeltaY
        pendingMoveDeltaX = 0
        pendingMoveDeltaY = 0
        guard abs(dx) >= 0.05 || abs(dy) >= 0.05 else { return nil }
        lastMoveSentNs = DispatchTime.now().uptimeNanoseconds
        let hasHeld = !mouseSwitchState.heldButtons.isEmpty
        let heldMods = hasHeld ? stickyModifiers.orderedList : []
        return .mouse(
            action: "move",
            displayId: activeDisplay?.id,
            normX: localCursorNormX,
            normY: localCursorNormY,
            deltaX: dx,
            deltaY: dy,
            modifiers: heldMods,
            includeEmptyModifiers: hasHeld
        )
    }

    private func flushPendingTrackpadMove() {
        guard let sessionId = activeSessionId, let ev = takePendingMoveEvent() else { return }
        dispatchRealtimeControl(buildHostDesktopInputMessage(sessionId: sessionId, events: [ev]), reliable: false)
    }

    private func resolveDiscreteClickAgainstHeldButtons(
        button: String,
        normX: Double? = nil,
        normY: Double? = nil
    ) -> Bool {
        guard let parsed = RemoteDesktopMouseButton(rawValue: button.lowercased()),
              mouseSwitchState.heldButtons.contains(parsed) else {
            return false
        }
        flushPendingTrackpadMove()
        if mouseSwitchState.isLatched(parsed),
           !mouseSwitchState.isMomentary(parsed),
           !mouseSwitchState.canvasHeld.contains(parsed) {
            setMouseButtonLatched(
                parsed,
                locked: false,
                openCapsule: mouseSwitchState.capsuleVisible,
                normX: normX,
                normY: normY
            )
        }
        return true
    }

    func sendTrackpadClick(button: String = "left", doubleClick: Bool = false) {
        guard controlEnabled, let sessionId = activeSessionId else { return }
        if resolveDiscreteClickAgainstHeldButtons(button: button) {
            return
        }
        // Click embeds authoritative localCursorNormX/Y; clear any pending move so no stale move races it.
        moveFlushTask?.cancel()
        moveFlushTask = nil
        pendingMoveDeltaX = 0
        pendingMoveDeltaY = 0
        lastLocalMoveNs = DispatchTime.now().uptimeNanoseconds
        let mods = activeModifiersForDiscreteInput()
        let clickEv: RemoteDesktopInputEvent = .mouse(
            action: doubleClick ? "double_click" : "click",
            button: button,
            displayId: activeDisplay?.id,
            normX: localCursorNormX,
            normY: localCursorNormY,
            modifiers: mods
        )
        dispatchRealtimeControl(buildHostDesktopInputMessage(sessionId: sessionId, events: [clickEv]), reliable: true)
    }

    func sendTrackpadScroll(
        deltaX: Double,
        deltaY: Double,
        scrollPhase: StageScrollPhase? = nil,
        normX: Double? = nil,
        normY: Double? = nil,
        velocityX: Double? = nil,
        velocityY: Double? = nil
    ) {
        guard controlEnabled, let sessionId = activeSessionId else { return }
        let clampedX = RemoteDesktopInputGeometry.clampDelta(deltaX)
        let clampedY = RemoteDesktopInputGeometry.clampDelta(deltaY)
        let isLifecyclePhase = scrollPhase == .began || scrollPhase == .ended || scrollPhase == .cancelled
        guard isLifecyclePhase || abs(clampedX) >= 0.25 || abs(clampedY) >= 0.25 else { return }
        let targetNormX = RemoteDesktopInputGeometry.clampNorm(normX ?? localCursorNormX)
        let targetNormY = RemoteDesktopInputGeometry.clampNorm(normY ?? localCursorNormY)
        if normX != nil || normY != nil {
            localCursorNormX = targetNormX
            localCursorNormY = targetNormY
            lastLocalMoveNs = DispatchTime.now().uptimeNanoseconds
        }
        let sendVelX = (supportsDesktopMomentum && scrollPhase == .ended) ? velocityX : nil
        let sendVelY = (supportsDesktopMomentum && scrollPhase == .ended) ? velocityY : nil
        let ev: RemoteDesktopInputEvent = .mouse(
            action: "scroll",
            displayId: activeDisplay?.id,
            normX: targetNormX,
            normY: targetNormY,
            scrollX: clampedX,
            scrollY: clampedY,
            scrollPhase: scrollPhase,
            modifiers: stickyModifiers.orderedList,
            velocityX: sendVelX,
            velocityY: sendVelY
        )
        let isBoundaryPhase = scrollPhase == .began || scrollPhase == .ended || scrollPhase == .cancelled
        dispatchRealtimeControl(buildHostDesktopInputMessage(sessionId: sessionId, events: [ev]), reliable: isBoundaryPhase)
    }

    func sendMouseDragMove(
        button: String = "left",
        normX: Double? = nil,
        normY: Double? = nil
    ) {
        guard controlEnabled, let sessionId = activeSessionId else { return }
        moveFlushTask?.cancel()
        moveFlushTask = nil
        pendingMoveDeltaX = 0
        pendingMoveDeltaY = 0
        let clampedX = RemoteDesktopInputGeometry.clampNorm(normX ?? localCursorNormX)
        let clampedY = RemoteDesktopInputGeometry.clampNorm(normY ?? localCursorNormY)
        localCursorNormX = clampedX
        localCursorNormY = clampedY
        lastLocalMoveNs = DispatchTime.now().uptimeNanoseconds
        let hasHeld = !mouseSwitchState.heldButtons.isEmpty
        let ev: RemoteDesktopInputEvent = .mouse(
            action: "move",
            button: button,
            displayId: activeDisplay?.id,
            normX: clampedX,
            normY: clampedY,
            modifiers: stickyModifiers.orderedList,
            includeEmptyModifiers: hasHeld
        )
        dispatchRealtimeControl(buildHostDesktopInputMessage(sessionId: sessionId, events: [ev]), reliable: false)
    }

    private var pendingTouchMovePoints: [RemoteDesktopTouchPoint]?
    private var lastTouchMoveSentNs: UInt64 = 0
    private var touchMoveFlushTask: Task<Void, Never>?

    func sendDirectTap(normX: Double, normY: Double, button: String = "left", doubleClick: Bool = false) {
        guard controlEnabled, let sessionId = activeSessionId else { return }
        let clampedX = RemoteDesktopInputGeometry.clampNorm(normX)
        let clampedY = RemoteDesktopInputGeometry.clampNorm(normY)
        if resolveDiscreteClickAgainstHeldButtons(button: button, normX: clampedX, normY: clampedY) {
            return
        }
        localCursorNormX = clampedX
        localCursorNormY = clampedY
        lastLocalMoveNs = DispatchTime.now().uptimeNanoseconds
        let mods = activeModifiersForDiscreteInput()
        let ev: RemoteDesktopInputEvent = .mouse(
            action: doubleClick ? "double_click" : "click",
            button: button,
            displayId: activeDisplay?.id,
            normX: clampedX,
            normY: clampedY,
            modifiers: mods
        )
        dispatchRealtimeControl(buildHostDesktopInputMessage(sessionId: sessionId, events: [ev]), reliable: true)
    }

    func sendTouchInput(action: String, touches: [RemoteDesktopTouchPoint]) {
        guard controlEnabled, let sessionId = activeSessionId, !touches.isEmpty else { return }
        if let first = touches.first {
            localCursorNormX = RemoteDesktopInputGeometry.clampNorm(first.normX)
            localCursorNormY = RemoteDesktopInputGeometry.clampNorm(first.normY)
            lastLocalMoveNs = DispatchTime.now().uptimeNanoseconds
        }
        if action == "move" {
            pendingTouchMovePoints = Array(touches.prefix(10))
            let now = DispatchTime.now().uptimeNanoseconds
            let intervalNs: UInt64 = canUseDirectUdpControl ? 8_000_000 : 12_000_000
            if now - lastTouchMoveSentNs >= intervalNs {
                flushPendingTouchMove()
            } else if touchMoveFlushTask == nil {
                let sleepMs: Int = canUseDirectUdpControl ? 8 : 12
                touchMoveFlushTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .milliseconds(sleepMs))
                    guard !Task.isCancelled else { return }
                    self?.touchMoveFlushTask = nil
                    self?.flushPendingTouchMove()
                }
            }
            return
        }
        touchMoveFlushTask?.cancel()
        touchMoveFlushTask = nil
        pendingTouchMovePoints = nil
        let ev: RemoteDesktopInputEvent = .touch(
            action: action,
            displayId: activeDisplay?.id,
            touches: Array(touches.prefix(10))
        )
        dispatchRealtimeControl(buildHostDesktopInputMessage(sessionId: sessionId, events: [ev]), reliable: true)
    }

    private func flushPendingTouchMove() {
        guard controlEnabled, let sessionId = activeSessionId, let pts = pendingTouchMovePoints, !pts.isEmpty else {
            pendingTouchMovePoints = nil
            return
        }
        pendingTouchMovePoints = nil
        lastTouchMoveSentNs = DispatchTime.now().uptimeNanoseconds
        let ev: RemoteDesktopInputEvent = .touch(
            action: "move",
            displayId: activeDisplay?.id,
            touches: pts
        )
        dispatchRealtimeControl(buildHostDesktopInputMessage(sessionId: sessionId, events: [ev]), reliable: false)
    }

    func sendKeyPress(_ key: String, explicitModifiers: [RemoteDesktopModifier]? = nil) {
        guard controlEnabled, let sessionId = activeSessionId, !key.isEmpty else { return }
        let mods = explicitModifiers ?? activeModifiersForDiscreteInput()
        let ev: RemoteDesktopInputEvent = .key(action: "press", key: key, modifiers: mods)
        dispatchRealtimeControl(buildHostDesktopInputMessage(sessionId: sessionId, events: [ev]), reliable: true)
    }

    var primaryShortcutModifier: RemoteDesktopModifier {
        ((stateSnapshot?.platform ?? "darwin") == "darwin") ? .meta : .ctrl
    }

    func sendShortcut(_ item: RemoteDesktopShortcutItem) {
        if item.id == "copy" {
            _ = copySelectionAndSyncClipboard()
            return
        }
        sendKeyPress(item.key, explicitModifiers: item.modifiers)
    }

    func sendShortcut(_ kind: String) {
        if kind == "copy" {
            _ = copySelectionAndSyncClipboard()
            return
        }
        let isMac = (stateSnapshot?.platform ?? "darwin") == "darwin"
        if let matched = remoteDesktopShortcuts(isMacHost: isMac).first(where: { $0.id == kind }) {
            sendShortcut(matched)
        }
    }

    func sendText(_ text: String) {
        guard controlEnabled, let sessionId = activeSessionId, !text.isEmpty else { return }
        if text.count == 1,
           let scalar = text.unicodeScalars.first,
           remoteDesktopShouldInterceptImeScalar(scalar, stickyModifiers: stickyModifiers) {
            if scalar.value == 0x20 {
                sendKeyPress("Space")
            } else {
                sendKeyPress(text.lowercased())
            }
            return
        }
        let normalized = text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        if normalized == "\n" {
            sendKeyPress("Enter")
            return
        }
        if mouseSwitchState.heldButtons.isEmpty {
            _ = stickyModifiers.consume()
        }
        if normalized.contains("\n") {
            _ = writeHostClipboardAndPaste(normalized)
            return
        }
        let events = buildRemoteDesktopTextEvents(normalized)
        var offset = 0
        while offset < events.count {
            let end = min(events.count, offset + 32)
            dispatchRealtimeControl(
                buildHostDesktopInputMessage(sessionId: sessionId, events: Array(events[offset..<end])),
                reliable: true
            )
            offset = end
        }
    }

    // MARK: - Clipboard Sync

    @discardableResult
    func readHostClipboard() -> Bool {
        guard let sessionId = activeSessionId else { return false }
        let reqId = "host-desktop:clip:" + UUID().uuidString
        pendingClipboardRequests[reqId] = "read"
        clipboardBusy = true
        let ok = send?(buildHostDesktopClipboardMessage(requestId: reqId, sessionId: sessionId, action: "read")) ?? false
        if !ok {
            pendingClipboardRequests.removeValue(forKey: reqId)
            clipboardBusy = false
        }
        return ok
    }

    @discardableResult
    func writeHostClipboardFromSystem() -> Bool {
        guard let text = readSystemClipboard?(), !text.isEmpty else {
            showClipboardNotice(L10n.tr("手机剪贴板为空"))
            return false
        }
        return writeHostClipboard(text)
    }

    @discardableResult
    func copySelectionAndSyncClipboard(delayMs: UInt64 = 110) -> Bool {
        guard controlEnabled, activeSessionId != nil else { return false }
        sendKeyPress("c", explicitModifiers: [primaryShortcutModifier])
        copySyncReadTask?.cancel()
        let clampedMs = min(1_000, delayMs)
        if clampedMs == 0 {
            return enqueueCopySyncClipboardRead()
        }
        copySyncReadTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: clampedMs * 1_000_000)
            guard !Task.isCancelled, let self else { return }
            _ = self.enqueueCopySyncClipboardRead()
        }
        return true
    }

    @discardableResult
    private func enqueueCopySyncClipboardRead() -> Bool {
        guard let sessionId = activeSessionId else { return false }
        let reqId = "host-desktop:clip:" + UUID().uuidString
        pendingClipboardRequests[reqId] = "copy_sync"
        clipboardBusy = true
        let ok = send?(buildHostDesktopClipboardMessage(requestId: reqId, sessionId: sessionId, action: "read")) ?? false
        if !ok {
            pendingClipboardRequests.removeValue(forKey: reqId)
            clipboardBusy = !pendingClipboardRequests.isEmpty
        }
        return ok
    }

    @discardableResult
    func writeHostClipboardFromSystemAndPaste() -> Bool {
        guard let text = readSystemClipboard?(), !text.isEmpty else {
            showClipboardNotice(L10n.tr("手机剪贴板为空"))
            return false
        }
        return writeHostClipboardAndPaste(text)
    }

    @discardableResult
    func writeHostClipboardAndPaste(_ text: String) -> Bool {
        guard controlEnabled, let sessionId = activeSessionId else { return false }
        let reqId = "host-desktop:clip:" + UUID().uuidString
        pendingClipboardRequests[reqId] = "write_and_paste"
        clipboardBusy = true
        let ok = send?(buildHostDesktopClipboardMessage(requestId: reqId, sessionId: sessionId, action: "write", text: text)) ?? false
        if !ok {
            pendingClipboardRequests.removeValue(forKey: reqId)
            clipboardBusy = !pendingClipboardRequests.isEmpty
        }
        return ok
    }

    @discardableResult
    func writeHostClipboard(_ text: String) -> Bool {
        guard controlEnabled, let sessionId = activeSessionId else { return false }
        let reqId = "host-desktop:clip:" + UUID().uuidString
        pendingClipboardRequests[reqId] = "write"
        clipboardBusy = true
        let ok = send?(buildHostDesktopClipboardMessage(requestId: reqId, sessionId: sessionId, action: "write", text: text)) ?? false
        if !ok {
            pendingClipboardRequests.removeValue(forKey: reqId)
            clipboardBusy = false
        }
        return ok
    }

    // MARK: - Mobile File & Image Input -> Remote Input Box

    func cancelFileInput(sendCancel: Bool = true) {
        if let active = activeFileUpload {
            activeFileUpload = nil
            let uid = active.uploadId
            active.finish(.failure(CancellationError()))
            if sendCancel, let uid, !uid.isEmpty {
                _ = send?([
                    "type": "file.upload.cancel",
                    "protocolVersion": orbisProtocolVersion,
                    "uploadId": uid,
                ])
            }
        }
        fileInputTask?.cancel()
        fileInputTask = nil
        fileInputBusy = false
        fileInputLabel = nil
        fileInputProgress = nil
    }

    private nonisolated static func sanitizeDesktopWireFileName(_ raw: String) -> String {
        var scalars: [UnicodeScalar] = []
        scalars.reserveCapacity(raw.unicodeScalars.count)
        for s in raw.unicodeScalars {
            if s.value < 0x20 || s.value == 0x7F || s == "/" || s == "\\" || s == ":" {
                scalars.append("_")
            } else {
                scalars.append(s)
            }
        }
        var cleaned = String(String.UnicodeScalarView(scalars)).trimmingCharacters(in: .whitespacesAndNewlines)
        while cleaned.hasSuffix(".") || cleaned.hasSuffix(" ") {
            cleaned.removeLast()
        }
        if cleaned.isEmpty || cleaned == "." || cleaned == ".." {
            cleaned = "orbis-input.dat"
        }
        if cleaned.utf8.count <= 200 {
            return cleaned
        }
        let ns = cleaned as NSString
        let ext = ns.pathExtension
        let suffix = (!ext.isEmpty && ext.utf8.count <= 31) ? ".\(ext)" : ""
        let stemSource = suffix.isEmpty ? cleaned : ns.deletingPathExtension
        var stem = ""
        for ch in stemSource {
            if (stem.utf8.count + String(ch).utf8.count + suffix.utf8.count) > 200 {
                break
            }
            stem.append(ch)
        }
        return (stem.isEmpty ? "file" : stem) + suffix
    }

    private nonisolated static func prepareStagedFileOnDisk(
        item: RemoteDesktopStagedInputFile,
        isWindowsHost: Bool
    ) throws -> (url: URL, name: String, mime: String?, size: Int64, sha256: String, extraCleanup: URL?) {
        let ext = item.fileURL.pathExtension.lowercased()
        var workingURL = item.fileURL
        var workingName = sanitizeDesktopWireFileName(item.displayName)
        var workingMime = item.mimeType
        var extraCleanup: URL? = nil

        if isWindowsHost && (ext == "heic" || ext == "heif" || workingMime?.lowercased() == "image/heic" || workingMime?.lowercased() == "image/heif") {
            if let src = CGImageSourceCreateWithURL(item.fileURL as CFURL, nil) {
                let rawImage = CGImageSourceCreateImageAtIndex(src, 0, nil)
                let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any]
                let pw = (props?[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? rawImage?.width ?? 0
                let ph = (props?[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? rawImage?.height ?? 0
                let maxDim = max(pw, ph)
                var opts: [CFString: Any] = [
                    kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceCreateThumbnailWithTransform: true,
                    kCGImageSourceShouldCacheImmediately: true,
                ]
                if maxDim > 0 {
                    opts[kCGImageSourceThumbnailMaxPixelSize] = maxDim
                }
                let orientedImage = maxDim > 0 ? CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) : nil
                if let cg = orientedImage ?? rawImage {
                    let stem = (workingName as NSString).deletingPathExtension
                    let jpegName = sanitizeDesktopWireFileName((stem.isEmpty ? "photo" : stem) + ".jpg")
                    let outURL = FileManager.default.temporaryDirectory
                        .appendingPathComponent("orbis-rd-win-\(UUID().uuidString)-\(jpegName)")
                    if let dest = CGImageDestinationCreateWithURL(outURL as CFURL, UTType.jpeg.identifier as CFString, 1, nil) {
                        let destOpts: [CFString: Any] = [
                            kCGImageDestinationLossyCompressionQuality: 0.90,
                        ]
                        CGImageDestinationAddImage(dest, cg, destOpts as CFDictionary)
                        if CGImageDestinationFinalize(dest) {
                            workingURL = outURL
                            workingName = jpegName
                            workingMime = "image/jpeg"
                            extraCleanup = outURL
                        }
                    }
                }
            }
        }

        let attrs = try FileManager.default.attributesOfItem(atPath: workingURL.path)
        let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
        guard size > 0, size <= 100 * 1024 * 1024 else {
            if let extraCleanup { try? FileManager.default.removeItem(at: extraCleanup) }
            throw NSError(
                domain: "OrbisRemoteDesktop",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: size > 100 * 1024 * 1024 ? L10n.tr("文件超过 100 MB 上限") : L10n.tr("文件输入失败")]
            )
        }

        let handle = try FileHandle(forReadingFrom: workingURL)
        defer { try? handle.close() }
        var hasher = SHA256()
        while true {
            let chunk = try handle.read(upToCount: 64 * 1024) ?? Data()
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        let sha = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        return (workingURL, workingName, workingMime, size, sha, extraCleanup)
    }

    private nonisolated static func readFileSlice(url: URL, offset: Int64, length: Int) throws -> Data {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        try handle.seek(toOffset: UInt64(offset))
        let data = try handle.read(upToCount: length) ?? Data()
        guard data.count == length else {
            throw NSError(domain: "OrbisRemoteDesktop", code: 2, userInfo: [NSLocalizedDescriptionKey: L10n.tr("文件输入失败")])
        }
        return data
    }

    func sendFilesToRemoteInput(
        _ files: [RemoteDesktopStagedInputFile],
        pasteMode: String = "auto",
        completion: ((Result<[String], Error>) -> Void)? = nil
    ) {
        let cleanupInputFiles: ([URL]) -> Void = { urls in
            DispatchQueue.global(qos: .utility).async {
                for url in urls {
                    try? FileManager.default.removeItem(at: url)
                }
            }
        }
        let allInputCleanups = files.flatMap(\.cleanupURLs)
        let policyBlocksInput = (stateSnapshot?.policy.enabled == false) || (stateSnapshot?.policy.allowInput == false)
        let readyNow = isReady?() ?? true
        if userRequestedViewOnly || policyBlocksInput || (!screenMounted && (!controlEnabled || activeSessionId == nil || !readyNow)) {
            cleanupInputFiles(allInputCleanups)
            let err = NSError(domain: "OrbisRemoteDesktop", code: 3, userInfo: [NSLocalizedDescriptionKey: L10n.tr("请先开启操控模式")])
            showClipboardNotice(err.localizedDescription)
            completion?(.failure(err))
            return
        }
        let bounded = Array(files.prefix(16))
        guard !bounded.isEmpty else {
            cleanupInputFiles(allInputCleanups)
            let err = NSError(domain: "OrbisRemoteDesktop", code: 4, userInfo: [NSLocalizedDescriptionKey: L10n.tr("文件输入失败")])
            completion?(.failure(err))
            return
        }
        if fileInputBusy {
            cancelFileInput(sendCancel: true)
        }

        fileInputBusy = true
        fileInputLabel = bounded[0].displayName
        fileInputProgress = 0.0
        statusError = nil

        fileInputTask = Task { @MainActor [weak self] in
            var extraCleanups: [URL] = []
            defer {
                cleanupInputFiles(allInputCleanups + extraCleanups)
            }
            guard let self else { return }
            do {
                var resolvedSessionId = self.activeSessionId
                if resolvedSessionId == nil || !self.controlEnabled || !(self.isReady?() ?? true) {
                    let deadline = Date().addingTimeInterval(12.0)
                    while Date() < deadline {
                        try Task.checkCancellation()
                        if self.userRequestedViewOnly || self.stateSnapshot?.policy.allowInput == false || self.stateSnapshot?.policy.enabled == false {
                            throw NSError(domain: "OrbisRemoteDesktop", code: 3, userInfo: [NSLocalizedDescriptionKey: L10n.tr("请先开启操控模式")])
                        }
                        if (self.isReady?() ?? true) && self.activeSessionId == nil && !self.isStarting && self.screenMounted {
                            _ = self.startSession()
                        }
                        if (self.isReady?() ?? true),
                           let sid = self.activeSessionId,
                           self.controlEnabled,
                           (self.isStreaming || self.stateSnapshot?.activeSessionId == sid) {
                            resolvedSessionId = sid
                            break
                        }
                        try await Task.sleep(for: .milliseconds(100))
                    }
                }
                guard let sessionId = resolvedSessionId ?? self.activeSessionId,
                      self.controlEnabled,
                      (self.isReady?() ?? true) else {
                    throw NSError(domain: "OrbisRemoteDesktop", code: 3, userInfo: [NSLocalizedDescriptionKey: L10n.tr("请先开启操控模式")])
                }

                let isWin = (self.stateSnapshot?.platform == "win32")
                let prepared = try await Task.detached(priority: .userInitiated) {
                    var list: [(url: URL, name: String, mime: String?, size: Int64, sha256: String, extraCleanup: URL?)] = []
                    for item in bounded {
                        try Task.checkCancellation()
                        list.append(try Self.prepareStagedFileOnDisk(item: item, isWindowsHost: isWin))
                    }
                    return list
                }.value
                extraCleanups = prepared.compactMap(\.extraCleanup)

                let totalBytes = max(1, prepared.reduce(Int64(0)) { $0 + $1.size })
                var completedBytes: Int64 = 0
                var verifiedPaths: [String] = []

                for entry in prepared {
                    try Task.checkCancellation()
                    guard self.controlEnabled, self.activeSessionId == sessionId else {
                        throw NSError(domain: "OrbisRemoteDesktop", code: 5, userInfo: [NSLocalizedDescriptionKey: L10n.tr("远程桌面未连接")])
                    }
                    let reqId = "host-desktop:upload:" + UUID().uuidString.lowercased()
                    let active = ActiveDesktopFileUpload(
                        requestId: reqId,
                        fileURL: entry.url,
                        displayName: entry.name,
                        size: entry.size,
                        sha256: entry.sha256,
                        priorBatchBytes: completedBytes,
                        totalBatchBytes: totalBytes
                    )
                    self.activeFileUpload = active
                    self.fileInputLabel = entry.name
                    self.fileInputProgress = min(0.99, Double(completedBytes) / Double(totalBytes))

                    let targetDir = self.stateSnapshot?.uploadDirectory ?? "/orbis-desktop-uploads"
                    var initMsg: [String: Any] = [
                        "type": "file.upload.init",
                        "protocolVersion": orbisProtocolVersion,
                        "requestId": reqId,
                        "runtimeId": remoteDesktopBinaryRuntimeId,
                        "directory": targetDir,
                        "fileName": entry.name,
                        "size": entry.size,
                        "sha256": entry.sha256,
                    ]
                    if let mime = entry.mime, !mime.isEmpty {
                        initMsg["mimeType"] = mime
                    }
                    guard self.send?(initMsg) == true else {
                        self.activeFileUpload = nil
                        throw NSError(domain: "OrbisRemoteDesktop", code: 6, userInfo: [NSLocalizedDescriptionKey: L10n.tr("文件输入失败")])
                    }

                    let watchdog = Task { @MainActor [weak self, weak active] in
                        while !Task.isCancelled {
                            try? await Task.sleep(for: .seconds(2))
                            guard let self, let active, self.activeFileUpload === active else { return }
                            if Date().timeIntervalSince(active.lastActivityAt) > 45 {
                                if let uid = active.uploadId {
                                    _ = self.send?(["type": "file.upload.cancel", "protocolVersion": orbisProtocolVersion, "uploadId": uid])
                                }
                                active.finish(.failure(NSError(domain: "OrbisRemoteDesktop", code: 7, userInfo: [NSLocalizedDescriptionKey: L10n.tr("文件输入失败")])))
                                return
                            }
                        }
                    }
                    let uploadOutcome: Result<String, Error> = await withCheckedContinuation { cont in
                        if let settled = active.settledResult {
                            cont.resume(returning: settled)
                        } else {
                            active.continuation = cont
                        }
                    }
                    watchdog.cancel()
                    self.activeFileUpload = nil

                    let remotePath = try uploadOutcome.get()
                    verifiedPaths.append(remotePath)
                    completedBytes += entry.size
                }

                self.fileInputProgress = 1.0
                let clipReqId = "host-desktop:clip:files:" + UUID().uuidString.lowercased()
                let pasteOutcome: Result<[String], Error> = await withCheckedContinuation { cont in
                    self.pendingClipboardRequests[clipReqId] = pasteMode == "path_text" ? "write_files_path" : "write_files"
                    self.pendingFilePasteCompletions[clipReqId] = { res in cont.resume(returning: res) }
                    self.clipboardBusy = true
                    let ok = self.send?(buildHostDesktopClipboardMessage(
                        requestId: clipReqId,
                        sessionId: sessionId,
                        action: "write_files",
                        paths: verifiedPaths,
                        paste: pasteMode != "clipboard_only",
                        pasteMode: pasteMode
                    )) ?? false
                    if !ok {
                        self.pendingClipboardRequests.removeValue(forKey: clipReqId)
                        let cb = self.pendingFilePasteCompletions.removeValue(forKey: clipReqId)
                        self.clipboardBusy = !self.pendingClipboardRequests.isEmpty
                        cb?(.failure(NSError(domain: "OrbisRemoteDesktop", code: 8, userInfo: [NSLocalizedDescriptionKey: L10n.tr("文件输入失败")])))
                    }
                }
                let finalPaths = try pasteOutcome.get()
                self.fileInputBusy = false
                self.fileInputLabel = nil
                self.fileInputProgress = nil
                completion?(.success(finalPaths))
            } catch is CancellationError {
                self.fileInputBusy = false
                self.fileInputLabel = nil
                self.fileInputProgress = nil
            } catch {
                self.activeFileUpload = nil
                self.fileInputBusy = false
                self.fileInputLabel = nil
                self.fileInputProgress = nil
                self.showClipboardNotice(error.localizedDescription)
                completion?(.failure(error))
            }
        }
    }

    func consumeUploadMessage(_ raw: [String: Any]) -> Bool {
        guard let type = raw["type"] as? String,
              type.hasPrefix("file.upload.") else { return false }
        let reqId = raw["requestId"] as? String
        let uid = raw["uploadId"] as? String
        guard let active = activeFileUpload,
              (reqId != nil && reqId == active.requestId) || (uid != nil && uid == active.uploadId) else {
            if let reqId, reqId.hasPrefix("host-desktop:upload:") {
                if type == "file.upload.ready", let uid, !uid.isEmpty {
                    _ = send?(["type": "file.upload.cancel", "protocolVersion": orbisProtocolVersion, "uploadId": uid])
                }
                return true
            }
            return false
        }

        switch type {
        case "file.upload.ready":
            let received = Int64(rdInt(raw["receivedBytes"], default: -1))
            guard let uid, !uid.isEmpty, received >= 0, received <= active.size else {
                active.finish(.failure(NSError(domain: "OrbisRemoteDesktop", code: 9, userInfo: [NSLocalizedDescriptionKey: L10n.tr("文件输入失败")])))
                return true
            }
            active.uploadId = uid
            active.lastActivityAt = Date()
            fileInputProgress = min(0.99, Double(active.priorBatchBytes + received) / Double(active.totalBatchBytes))

        case "file.upload.read":
            let offset = Int64(rdInt(raw["offset"], default: -1))
            let length = rdInt(raw["length"], default: 0)
            guard let assigned = active.uploadId, uid == assigned,
                  offset >= 0, length > 0, Int64(length) <= active.size - offset,
                  !active.isReadingChunk else {
                return true
            }
            let now = Date()
            if active.lastSentOffset == offset,
               active.lastSentLength == length,
               now.timeIntervalSince(active.lastSentAt) < 1.5 {
                // Suppress early duplicate read while the prior 1 MiB chunk is still draining in the 4 MiB transport queue.
                return true
            }
            active.isReadingChunk = true
            active.lastActivityAt = now
            let fileURL = active.fileURL
            Task { @MainActor [weak self, weak active] in
                defer { active?.isReadingChunk = false }
                guard let self, let active, self.activeFileUpload === active else { return }
                do {
                    let slice = try await Task.detached(priority: .userInitiated) {
                        try Self.readFileSlice(url: fileURL, offset: offset, length: length)
                    }.value
                    guard self.activeFileUpload === active else { return }
                    let encoded = try ArtifactChunk(
                        runtimeId: remoteDesktopBinaryRuntimeId,
                        transferId: assigned,
                        offset: offset,
                        bytes: slice
                    ).encoded()
                    guard self.sendBinary?(encoded) == true else {
                        // ADR-0012: transient queue backpressure or path transition is non-fatal; Host will re-request this offset.
                        return
                    }
                    active.lastSentOffset = offset
                    active.lastSentLength = length
                    active.lastSentAt = Date()
                    self.fileInputProgress = min(0.99, Double(active.priorBatchBytes + offset + Int64(length)) / Double(active.totalBatchBytes))
                } catch {
                    active.finish(.failure(error))
                }
            }

        case "file.upload.progress":
            let received = Int64(rdInt(raw["receivedBytes"], default: -1))
            if received >= 0 && received <= active.size {
                active.lastActivityAt = Date()
                fileInputProgress = min(0.99, Double(active.priorBatchBytes + received) / Double(active.totalBatchBytes))
            }

        case "file.upload.finished":
            let path = rdOptionalString(raw["path"])
            let sha = rdOptionalString(raw["sha256"])
            let sz = Int64(rdInt(raw["size"], default: Int(active.size)))
            if let path, (sha == nil || sha == active.sha256), sz == active.size {
                active.finish(.success(path))
            } else {
                active.finish(.failure(NSError(domain: "OrbisRemoteDesktop", code: 11, userInfo: [NSLocalizedDescriptionKey: L10n.tr("文件输入失败")])))
            }

        case "file.upload.failed":
            let msg = rdOptionalString(raw["message"]) ?? L10n.tr("文件输入失败")
            active.finish(.failure(NSError(domain: "OrbisRemoteDesktop", code: 12, userInfo: [NSLocalizedDescriptionKey: msg])))

        default:
            break
        }
        return true
    }

    private func showClipboardNotice(_ message: String) {
        clipboardFeedback = message
        clipboardFeedbackTask?.cancel()
        clipboardFeedbackTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            self?.clipboardFeedback = nil
        }
    }

    // MARK: - Inbound Wire & Chunk Handlers

    func consumeState(_ raw: [String: Any]) {
        guard let snapshot = parseHostDesktopStateMessage(raw) else { return }
        if let reqId = snapshot.requestId, let sentAt = pendingStateReadSentAtMs.removeValue(forKey: reqId) {
            let nowMs = RemoteDesktopStatsTracker.defaultNowMs()
            if (nowMs - lastUdpRttAtMs) >= 5_000 && nowMs >= sentAt {
                let fallbackRtt = statsTracker.recordRttMs(Int(min(9_999, nowMs - sentAt)))
                if rttMs != fallbackRtt {
                    rttMs = fallbackRtt
                }
            }
        }
        if let currentSid = activeSessionId, snapshot.activeSessionId == currentSid {
            pendingResumeConfigureReqId = nil
        }
        let isResumeVerifyMiss =
            snapshot.requestId != nil &&
            snapshot.requestId == pendingResumeConfigureReqId &&
            snapshot.activeSessionId != activeSessionId
        if snapshot.error == "unknown_desktop_session" && !isResumeVerifyMiss {
            return
        }
        if isResumeVerifyMiss,
           let currentSid = activeSessionId,
           snapshot.activeSessionId != currentSid,
           (isReady?() ?? true) {
            let wasBackgroundSuspended = isBackgroundSuspended
            stopSession(
                sendStop: false,
                preserveViewOnlyPreference: true,
                preserveBackgroundSuspension: wasBackgroundSuspended
            )
            if !wasBackgroundSuspended {
                _ = startSession()
            }
            return
        }
        stateSnapshot = snapshot
        desktopNotificationsEnabled = snapshot.policy.forwardNotifications
        if supportsDesktopStage {
            let nowNs = DispatchTime.now().uptimeNanoseconds
            let isAuthoritativeSession = activeSessionId != nil && snapshot.activeSessionId == activeSessionId
            let hostRecalledFromConfirmedStage =
                isAuthoritativeSession &&
                snapshot.stage?.mode == .desktop &&
                stageState?.mode == .stage
            if let pendingReq = pendingStageModeRequestId,
               snapshot.requestId == pendingReq
                || snapshot.stage?.mode == desiredStageMode
                || hostRecalledFromConfirmedStage
                || nowNs >= pendingStageModeDeadlineNs {
                pendingStageModeRequestId = nil
                pendingStageModeDeadlineNs = 0
            }
            let stageModeLockedByPending = pendingStageModeRequestId != nil && nowNs < pendingStageModeDeadlineNs
            if let pendingPrivacyReq = pendingPrivacyCoverRequestId,
               snapshot.requestId == pendingPrivacyReq
                || (isAuthoritativeSession && (snapshot.stage?.privacyCoverActive ?? false) == desiredStagePrivacyCover)
                || nowNs >= pendingPrivacyCoverDeadlineNs {
                pendingPrivacyCoverRequestId = nil
                pendingPrivacyCoverDeadlineNs = 0
            }
            let privacyCoverLockedByPending = pendingPrivacyCoverRequestId != nil && nowNs < pendingPrivacyCoverDeadlineNs
            let prevStageMode = stageState?.mode
            let prevPid = stageState?.activePid
            let prevActiveWinId = stageState?.activeWindowId
            if !stageModeLockedByPending {
                if isAuthoritativeSession || snapshot.stage?.mode == .stage {
                    if let nextStageVal = snapshot.stage {
                        stageState = nextStageVal
                    }
                    if isAuthoritativeSession, let actualMode = snapshot.stage?.mode {
                        reconcileMouseHoldForStageTargetTransition(
                            previousMode: prevStageMode,
                            previousWindowId: prevActiveWinId,
                            nextWindowId: snapshot.stage?.activeWindowId,
                            nextMode: actualMode
                        )
                        desiredStageMode = actualMode
                        if actualMode == .stage {
                            lastStageTargetWindowId = snapshot.stage?.activeWindowId
                            if !privacyCoverLockedByPending, let cover = snapshot.stage?.privacyCoverActive {
                                desiredStagePrivacyCover = cover
                                stagePrivacyCover = cover
                            }
                        } else {
                            lastStageTargetWindowId = nil
                            if !privacyCoverLockedByPending {
                                let cover = snapshot.stage?.privacyCoverActive ?? false
                                desiredStagePrivacyCover = cover
                                stagePrivacyCover = cover
                            }
                        }
                    } else if let wid = snapshot.stage?.activeWindowId {
                        lastStageTargetWindowId = wid
                    } else if isAuthoritativeSession && snapshot.error == "window_not_found" {
                        lastStageTargetWindowId = nil
                    }
                } else if activeSessionId == nil && desiredStageMode == .desktop {
                    stageState = snapshot.stage
                    if !privacyCoverLockedByPending {
                        desiredStagePrivacyCover = false
                        stagePrivacyCover = false
                    }
                }
            }
            if let nextStage = snapshot.stage, nextStage.activePid != prevPid {
                stageMenuTopItems = []
                stageMenuChildrenByPathKey = [:]
                stageMenuSearchItems = []
                cachedStageMenuPid = nextStage.activePid
            }
            if let nextStage = snapshot.stage, nextStage.mode == .stage {
                let justEnteredStage = prevStageMode != .stage
                confirmStageSwitchIfMatching(
                    windowId: nextStage.activeWindowId,
                    bundleId: nextStage.activeBundleId
                )
                if justEnteredStage && hasReceivedFrame && !stageFrameMatchesExpectedGeometry(shownArea: nextStage.shownArea) {
                    if !stageLayoutSettling {
                        beginStageLayoutSettling(prevShownArea: nil, timeoutMs: 850)
                    }
                } else {
                    tryScheduleStageRevealOnMatchingFrame()
                }
                if isAuthoritativeSession,
                   stageLauncherOpen,
                   stageLauncherApps.isEmpty,
                   !stageLauncherLoading {
                    _ = requestStageLauncherList(includeThumbnails: true, force: true)
                }
            } else if snapshot.stage?.mode == .desktop {
                clearStageSwitchingState()
                if pendingStageModeRequestId == nil {
                    clearStageLayoutSettling()
                }
            }
        } else if stageState != nil {
            stageState = nil
        }
        let isWinHost = snapshot.platform == "win32"
        if let err = snapshot.error, !err.isEmpty {
            let resolvedErr: String
            if err == "screen_recording_permission_denied" || err == "screen_recording_denied" {
                resolvedErr = L10n.tr(isWinHost ? "电脑处于锁屏或桌面未激活" : "电脑端缺少屏幕录制权限")
            } else if err == "remote_desktop_disabled" {
                resolvedErr = L10n.tr("电脑端未开启远程桌面")
            } else {
                resolvedErr = L10n.tr(err)
            }
            statusError = resolvedErr
            if activeSessionId != nil && snapshot.activeSessionId == activeSessionId {
                showStageNotice(resolvedErr)
                showClipboardNotice(resolvedErr)
            }
        } else if !snapshot.policy.enabled {
            statusError = L10n.tr("电脑端未开启远程桌面")
            if activeSessionId != nil {
                stopSession(sendStop: false)
            }
        } else if snapshot.permissions.screenRecording == "denied" {
            statusError = L10n.tr(isWinHost ? "电脑处于锁屏或桌面未激活" : "电脑端缺少屏幕录制权限")
        } else {
            featureRetryCount = 0
            statusError = nil
        }

        if selectedDisplayId == nil || !(snapshot.displays.contains(where: { $0.id == selectedDisplayId })) {
            let verifiedActiveId: String? = snapshot.activeDisplayId.flatMap { actId in
                snapshot.displays.contains(where: { $0.id == actId }) ? actId : nil
            }
            selectedDisplayId = verifiedActiveId
                ?? snapshot.displays.first(where: { $0.isPrimary })?.id
                ?? snapshot.displays.first?.id
        }

        if let codec = snapshot.activeCodec {
            activeCodec = codec
        }
        if snapshot.activeSessionId == activeSessionId, let hostAudio = snapshot.audioEnabled, audioEnabled != hostAudio {
            audioEnabled = hostAudio
            audioPlayer.setEnabled(!isBackgroundSuspended && hostAudio)
        }

        let nextControl = !userRequestedViewOnly && snapshot.policy.allowInput
        if !nextControl {
            if controlEnabled {
                controlEnabled = false
                releaseAllMouseButtons(sendWireEvents: false)
                stickyModifiers.clear()
            }
        } else if !controlEnabled {
            controlEnabled = true
        }
        let nowMicNs = DispatchTime.now().uptimeNanoseconds
        if let pendingMic = pendingMicRequestId,
           snapshot.requestId == pendingMic || nowMicNs >= pendingMicDeadlineNs {
            pendingMicRequestId = nil
            pendingMicDeadlineNs = 0
        }
        let micLocked = pendingMicRequestId != nil && nowMicNs < pendingMicDeadlineNs
        if micEnabled {
            let hostRejectedMic = !nextControl
                || snapshot.micSupported == false
                || (!micLocked && snapshot.activeSessionId == activeSessionId && snapshot.micEnabled == false)
            if hostRejectedMic {
                micEnabled = false
                micLevel = 0
                audioPlayer.setMicPassthroughActive(false)
                micCapturer.stop()
            }
        }
        if let pendingCam = pendingCameraRequestId,
           snapshot.requestId == pendingCam || nowMicNs >= pendingCameraDeadlineNs {
            pendingCameraRequestId = nil
            pendingCameraDeadlineNs = 0
        }
        let camLocked = pendingCameraRequestId != nil && nowMicNs < pendingCameraDeadlineNs
        if cameraEnabled {
            let hostRejectedCam = !nextControl
                || snapshot.cameraSupported == false
                || (!camLocked && snapshot.activeSessionId == activeSessionId && snapshot.cameraEnabled == false)
            if hostRejectedCam {
                cameraEnabled = false
                cameraCapturer.stop()
            }
        }
        if !snapshot.policy.allowInput || snapshot.controlEnabled == true {
            healedControlSessionId = nil
        }
        if let sessionId = activeSessionId,
           snapshot.activeSessionId == sessionId,
           snapshot.policy.allowInput,
           controlEnabled,
           snapshot.controlEnabled == false,
           healedControlSessionId != sessionId {
            healedControlSessionId = sessionId
            let healReqId = "host-desktop:cfg:heal:" + UUID().uuidString
            _ = send?(buildHostDesktopConfigureMessage(
                requestId: healReqId,
                sessionId: sessionId,
                controlEnabled: true
            ))
        }

        if activeSessionId != nil, snapshot.activeSessionId == activeSessionId {
            isStarting = false
            if snapshot.transportMode == .e2ee, udpDirectActive {
                udpDirectActive = false
                udpPeerIsLan = false
            }
            if let offer = snapshot.udpOffer, !offer.candidates.isEmpty || offer.candidateGeneration != nil {
                udpClient.connect(offer: offer)
            }
        } else if activeSessionId != nil, let offer = snapshot.udpOffer, !offer.candidates.isEmpty || offer.candidateGeneration != nil {
            udpClient.connect(offer: offer)
        }
    }

    func consumeEnded(_ raw: [String: Any]) {
        guard let ended = parseHostDesktopEndedMessage(raw) else { return }
        if ended.sessionId == locallyStoppedSessionId {
            return
        }
        if activeSessionId == nil && ended.reason == "stopped" {
            return
        }
        guard activeSessionId == nil || ended.sessionId == activeSessionId else { return }
        idrWatchdogTask?.cancel()
        idrWatchdogTask = nil
        telemetryTask?.cancel()
        telemetryTask = nil
        startDispatchedSessionId = nil
        pendingMicRequestId = nil
        pendingMicDeadlineNs = 0
        if micEnabled {
            micEnabled = false
            micLevel = 0
        }
        audioPlayer.setMicPassthroughActive(false)
        micCapturer.stop()
        pendingCameraRequestId = nil
        pendingCameraDeadlineNs = 0
        if cameraEnabled {
            cameraEnabled = false
        }
        cameraCapturer.stop()
        audioPlayer.stop()
        udpClient.stop()
        udpDirectActive = false
        udpPeerIsLan = false
        clearStageSwitchingState()
        decoder.reset(sessionId: nil)
        if isStageModeActive {
            selectedDisplayId = nil
        }
        frameSize = .zero
        activeSessionId = nil
        isStarting = false
        isStreaming = false
        hasReceivedFrame = false
        latestFrameImage = nil
        latestDisplaySampleBuffer = nil
        latestDecodedFrame = nil
        controlEnabled = desiredControlEnabled
        releaseAllMouseButtons(sendWireEvents: false)
        stickyModifiers.clear()
        endedReason = ended.reason
        let isWinHost = stateSnapshot?.platform == "win32"
        if ended.reason == "permission_denied" {
            statusError = L10n.tr(isWinHost ? "电脑处于锁屏或桌面未激活" : "电脑端缺少屏幕录制权限")
        } else if let err = ended.error, !err.isEmpty {
            statusError = L10n.tr(err)
        } else {
            switch ended.reason {
            case "disabled":
                statusError = L10n.tr("电脑端未开启远程桌面")
            case "replaced":
                statusError = L10n.tr("远程桌面已在其他设备打开")
            case "helper_error":
                statusError = L10n.tr("桌面画面采集异常")
            default:
                break
            }
        }
    }

    func consumeCursor(_ raw: [String: Any]) {
        guard let (sessionId, cursor) = parseHostDesktopCursorMessage(raw),
              sessionId == activeSessionId else { return }
        if !cursor.displayId.isEmpty {
            let matchesSelected = activeDisplay?.id == cursor.displayId
            let matchesHostActive = stateSnapshot?.activeDisplayId == cursor.displayId
            if !isStageModeActive && !matchesSelected && !matchesHostActive && activeDisplay?.id != nil {
                return
            }
        }
        // In Direct Touch mode (default for Stage Core), the local vector cursor overlay is hidden;
        // avoid firing 15Hz @Published SwiftUI body invalidations when only remote normX/normY echoed.
        let metaChanged = cursorState?.shape != cursor.shape
            || cursorState?.visible != cursor.visible
            || cursorState?.displayId != cursor.displayId
        if pointerMode == .trackpad || metaChanged || cursorState == nil {
            if cursorState != cursor {
                cursorState = cursor
            }
        }
        // Suppress remote cursor position echo for 1.5s after local touch/trackpad activity (CrossDesk kInputActivityMs)
        // so high-RTT Relay echoes never snap the local 0ms cursor backward while aiming or dragging.
        let now = DispatchTime.now().uptimeNanoseconds
        if lastLocalMoveNs == 0 || now < lastLocalMoveNs || (now - lastLocalMoveNs) > 1_500_000_000 {
            if pointerMode == .trackpad {
                if localCursorNormX != cursor.normX { localCursorNormX = cursor.normX }
                if localCursorNormY != cursor.normY { localCursorNormY = cursor.normY }
            } else if abs(localCursorNormX - cursor.normX) >= 4.0 || abs(localCursorNormY - cursor.normY) >= 4.0 {
                localCursorNormX = cursor.normX
                localCursorNormY = cursor.normY
            }
        }
    }

    func consumeClipboardResult(_ raw: [String: Any]) {
        guard let result = parseHostDesktopClipboardResultMessage(raw) else { return }
        let action = pendingClipboardRequests.removeValue(forKey: result.requestId)
        let fileCb = pendingFilePasteCompletions.removeValue(forKey: result.requestId)
        clipboardBusy = !pendingClipboardRequests.isEmpty
        guard result.ok else {
            let errMsg = result.error ?? L10n.tr("剪贴板同步失败")
            showClipboardNotice(errMsg)
            fileCb?(.failure(NSError(domain: "OrbisRemoteDesktop", code: 13, userInfo: [NSLocalizedDescriptionKey: errMsg])))
            return
        }
        if result.autoSync {
            if clipboardSyncEnabled, let text = result.text, !text.isEmpty {
                writeSystemClipboard?(text)
                showClipboardNotice(L10n.tr("已复制到手机剪贴板"))
            }
            return
        }
        if action == "read" {
            if let text = result.text {
                writeSystemClipboard?(text)
            }
            showClipboardNotice(L10n.tr("已复制到手机剪贴板"))
        } else if action == "copy_sync" {
            if let text = result.text, !text.isEmpty {
                writeSystemClipboard?(text)
                showClipboardNotice(L10n.tr("已复制并同步到手机"))
            } else {
                showClipboardNotice(L10n.tr("已发送复制"))
            }
        } else if action == "write" {
            showClipboardNotice(L10n.tr("已写入电脑剪贴板"))
        } else if action == "write_and_paste" {
            sendKeyPress("v", explicitModifiers: [primaryShortcutModifier])
            showClipboardNotice(L10n.tr("已粘入手机剪贴板"))
        } else if action == "write_files" || action == "write_files_path" {
            let didPaste = (result.pasted != false)
            lastFileInputPasted = didPaste
            let notice: String
            if !didPaste {
                notice = L10n.tr("已写入电脑剪贴板")
            } else if action == "write_files_path" {
                notice = L10n.tr("已输入文件路径到电脑")
            } else if result.paths.count > 1 {
                notice = L10n.tr("已输入 {0} 个文件到电脑", result.paths.count)
            } else {
                notice = L10n.tr("已输入到电脑")
            }
            showClipboardNotice(notice)
            fileCb?(.success(result.paths))
        }
    }

    func consumeProtocolError(requestId: String?, code: String? = nil, detail: String?) -> Bool {
        guard let requestId, requestId.hasPrefix("host-desktop:") else { return false }
        if requestId.hasPrefix("host-desktop:upload:") {
            if let active = activeFileUpload, active.requestId == requestId {
                let errMsg = detail ?? L10n.tr("文件输入失败")
                active.finish(.failure(NSError(domain: "OrbisRemoteDesktop", code: 14, userInfo: [NSLocalizedDescriptionKey: errMsg])))
            }
            return true
        }
        if requestId.hasPrefix("host-desktop:clip:") {
            pendingClipboardRequests.removeValue(forKey: requestId)
            let fileCb = pendingFilePasteCompletions.removeValue(forKey: requestId)
            clipboardBusy = !pendingClipboardRequests.isEmpty
            if let fileCb {
                let errMsg = detail ?? L10n.tr("文件输入失败")
                fileCb(.failure(NSError(domain: "OrbisRemoteDesktop", code: 15, userInfo: [NSLocalizedDescriptionKey: errMsg])))
            }
        }
        if requestId.hasPrefix("host-desktop:stage:") {
            if latestStageLauncherRequestId == requestId {
                latestStageLauncherRequestId = nil
                stageLauncherLoading = false
            }
            if latestStageActionRequestId == requestId {
                latestStageActionRequestId = nil
                clearStageSwitchingState()
            }
            if let detail, !detail.isEmpty {
                showStageNotice(detail)
            }
            return true
        }
        let isFeatureUnnegotiated = code == "agent_feature_required" || (detail?.contains("未协商") == true)
        if isFeatureUnnegotiated && featureRetryCount < 3 {
            featureRetryCount += 1
            requestFeatureRenegotiation?()
            if requestId.hasPrefix("host-desktop:start:") || ((screenMounted || pendingStartAfterNegotiation) && !isStreaming) {
                idrWatchdogTask?.cancel()
                idrWatchdogTask = nil
                telemetryTask?.cancel()
                telemetryTask = nil
                startDispatchedSessionId = nil
                activeSessionId = nil
                isStreaming = false
                isStarting = true
                statusError = nil
                pendingStartAfterNegotiation = true
                featureRetryTask?.cancel()
                featureRetryTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .milliseconds(120))
                    let deadline = Date().addingTimeInterval(3.0)
                    while !Task.isCancelled, let self, Date() < deadline {
                        guard self.screenMounted || self.pendingStartAfterNegotiation else { break }
                        if self.activeSessionId != nil { break }
                        if self.isReady?() ?? true {
                            self.pendingStartAfterNegotiation = false
                            _ = self.readState()
                            _ = self.startSession()
                            break
                        }
                        try? await Task.sleep(for: .milliseconds(80))
                    }
                }
            }
            return true
        }
        if requestId.hasPrefix("host-desktop:start:") {
            idrWatchdogTask?.cancel()
            idrWatchdogTask = nil
            telemetryTask?.cancel()
            telemetryTask = nil
            startDispatchedSessionId = nil
            isStarting = false
            isStreaming = false
            activeSessionId = nil
        }
        statusError = detail ?? L10n.tr("操作未完成，请稍后重试")
        return true
    }

    // MARK: - Stage Core Actions & Event Consumers (ADR-0139)

    func setSupportsDesktopNotifications(_ supported: Bool) {
        guard supportsDesktopNotifications != supported else { return }
        supportsDesktopNotifications = supported
        desktopNotificationsEnabled = supported ? (stateSnapshot?.policy.forwardNotifications ?? true) : false
    }

    func setSupportsDesktopHevc(_ supported: Bool) {
        guard supportsDesktopHevc != supported else { return }
        supportsDesktopHevc = supported
    }

    func setSupportsDesktopMomentum(_ supported: Bool) {
        guard supportsDesktopMomentum != supported else { return }
        supportsDesktopMomentum = supported
    }

    func consumeDesktopNotification(_ event: HostDesktopNotificationEvent) {
        guard supportsDesktopNotifications else { return }
        lastDesktopNotification = event
    }

    @discardableResult
    func setDesktopNotificationsEnabled(_ enabled: Bool) -> Bool {
        guard supportsDesktopNotifications,
              let send,
              (isReady?() ?? true) else {
            return false
        }
        desktopNotificationsEnabled = enabled
        stateSnapshot?.policy.forwardNotifications = enabled
        let reqId = "host-desktop:notifications:\(UUID().uuidString.lowercased())"
        return send([
            "type": "host.desktop.notifications.set",
            "protocolVersion": orbisProtocolVersion,
            "requestId": reqId,
            "enabled": enabled,
        ])
    }

    func setSupportsDesktopStagePlugins(_ supported: Bool) {
        guard supportsDesktopStagePlugins != supported else { return }
        supportsDesktopStagePlugins = supported
        if !supported {
            resetStagePluginState()
        }
    }

    func resetStagePluginState() {
        for task in pluginContinuousFlushTasks.values {
            task.cancel()
        }
        pluginContinuousFlushTasks.removeAll()
        pluginPendingContinuousPayloads.removeAll()
        pluginLastContinuousSentAtNs.removeAll()
        pluginSliderGestureProtectedUntilNs.removeAll()
        stagePluginSurface = nil
        stagePluginState = [:]
        stagePluginRevision = 0
    }

    func consumeStagePluginSurface(_ raw: [String: Any]) {
        guard supportsDesktopStagePlugins,
              let envelope = parseHostDesktopStagePluginSurfaceMessage(raw) else {
            return
        }
        if let activeSid = activeSessionId, envelope.sessionId != activeSid {
            return
        }
        if envelope.revision < stagePluginRevision, stagePluginSurface != nil, envelope.surface != nil {
            return
        }
        stagePluginRevision = envelope.revision
        if let nextSurface = envelope.surface {
            let changedPlugin = stagePluginSurface?.pluginId != nextSurface.pluginId
            if changedPlugin {
                for task in pluginContinuousFlushTasks.values {
                    task.cancel()
                }
                pluginContinuousFlushTasks.removeAll()
                pluginPendingContinuousPayloads.removeAll()
                pluginSliderGestureProtectedUntilNs.removeAll()
            }
            stagePluginSurface = nextSurface
            var merged = envelope.state
            let nowNs = DispatchTime.now().uptimeNanoseconds
            for (ctrlId, untilNs) in pluginSliderGestureProtectedUntilNs where nowNs < untilNs {
                if let localVal = stagePluginState[ctrlId] {
                    merged[ctrlId] = localVal
                }
            }
            stagePluginState = merged
        } else {
            resetStagePluginState()
            stagePluginRevision = envelope.revision
        }
    }

    func consumeStagePluginState(_ raw: [String: Any]) {
        guard supportsDesktopStagePlugins,
              let patchEnv = parseHostDesktopStagePluginStateMessage(raw),
              let activeSurface = stagePluginSurface,
              activeSurface.pluginId == patchEnv.pluginId else {
            return
        }
        if let activeSid = activeSessionId, patchEnv.sessionId != activeSid {
            return
        }
        stagePluginRevision = max(stagePluginRevision, patchEnv.revision)
        let nowNs = DispatchTime.now().uptimeNanoseconds
        for (key, value) in patchEnv.patch {
            if let protectedUntil = pluginSliderGestureProtectedUntilNs[key], nowNs < protectedUntil {
                continue
            }
            stagePluginState[key] = value
        }
        if let msg = patchEnv.displayNotice, !msg.isEmpty {
            showStageNotice(msg)
        }
    }

    func sendStagePluginAction(
        controlId: String,
        event: StagePluginActionEvent,
        value: StagePluginValue? = nil,
        imu: StagePluginImuSample? = nil,
        isScrubDelta: Bool = false
    ) {
        guard supportsDesktopStage,
              supportsDesktopStagePlugins,
              controlEnabled,
              let sessionId = activeSessionId,
              let surface = stagePluginSurface else {
            return
        }
        let pluginId = surface.pluginId

        let isImmediateDiscrete =
            event == .tap ||
            event == .down ||
            event == .up ||
            (event == .shuttle && value?.numberValue == 0) ||
            (event == .change && value?.stringValue != nil)

        if !isImmediateDiscrete {
            let nowNs = DispatchTime.now().uptimeNanoseconds
            let qk = "\(controlId):\(event.rawValue)"
            if event == .change, let value, !isScrubDelta {
                stagePluginState[controlId] = value
                pluginSliderGestureProtectedUntilNs[controlId] = nowNs &+ 220_000_000
            }
            if isScrubDelta,
               event == .change,
               let nextDelta = value?.numberValue,
               let prevDelta = pluginPendingContinuousPayloads[qk]?.value?.numberValue {
                pluginPendingContinuousPayloads[qk] = PendingStagePluginContinuousPayload(
                    controlId: controlId,
                    event: event,
                    value: .number(prevDelta + nextDelta),
                    imu: imu
                )
            } else {
                pluginPendingContinuousPayloads[qk] = PendingStagePluginContinuousPayload(
                    controlId: controlId,
                    event: event,
                    value: value,
                    imu: imu
                )
            }

            if pluginContinuousFlushTasks[qk] != nil {
                return
            }
            let minIntervalNs: UInt64 = 33_000_000
            let lastSentNs = pluginLastContinuousSentAtNs[qk] ?? 0
            if nowNs >= lastSentNs &+ minIntervalNs {
                flushPendingStagePluginContinuousAction(queueKey: qk, pluginId: pluginId, sessionId: sessionId)
            } else {
                let waitNs = (lastSentNs &+ minIntervalNs) - nowNs
                pluginContinuousFlushTasks[qk] = Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: waitNs)
                    guard let self, !Task.isCancelled else { return }
                    self.pluginContinuousFlushTasks.removeValue(forKey: qk)
                    self.flushPendingStagePluginContinuousAction(
                        queueKey: qk,
                        pluginId: pluginId,
                        sessionId: sessionId
                    )
                }
            }
            return
        }

        for ev in [StagePluginActionEvent.change, .shuttle, .imu] {
            let qk = "\(controlId):\(ev.rawValue)"
            if let pendingTask = pluginContinuousFlushTasks.removeValue(forKey: qk) {
                pendingTask.cancel()
            }
            if let pending = pluginPendingContinuousPayloads.removeValue(forKey: qk) {
                let flushId = "host-desktop:stage:plugin:" + UUID().uuidString
                _ = send?(buildHostDesktopStagePluginActionMessage(
                    requestId: flushId,
                    sessionId: sessionId,
                    pluginId: pluginId,
                    controlId: pending.controlId,
                    event: pending.event,
                    value: pending.value,
                    imu: pending.imu
                ))
            }
        }

        if event == .change, let value {
            stagePluginState[controlId] = value
        }

        let reqId = "host-desktop:stage:plugin:" + UUID().uuidString
        _ = send?(buildHostDesktopStagePluginActionMessage(
            requestId: reqId,
            sessionId: sessionId,
            pluginId: pluginId,
            controlId: controlId,
            event: event,
            value: value,
            imu: imu
        ))
    }

    private func flushPendingStagePluginContinuousAction(
        queueKey: String,
        pluginId: String,
        sessionId: String
    ) {
        guard let pending = pluginPendingContinuousPayloads.removeValue(forKey: queueKey),
              activeSessionId == sessionId,
              stagePluginSurface?.pluginId == pluginId else {
            return
        }
        pluginLastContinuousSentAtNs[queueKey] = DispatchTime.now().uptimeNanoseconds
        let reqId = "host-desktop:stage:plugin:" + UUID().uuidString
        _ = send?(buildHostDesktopStagePluginActionMessage(
            requestId: reqId,
            sessionId: sessionId,
            pluginId: pluginId,
            controlId: pending.controlId,
            event: pending.event,
            value: pending.value,
            imu: pending.imu
        ))
    }

    func setSupportsDesktopStage(_ supported: Bool) {
        guard supportsDesktopStage != supported else { return }
        supportsDesktopStage = supported
        if supported, !userPickedStageMode {
            let hostAllowsStage = stateSnapshot == nil ||
                stateSnapshot?.platform == "darwin" ||
                stateSnapshot?.platform == "win32"
            if hostAllowsStage {
                desiredStageMode = .stage
            }
        }
        if supported, desiredStageMode == .stage, !userPickedPointerMode {
            pointerMode = .direct
        } else if !supported, !userPickedPointerMode {
            pointerMode = .trackpad
        }
        if supported,
           desiredStageMode == .stage,
           let sessionId = activeSessionId,
           startDispatchedSessionId == sessionId,
           pendingStageModeRequestId == nil,
           stageState?.mode != .stage {
            beginStageLayoutSettling(prevShownArea: stageState?.shownArea, timeoutMs: 1_100)
            let viewport = lastStageViewport
            lastSentStageViewport = viewport
            let reqId = "host-desktop:cfg:stage-mode:" + UUID().uuidString
            pendingStageModeRequestId = reqId
            pendingStageModeDeadlineNs = DispatchTime.now().uptimeNanoseconds &+ 6_000_000_000
            _ = send?(buildHostDesktopConfigureMessage(
                requestId: reqId,
                sessionId: sessionId,
                requestKeyframe: true,
                stageMode: .stage,
                viewportPoints: viewport
            ))
        }
        if !supported {
            pendingStageModeRequestId = nil
            pendingStageModeDeadlineNs = 0
            stageState = nil
            stageLauncherWindows = []
            stageLauncherApps = []
            stageLauncherLoading = false
            clearStageSwitchingState()
            clearStageLayoutSettling()
            stageTextFocus = StageTextFocusState(focused: false, caretNormRect: nil)
            stageTapFocusSettlement = nil
            stageLastTapNormY = nil
            lastSentStageViewport = nil
        }
    }

    func flushPendingStageViewportIfNeeded() {
        guard supportsDesktopStage,
              isStageModeActive,
              let sessionId = activeSessionId,
              let pending = lastStageViewport,
              !pending.isApproximatelyEqual(to: lastSentStageViewport) else {
            return
        }
        stageViewportConfigureTask?.cancel()
        stageViewportConfigureTask = nil
        let reqId = "host-desktop:cfg:stage-vp:" + UUID().uuidString
        let ok = send?(buildHostDesktopConfigureMessage(
            requestId: reqId,
            sessionId: sessionId,
            requestKeyframe: true,
            stageMode: .stage,
            viewportPoints: pending
        )) ?? false
        stageViewportLogger.debug(
            "flushPendingStageViewport vp=\(Int(pending.width), privacy: .public)x\(Int(pending.height), privacy: .public)@\(pending.scale, privacy: .public) sid=\(sessionId, privacy: .public) ok=\(ok, privacy: .public)"
        )
        if ok {
            lastSentStageViewport = pending
        }
    }

    func updateStageViewport(width: Double, height: Double, scale: Double) {
        guard width.isFinite, height.isFinite, width >= 100, height >= 100 else { return }
        let viewport = RemoteDesktopStageViewport(width: width, height: height, scale: scale)
        guard !viewport.isApproximatelyEqual(to: lastStageViewport) else { return }
        lastStageViewport = viewport
        guard supportsDesktopStage,
              isStageModeActive,
              (isReady?() ?? true),
              pendingForegroundResumeSid != activeSessionId,
              let sessionId = activeSessionId else {
            stageViewportLogger.debug(
                "updateStageViewport deferred vp=\(Int(viewport.width), privacy: .public)x\(Int(viewport.height), privacy: .public) sup=\(self.supportsDesktopStage, privacy: .public) active=\(self.isStageModeActive, privacy: .public) sid=\(String(describing: self.activeSessionId), privacy: .public)"
            )
            return
        }
        let prevSent = lastSentStageViewport
        guard !viewport.isApproximatelyEqual(to: prevSent) else { return }
        stageViewportConfigureTask?.cancel()
        let isDiscreteVerticalConsoleSnap: Bool = {
            guard let prevSent else { return false }
            return abs(viewport.width - prevSent.width) < 4.0 &&
                abs(viewport.height - prevSent.height) >= 48.0 &&
                abs(viewport.scale - prevSent.scale) < 0.05
        }()
        if prevSent == nil || isDiscreteVerticalConsoleSnap {
            if prevSent == nil {
                if hasReceivedFrame && !stageFrameMatchesExpectedGeometry(shownArea: nil) {
                    beginStageLayoutSettling(prevShownArea: stageState?.shownArea, timeoutMs: 950)
                }
            } else if let prevSent {
                let prevAspect = max(0.01, prevSent.width / prevSent.height)
                let nextAspect = viewport.width / viewport.height
                if abs(nextAspect - prevAspect) / prevAspect > 0.05 {
                    beginStageLayoutSettling(prevShownArea: stageState?.shownArea, timeoutMs: 950)
                }
            }
            let reqId = "host-desktop:cfg:stage-vp:" + UUID().uuidString
            let ok = send?(buildHostDesktopConfigureMessage(
                requestId: reqId,
                sessionId: sessionId,
                requestKeyframe: true,
                stageMode: .stage,
                viewportPoints: viewport
            )) ?? false
            stageViewportLogger.debug(
                "updateStageViewport immediate vp=\(Int(viewport.width), privacy: .public)x\(Int(viewport.height), privacy: .public) sid=\(sessionId, privacy: .public) ok=\(ok, privacy: .public)"
            )
            if ok {
                lastSentStageViewport = viewport
            }
            return
        }
        if let prevSent {
            let prevAspect = max(0.01, prevSent.width / prevSent.height)
            let nextAspect = viewport.width / viewport.height
            if abs(nextAspect - prevAspect) / prevAspect > 0.05 {
                beginStageLayoutSettling(prevShownArea: stageState?.shownArea, timeoutMs: 950)
            }
        }
        stageViewportConfigureTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(120))
            guard !Task.isCancelled, let self,
                  self.supportsDesktopStage,
                  self.isStageModeActive,
                  self.activeSessionId == sessionId,
                  let pending = self.lastStageViewport,
                  !pending.isApproximatelyEqual(to: self.lastSentStageViewport) else {
                return
            }
            let reqId = "host-desktop:cfg:stage-vp:" + UUID().uuidString
            let ok = self.send?(buildHostDesktopConfigureMessage(
                requestId: reqId,
                sessionId: sessionId,
                requestKeyframe: true,
                stageMode: .stage,
                viewportPoints: pending
            )) ?? false
            stageViewportLogger.debug(
                "updateStageViewport debounced vp=\(Int(pending.width), privacy: .public)x\(Int(pending.height), privacy: .public)@\(pending.scale, privacy: .public) sid=\(sessionId, privacy: .public) ok=\(ok, privacy: .public)"
            )
            if ok {
                self.lastSentStageViewport = pending
            }
        }
    }

    func setStageMode(_ mode: RemoteDesktopStageMode) {
        guard supportsDesktopStage else { return }
        if desiredStageMode != mode || stageState?.mode != mode {
            releaseAllMouseButtons(sendWireEvents: true)
        }
        userPickedStageMode = true
        desiredStageMode = mode
        if !userPickedPointerMode {
            pointerMode = mode == .stage ? .direct : .trackpad
        }
        clearStageSwitchingState()
        if mode == .desktop {
            clearStageLayoutSettling()
            stageTextFocus = StageTextFocusState(focused: false, caretNormRect: nil)
            stageTapFocusSettlement = nil
            lastStageTargetWindowId = nil
        } else {
            beginStageLayoutSettling(prevShownArea: stageState?.shownArea, timeoutMs: 1_100)
        }
        if let existing = stageState {
            let next = existing
            stageState = RemoteDesktopStageState(
                mode: mode,
                backend: mode == .stage ? (existing.backend == .desktop ? defaultStageVirtualBackend : existing.backend) : .desktop,
                activeWindowId: existing.activeWindowId,
                activePid: existing.activePid,
                activeAppName: existing.activeAppName,
                activeBundleId: existing.activeBundleId,
                activeDocumentPath: mode == .stage ? existing.activeDocumentPath : nil,
                shownArea: existing.shownArea,
                privacyCoverActive: existing.privacyCoverActive,
                secondaryWindowId: mode == .stage ? next.secondaryWindowId : nil,
                secondaryPid: mode == .stage ? next.secondaryPid : nil,
                secondaryAppName: mode == .stage ? next.secondaryAppName : nil,
                splitRatio: mode == .stage ? next.splitRatio : nil,
                dpiScalePercent: next.dpiScalePercent,
                refreshRate: next.refreshRate,
                nativeTouch: next.nativeTouch
            )
        }
        guard let sessionId = activeSessionId else { return }
        stageViewportConfigureTask?.cancel()
        let viewport = mode == .stage ? lastStageViewport : nil
        if mode == .stage {
            lastSentStageViewport = viewport
        }
        let reqId = "host-desktop:cfg:stage-mode:" + UUID().uuidString
        pendingStageModeRequestId = reqId
        pendingStageModeDeadlineNs = DispatchTime.now().uptimeNanoseconds &+ 6_000_000_000
        _ = send?(buildHostDesktopConfigureMessage(
            requestId: reqId,
            sessionId: sessionId,
            requestKeyframe: true,
            stageMode: mode,
            viewportPoints: viewport,
            privacyCover: desiredStagePrivacyCover ? true : nil
        ))
    }

    func recordStageTapNormY(_ normY: Double) {
        let clamped = RemoteDesktopInputGeometry.clampNorm(normY)
        if stageLastTapNormY != clamped {
            stageLastTapNormY = clamped
        }
        stageTextResetToken &+= 1
    }

    func showStageNotice(_ message: String) {
        let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        stageNotice = trimmed
        stageNoticeTask?.cancel()
        stageNoticeTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            self?.stageNotice = nil
        }
    }

    func setActiveHostId(_ hostId: String?) {
        if hostIconStore.setHostId(hostId) {
            stageLauncherWindows = []
            stageLauncherApps = []
            stageLauncherLoading = false
            latestStageLauncherRequestId = nil
            lastStageLauncherRequestAt = 0
            lastStageLauncherRequestKey = nil
        }
    }

    func purgeHostIconCache(hostId: String?) {
        hostIconStore.purgeHost(hostId)
    }

    func flushStageIconCacheForTesting() {
        hostIconStore.flushForTesting()
    }

    func setStageLauncherOpen(_ open: Bool) {
        if stageLauncherOpen == open { return }
        stageLauncherOpen = open
        if open {
            _ = requestStageLauncherList(includeThumbnails: true, force: true)
        }
    }

    @discardableResult
    func requestStageLauncherList(
        query: String? = nil,
        includeThumbnails: Bool = true,
        force: Bool = false
    ) -> Bool {
        guard supportsDesktopStage, let sessionId = activeSessionId else { return false }
        guard stateSnapshot?.activeSessionId == sessionId else { return false }
        let normalizedQuery = query?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let reqKey = "\(sessionId)|\(includeThumbnails)|\(normalizedQuery)"
        let now = ProcessInfo.processInfo.systemUptime
        let elapsed = now - lastStageLauncherRequestAt
        if !force && reqKey == lastStageLauncherRequestKey {
            if latestStageLauncherRequestId != nil && elapsed < 0.90 {
                return true
            }
            if (!stageLauncherWindows.isEmpty || !stageLauncherApps.isEmpty) && elapsed < 0.36 {
                return true
            }
        }
        let reqId = "host-desktop:stage:launcher:" + UUID().uuidString
        latestStageLauncherRequestId = reqId
        lastStageLauncherRequestAt = now
        lastStageLauncherRequestKey = reqKey
        stageLauncherLoading = true
        let knownIcons = hostIconStore.knownAppIds()
        let payload = buildHostDesktopStageLauncherListMessage(
            requestId: reqId,
            sessionId: sessionId,
            query: query,
            includeThumbnails: includeThumbnails,
            knownIconAppIds: knownIcons.isEmpty ? nil : knownIcons
        )
        let ok = send?(payload) ?? false
        if !ok, latestStageLauncherRequestId == reqId {
            latestStageLauncherRequestId = nil
            stageLauncherLoading = false
        }
        return ok
    }

    private func stageFrameMatchesExpectedGeometry(shownArea: RemoteDesktopStageRect?) -> Bool {
        let w = Double(frameSize.width)
        let h = Double(frameSize.height)
        guard w > 0, h > 0 else { return false }
        let staleArea = stagePendingViewportPrevShownArea
        let usableArea: RemoteDesktopStageRect? = {
            guard let area = shownArea, area.width > 0, area.height > 0, area != staleArea else {
                return nil
            }
            return area
        }()
        let targetAspect: Double
        if let area = usableArea {
            targetAspect = Double(area.width) / Double(area.height)
        } else if let vp = lastStageViewport, vp.width > 0, vp.height > 0 {
            targetAspect = vp.width / vp.height
        } else {
            return true
        }
        let frameAspect = w / h
        return abs(frameAspect - targetAspect) / targetAspect <= 0.14
    }

    private func beginStageLayoutSettling(prevShownArea: RemoteDesktopStageRect?, timeoutMs: Int = 850) {
        stageLayoutSettleTimeoutTask?.cancel()
        stageLayoutSettleRevealTask?.cancel()
        stageLayoutSettleRevealTask = nil
        stagePendingViewportPrevShownArea = prevShownArea
        if !stageLayoutSettling {
            stageLayoutSettling = true
        }
        stageLayoutSettleTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(timeoutMs))
            guard !Task.isCancelled else { return }
            self?.clearStageLayoutSettling()
        }
    }

    private func clearStageLayoutSettling() {
        stageLayoutSettleTimeoutTask?.cancel()
        stageLayoutSettleTimeoutTask = nil
        stageLayoutSettleRevealTask?.cancel()
        stageLayoutSettleRevealTask = nil
        stagePendingViewportPrevShownArea = nil
        if stageLayoutSettling {
            stageLayoutSettling = false
        }
    }

    private func tryScheduleStageRevealOnMatchingFrame() {
        let shownArea = stageState?.shownArea
        if stagePendingViewportPrevShownArea != nil,
           let shownArea,
           shownArea != stagePendingViewportPrevShownArea {
            stagePendingViewportPrevShownArea = nil
        }
        if stageLayoutSettling,
           stageState?.mode == .stage,
           hasReceivedFrame || frameSize.width > 0,
           stageFrameMatchesExpectedGeometry(shownArea: shownArea),
           stageLayoutSettleRevealTask == nil {
            stageLayoutSettleRevealTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(80))
                guard !Task.isCancelled, let self else { return }
                self.stageLayoutSettleRevealTask = nil
                self.clearStageLayoutSettling()
            }
        }
        if stageSwitchingTarget != nil,
           stageSwitchingStateConfirmed,
           decodedFrameCount > stageSwitchingMinFrameCount,
           stageFrameMatchesExpectedGeometry(shownArea: shownArea),
           stageSwitchingSettleRevealTask == nil {
            stageSwitchingSettleRevealTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(90))
                guard !Task.isCancelled, let self else { return }
                self.stageSwitchingSettleRevealTask = nil
                self.clearStageSwitchingState()
            }
        }
    }

    private func beginStageSwitching(_ target: StageSwitchingTarget) {
        releaseMouseButtonsForTargetSwitch()
        stageSwitchingTimeoutTask?.cancel()
        stageSwitchingOverlayDelayTask?.cancel()
        stageSwitchingFrameRevealTask?.cancel()
        stageSwitchingSettleRevealTask?.cancel()
        stageSwitchingSettleRevealTask = nil
        stageSwitchingTarget = target
        stageSwitchingOverlayVisible = false
        stageSwitchingStateConfirmed = false
        stageSwitchingMinFrameCount = decodedFrameCount
        stageTextResetToken &+= 1
        stageTextFocus = StageTextFocusState(focused: false, caretNormRect: nil)
        stageTapFocusSettlement = nil
        // Opaque porcelain curtain covers unresized frames immediately; debounce icon badge by 220ms
        // so fast window hot-switches cut cleanly without a spinner flash.
        stageSwitchingOverlayDelayTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(220))
            guard !Task.isCancelled, let self, self.stageSwitchingTarget != nil else { return }
            self.stageSwitchingOverlayVisible = true
        }
        stageSwitchingTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(22))
            guard !Task.isCancelled else { return }
            self?.clearStageSwitchingState()
        }
    }

    private func markStageSwitchConfirmed() {
        guard stageSwitchingTarget != nil else { return }
        if !stageSwitchingStateConfirmed {
            stageSwitchingStateConfirmed = true
            stageSwitchingMinFrameCount = decodedFrameCount
        }
        stageSwitchingFrameRevealTask?.cancel()
        stageSwitchingFrameRevealTask = Task { @MainActor [weak self] in
            // Fallback reveal if the target window is visually static and emits no delta frame.
            try? await Task.sleep(for: .milliseconds(550))
            guard !Task.isCancelled else { return }
            self?.clearStageSwitchingState()
        }
        tryScheduleStageRevealOnMatchingFrame()
    }

    private func confirmStageSwitchIfMatching(windowId: String?, bundleId: String?) {
        guard let target = stageSwitchingTarget else { return }
        if shouldConfirmStageSwitch(
            target: target,
            activeWindowId: windowId,
            activeBundleId: bundleId
        ) {
            markStageSwitchConfirmed()
        } else {
            tryScheduleStageRevealOnMatchingFrame()
        }
    }

    private func clearStageSwitchingState() {
        stageSwitchingTimeoutTask?.cancel()
        stageSwitchingTimeoutTask = nil
        stageSwitchingOverlayDelayTask?.cancel()
        stageSwitchingOverlayDelayTask = nil
        stageSwitchingFrameRevealTask?.cancel()
        stageSwitchingFrameRevealTask = nil
        stageSwitchingSettleRevealTask?.cancel()
        stageSwitchingSettleRevealTask = nil
        stageSwitchingTarget = nil
        stageSwitchingOverlayVisible = false
        stageSwitchingStateConfirmed = false
    }

    @discardableResult
    func focusStageWindow(_ window: StageLauncherWindow) -> Bool {
        guard supportsDesktopStage, let sessionId = activeSessionId else { return false }
        flushPendingStageViewportIfNeeded()
        let originWid = stageState?.activeWindowId
        lastStageTargetWindowId = window.windowId
        let target = StageSwitchingTarget(
            appId: window.bundleId ?? window.canonicalAppKey,
            bundleId: window.bundleId,
            appName: window.appName.isEmpty ? window.title : window.appName,
            windowId: window.windowId,
            originWindowId: originWid,
            pid: window.pid,
            iconPngBase64: window.iconPngBase64
                ?? hostIconStore.lookup(appId: window.bundleId, bundleId: window.bundleId)
        )
        beginStageSwitching(target)
        let reqId = "host-desktop:stage:action:" + UUID().uuidString
        latestStageActionRequestId = reqId
        let payload = buildHostDesktopStageWindowActionMessage(
            requestId: reqId,
            sessionId: sessionId,
            action: .focus,
            windowId: window.windowId,
            pid: window.pid,
            bundleId: window.bundleId,
            appId: window.bundleId,
            appName: window.appName
        )
        let ok = send?(payload) ?? false
        if !ok {
            clearStageSwitchingState()
        }
        return ok
    }

    @discardableResult
    func openStageApp(_ app: StageLauncherApp) -> Bool {
        guard supportsDesktopStage, let sessionId = activeSessionId else { return false }
        flushPendingStageViewportIfNeeded()
        let target = StageSwitchingTarget(
            appId: app.appId,
            bundleId: app.bundleId,
            appName: app.appName,
            windowId: nil,
            originWindowId: stageState?.activeWindowId,
            pid: app.pid,
            iconPngBase64: app.iconPngBase64
                ?? hostIconStore.lookup(appId: app.appId, bundleId: app.bundleId)
        )
        beginStageSwitching(target)
        let reqId = "host-desktop:stage:action:" + UUID().uuidString
        latestStageActionRequestId = reqId
        let payload = buildHostDesktopStageWindowActionMessage(
            requestId: reqId,
            sessionId: sessionId,
            action: .openApp,
            pid: app.pid,
            bundleId: app.bundleId,
            appId: app.appId,
            appName: app.appName
        )
        let ok = send?(payload) ?? false
        if !ok {
            clearStageSwitchingState()
        }
        return ok
    }

    @discardableResult
    func openNewStageWindow(bundleId: String?, appId: String?, appName: String?, pid: Int?) -> Bool {
        guard supportsDesktopStage, let sessionId = activeSessionId else { return false }
        flushPendingStageViewportIfNeeded()
        if let appName, !appName.isEmpty {
            beginStageSwitching(StageSwitchingTarget(
                appId: appId ?? bundleId,
                bundleId: bundleId,
                appName: appName,
                windowId: nil,
                originWindowId: stageState?.activeWindowId,
                pid: pid,
                iconPngBase64: hostIconStore.lookup(appId: appId ?? bundleId, bundleId: bundleId)
            ))
        }
        let reqId = "host-desktop:stage:action:" + UUID().uuidString
        latestStageActionRequestId = reqId
        let payload = buildHostDesktopStageWindowActionMessage(
            requestId: reqId,
            sessionId: sessionId,
            action: .newWindow,
            pid: pid,
            bundleId: bundleId,
            appId: appId,
            appName: appName
        )
        let ok = send?(payload) ?? false
        if !ok {
            clearStageSwitchingState()
        }
        return ok
    }

    @discardableResult
    func closeStageWindow(_ window: StageLauncherWindow) -> Bool {
        guard supportsDesktopStage, let sessionId = activeSessionId else { return false }
        if stageState?.activeWindowId == window.windowId {
            releaseMouseButtonsForTargetSwitch()
        }
        stageLauncherWindows.removeAll { $0.windowId == window.windowId }
        let reqId = "host-desktop:stage:action:" + UUID().uuidString
        let payload = buildHostDesktopStageWindowActionMessage(
            requestId: reqId,
            sessionId: sessionId,
            action: .close,
            windowId: window.windowId,
            pid: window.pid,
            bundleId: window.bundleId,
            appId: window.bundleId,
            appName: window.appName
        )
        return send?(payload) ?? false
    }

    @discardableResult
    func quitStageApp(
        windowId: String? = nil,
        pid: Int? = nil,
        bundleId: String? = nil,
        appId: String? = nil,
        appName: String? = nil
    ) -> Bool {
        guard supportsDesktopStage, let sessionId = activeSessionId else { return false }
        if isStageProtectedShellApp(bundleId: bundleId, appId: appId, appName: appName) {
            showStageNotice(L10n.tr("系统核心应用不可结束"))
            return false
        }
        releaseMouseButtonsForTargetSwitch()
        let targetBundleLower = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let targetAppIdLower = appId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let targetPid = (pid ?? 0) > 0 ? pid : nil

        stageLauncherWindows.removeAll { w in
            if let windowId, !windowId.isEmpty, w.windowId == windowId { return true }
            if let targetPid, w.pid == targetPid { return true }
            if let targetBundleLower, !targetBundleLower.isEmpty,
               w.bundleId?.lowercased() == targetBundleLower {
                return true
            }
            return false
        }
        stageLauncherApps = stageLauncherApps.map { a in
            let matchesPid = (targetPid != nil && a.pid == targetPid)
            let matchesBundle = (targetBundleLower != nil && !targetBundleLower!.isEmpty && (
                a.bundleId?.lowercased() == targetBundleLower ||
                    a.appId.lowercased() == targetBundleLower
            ))
            let matchesAppId = (targetAppIdLower != nil && !targetAppIdLower!.isEmpty &&
                a.appId.lowercased() == targetAppIdLower)
            guard matchesPid || matchesBundle || matchesAppId else { return a }
            return StageLauncherApp(
                appId: a.appId,
                appName: a.appName,
                bundleId: a.bundleId,
                pid: nil,
                isRunning: false,
                windowCount: 0,
                dockIndex: a.dockIndex,
                pinyinFull: a.pinyinFull,
                pinyinInitials: a.pinyinInitials,
                iconPngBase64: a.iconPngBase64
            )
        }

        let reqId = "host-desktop:stage:action:" + UUID().uuidString
        if let trimmedName = appName?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmedName.isEmpty {
            pendingStageQuitNames[reqId] = trimmedName
        }
        let payload = buildHostDesktopStageWindowActionMessage(
            requestId: reqId,
            sessionId: sessionId,
            action: .quitApp,
            windowId: windowId,
            pid: targetPid,
            bundleId: bundleId,
            appId: appId ?? bundleId,
            appName: appName
        )
        let sent = send?(payload) ?? false
        if !sent {
            pendingStageQuitNames.removeValue(forKey: reqId)
        }
        return sent
    }

    @discardableResult
    func snapSecondaryStageWindow(_ window: StageLauncherWindow, splitRatio: Double = 0.5) -> Bool {
        guard supportsDesktopStage, let sessionId = activeSessionId else { return false }
        let reqId = "host-desktop:stage:action:" + UUID().uuidString
        latestStageActionRequestId = reqId
        let payload = buildHostDesktopStageWindowActionMessage(
            requestId: reqId,
            sessionId: sessionId,
            action: .snapSecondary,
            windowId: window.windowId,
            pid: window.pid,
            bundleId: window.bundleId,
            appId: window.bundleId,
            appName: window.appName,
            splitRatio: splitRatio
        )
        return send?(payload) ?? false
    }

    @discardableResult
    func unsnapSecondaryStageWindow() -> Bool {
        guard supportsDesktopStage, let sessionId = activeSessionId else { return false }
        let reqId = "host-desktop:stage:action:" + UUID().uuidString
        latestStageActionRequestId = reqId
        let payload = buildHostDesktopStageWindowActionMessage(
            requestId: reqId,
            sessionId: sessionId,
            action: .unsnapSecondary
        )
        return send?(payload) ?? false
    }

    func setStagePrivacyCover(_ enabled: Bool) {
        guard supportsDesktopStage else { return }
        desiredStagePrivacyCover = enabled
        stagePrivacyCover = enabled
        guard let sessionId = activeSessionId else { return }
        let reqId = "host-desktop:cfg:privacy:" + UUID().uuidString
        pendingPrivacyCoverRequestId = reqId
        pendingPrivacyCoverDeadlineNs = DispatchTime.now().uptimeNanoseconds &+ 2_500_000_000
        _ = send?(buildHostDesktopConfigureMessage(
            requestId: reqId,
            sessionId: sessionId,
            privacyCover: enabled
        ))
    }

    @discardableResult
    func requestStageMenuList(parentPath: [Int]? = nil, query: String? = nil) -> Bool {
        guard supportsDesktopStage, let sessionId = activeSessionId else { return false }
        let trimmedQuery = query?.trimmingCharacters(in: .whitespacesAndNewlines)
        let reqId = "host-desktop:stage:menu:" + UUID().uuidString
        if let q = trimmedQuery, !q.isEmpty {
            latestStageMenuSearchRequestId = reqId
        }
        stageMenuLoading = true
        let payload = buildHostDesktopStageMenuListMessage(
            requestId: reqId,
            sessionId: sessionId,
            pid: stageState?.activePid,
            parentPath: parentPath,
            query: trimmedQuery
        )
        let ok = send?(payload) ?? false
        if !ok {
            stageMenuLoading = false
        }
        return ok
    }

    @discardableResult
    func invokeStageMenuItem(_ item: StageMenuItem) -> Bool {
        guard supportsDesktopStage, controlEnabled, item.enabled, !item.hasSubmenu,
              let sessionId = activeSessionId else { return false }
        let reqId = "host-desktop:stage:menu-invoke:" + UUID().uuidString
        let payload = buildHostDesktopStageMenuInvokeMessage(
            requestId: reqId,
            sessionId: sessionId,
            pid: stageState?.activePid,
            menuPath: item.menuPath
        )
        return send?(payload) ?? false
    }

    func consumeStageMenuState(_ raw: [String: Any]) {
        guard let snapshot = parseHostDesktopStageMenuStateMessage(raw) else { return }
        if let activeSid = activeSessionId, snapshot.sessionId != activeSid {
            return
        }
        stageMenuLoading = false
        if let pid = snapshot.pid, cachedStageMenuPid != pid {
            cachedStageMenuPid = pid
        }
        if let latestSearch = latestStageMenuSearchRequestId, latestSearch == snapshot.requestId {
            latestStageMenuSearchRequestId = nil
            stageMenuSearchItems = snapshot.items
            return
        }
        if let parent = snapshot.parentPath, !parent.isEmpty {
            let key = parent.map(String.init).joined(separator: ".")
            stageMenuChildrenByPathKey[key] = snapshot.items
        } else {
            stageMenuTopItems = snapshot.items
            if let first = snapshot.items.first(where: { $0.hasSubmenu }) {
                let firstKey = first.pathKey
                if stageMenuChildrenByPathKey[firstKey] == nil {
                    _ = requestStageMenuList(parentPath: first.menuPath)
                }
            }
        }
        if let err = snapshot.error, !err.isEmpty {
            showStageNotice(err)
        }
    }

    func consumeStageMenuInvokeResult(_ raw: [String: Any]) {
        guard let result = parseHostDesktopStageMenuInvokeResultMessage(raw) else { return }
        if let activeSid = activeSessionId, result.sessionId != activeSid {
            return
        }
        if result.ok {
            if let title = result.triggeredTitle, !title.isEmpty {
                showStageNotice(L10n.tr("已执行：{0}", title))
            }
        } else {
            showStageNotice(result.error ?? L10n.tr("菜单执行失败"))
        }
    }

    func sendStageTextCommit(text: String, backspacesBefore: Int = 0) {
        guard controlEnabled, let sessionId = activeSessionId else { return }
        let safeBackspaces = min(4096, max(0, backspacesBefore))
        guard !text.isEmpty || safeBackspaces > 0 else { return }
        let normalized = text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        if normalized.count > 1, normalized.contains("\n") {
            if mouseSwitchState.heldButtons.isEmpty {
                _ = stickyModifiers.consume()
            }
            if safeBackspaces > 0 {
                if supportsDesktopStage {
                    let bsReqId = "host-desktop:stage:text:" + UUID().uuidString
                    let bsPayload = buildHostDesktopStageTextCommitMessage(
                        requestId: bsReqId,
                        sessionId: sessionId,
                        text: "",
                        backspacesBefore: safeBackspaces
                    )
                    dispatchRealtimeControl(bsPayload, reliable: true)
                } else {
                    sendRepeatedKeyPress("Backspace", count: safeBackspaces)
                }
            }
            _ = writeHostClipboardAndPaste(normalized)
            return
        }
        if safeBackspaces == 0,
           text.count == 1,
           let scalar = text.unicodeScalars.first,
           remoteDesktopShouldInterceptImeScalar(scalar, stickyModifiers: stickyModifiers) {
            if scalar.value == 0x20 {
                sendKeyPress("Space")
            } else {
                sendKeyPress(text.lowercased())
            }
            return
        }
        if supportsDesktopStage {
            if mouseSwitchState.heldButtons.isEmpty {
                _ = stickyModifiers.consume()
            }
            let reqId = "host-desktop:stage:text:" + UUID().uuidString
            let payload = buildHostDesktopStageTextCommitMessage(
                requestId: reqId,
                sessionId: sessionId,
                text: text,
                backspacesBefore: safeBackspaces > 0 ? safeBackspaces : nil
            )
            dispatchRealtimeControl(payload, reliable: true)
            return
        }
        if safeBackspaces > 0 {
            sendRepeatedKeyPress("Backspace", count: safeBackspaces)
        }
        if !text.isEmpty {
            sendText(text)
        }
    }

    func consumeStageLauncherState(_ raw: [String: Any]) {
        guard let snapshot = parseHostDesktopStageLauncherStateMessage(raw) else { return }
        if let activeSid = activeSessionId, snapshot.sessionId != activeSid {
            return
        }
        if let latest = latestStageLauncherRequestId, latest == snapshot.requestId {
            latestStageLauncherRequestId = nil
        }
        stageLauncherLoading = false
        let hydrated = hostIconStore.ingestAndHydrate(apps: snapshot.apps, windows: snapshot.windows)
        #if canImport(UIKit)
        StageIconCache.shared.ingest(apps: hydrated.apps, windows: hydrated.windows)
        #endif
        stageLauncherWindows = hydrated.windows
        stageLauncherApps = hydrated.apps
        if let err = snapshot.error, !err.isEmpty {
            showStageNotice(err)
        }
    }

    func consumeStageWindowActionResult(_ raw: [String: Any]) {
        guard let result = parseHostDesktopStageWindowActionResultMessage(raw) else { return }
        let quitName = pendingStageQuitNames.removeValue(forKey: result.requestId)
        if let activeSid = activeSessionId, result.sessionId != activeSid {
            return
        }
        let isLatestAction = latestStageActionRequestId == result.requestId
        if isLatestAction {
            latestStageActionRequestId = nil
        }
        if result.ok {
            switch result.action {
            case .focus, .openApp:
                if isLatestAction || stageSwitchingTarget != nil {
                    markStageSwitchConfirmed()
                }
            case .newWindow:
                if let winId = result.windowId, !winId.isEmpty, (isLatestAction || stageSwitchingTarget != nil) {
                    markStageSwitchConfirmed()
                }
            case .close:
                if let winId = result.windowId {
                    stageLauncherWindows.removeAll { $0.windowId == winId }
                }
                if stageLauncherOpen {
                    _ = requestStageLauncherList(includeThumbnails: true, force: true)
                }
            case .quitApp:
                if let quitName, !quitName.isEmpty {
                    showStageNotice(L10n.tr("已结束 {0}", quitName))
                } else {
                    showStageNotice(L10n.tr("已结束应用与后台进程"))
                }
                if stageLauncherOpen {
                    _ = requestStageLauncherList(includeThumbnails: true, force: true)
                }
            case .snapSecondary:
                showStageNotice(L10n.tr("已贴靠下半屏"))
                if stageLauncherOpen {
                    _ = requestStageLauncherList(includeThumbnails: true, force: true)
                }
            case .unsnapSecondary:
                if var prev = stageState {
                    prev.secondaryWindowId = nil
                    prev.secondaryPid = nil
                    prev.secondaryAppName = nil
                    prev.splitRatio = nil
                    stageState = prev
                }
                showStageNotice(L10n.tr("已退出上下分屏"))
                if stageLauncherOpen {
                    _ = requestStageLauncherList(includeThumbnails: true, force: true)
                }
            }
        } else {
            if isLatestAction {
                clearStageSwitchingState()
            }
            if result.error == "stage_action_cancelled" || result.error == "superseded" {
                return
            }
            let message: String
            if result.error == "protected_system_app" {
                message = L10n.tr("系统核心应用不可结束")
            } else {
                message = result.error ?? L10n.tr("窗口已关闭")
            }
            showStageNotice(message)
            if (result.action == .focus || result.action == .close || result.action == .quitApp) && stageLauncherOpen {
                _ = requestStageLauncherList(includeThumbnails: true, force: true)
            }
        }
    }

    func consumeStageTextCommitResult(_ raw: [String: Any]) {
        guard let result = parseHostDesktopStageTextCommitResultMessage(raw) else { return }
        if let activeSid = activeSessionId, result.sessionId != activeSid {
            return
        }
        if !result.ok, let err = result.error, !err.isEmpty {
            showStageNotice(err)
        }
    }

    func consumeStageEvent(_ raw: [String: Any]) {
        guard let event = parseHostDesktopStageEventMessage(raw) else { return }
        if let activeSid = activeSessionId, event.sessionId != activeSid {
            return
        }
        switch event.eventKind {
        case .windowClosed:
            if let closedId = event.windowId {
                if stageSwitchingTarget?.windowId == closedId || stageState?.activeWindowId == closedId {
                    clearStageSwitchingState()
                }
                stageLauncherWindows.removeAll { $0.windowId == closedId }
                if lastStageTargetWindowId == closedId {
                    lastStageTargetWindowId = nil
                }
                if stageState?.activeWindowId == closedId {
                    releaseMouseButtonsForTargetSwitch()
                    let prev = stageState
                    stageState = RemoteDesktopStageState(
                        mode: prev?.mode ?? .stage,
                        backend: prev?.backend ?? defaultStageVirtualBackend,
                        activeWindowId: nil,
                        activePid: nil,
                        activeAppName: nil,
                        activeBundleId: nil,
                        shownArea: prev?.shownArea,
                        privacyCoverActive: prev?.privacyCoverActive,
                        secondaryWindowId: nil,
                        secondaryPid: nil,
                        secondaryAppName: nil,
                        splitRatio: nil,
                        dpiScalePercent: prev?.dpiScalePercent,
                        refreshRate: prev?.refreshRate,
                        nativeTouch: prev?.nativeTouch
                    )
                    stageTextFocus = StageTextFocusState(focused: false, caretNormRect: nil)
                    stageTapFocusSettlement = nil
                    stageTextResetToken &+= 1
                    showStageNotice(L10n.tr("窗口已关闭"))
                    stageRequestedLauncherOpenToken &+= 1
                    if stageLauncherOpen {
                        _ = requestStageLauncherList(includeThumbnails: true, force: true)
                    }
                } else if stageState?.secondaryWindowId == closedId, var prev = stageState {
                    prev.secondaryWindowId = nil
                    prev.secondaryPid = nil
                    prev.secondaryAppName = nil
                    prev.splitRatio = nil
                    stageState = prev
                    showStageNotice(L10n.tr("已退出上下分屏"))
                }
            }
        case .focusChanged:
            let prev = stageState
            let prevWinId = prev?.activeWindowId
            let nextWinId = event.windowId ?? prevWinId
            reconcileMouseHoldForStageTargetTransition(
                previousMode: prev?.mode ?? .stage,
                previousWindowId: prevWinId,
                nextWindowId: nextWinId,
                nextMode: .stage
            )
            if let newPid = event.pid, newPid != prev?.activePid {
                stageMenuTopItems = []
                stageMenuChildrenByPathKey = [:]
                stageMenuSearchItems = []
                cachedStageMenuPid = newPid
            }
            let nextDocPath: String? = {
                if event.hasActiveDocumentPath { return event.activeDocumentPath }
                if let wid = event.windowId, wid != prev?.activeWindowId { return nil }
                return prev?.activeDocumentPath
            }()
            if let wid = event.windowId {
                lastStageTargetWindowId = wid
            }
            stageState = RemoteDesktopStageState(
                mode: prev?.mode ?? .stage,
                backend: prev?.backend ?? defaultStageVirtualBackend,
                activeWindowId: event.windowId ?? prev?.activeWindowId,
                activePid: event.pid ?? prev?.activePid,
                activeAppName: event.appName ?? prev?.activeAppName,
                activeBundleId: event.bundleId ?? prev?.activeBundleId,
                activeDocumentPath: nextDocPath,
                shownArea: event.shownArea ?? prev?.shownArea,
                privacyCoverActive: prev?.privacyCoverActive,
                secondaryWindowId: prev?.secondaryWindowId,
                secondaryPid: prev?.secondaryPid,
                secondaryAppName: prev?.secondaryAppName,
                splitRatio: prev?.splitRatio,
                dpiScalePercent: prev?.dpiScalePercent,
                refreshRate: prev?.refreshRate,
                nativeTouch: prev?.nativeTouch
            )
            stageTextFocus = StageTextFocusState(focused: false, caretNormRect: nil)
            stageTapFocusSettlement = nil
            stageTextResetToken &+= 1
            confirmStageSwitchIfMatching(
                windowId: event.windowId,
                bundleId: event.bundleId
            )
        case .layoutUpdated:
            if event.shownArea != nil || event.hasActiveDocumentPath {
                let prev = stageState
                stageState = RemoteDesktopStageState(
                    mode: prev?.mode ?? .stage,
                    backend: prev?.backend ?? defaultStageVirtualBackend,
                    activeWindowId: event.windowId ?? prev?.activeWindowId,
                    activePid: event.pid ?? prev?.activePid,
                    activeAppName: event.appName ?? prev?.activeAppName,
                    activeBundleId: event.bundleId ?? prev?.activeBundleId,
                    activeDocumentPath: event.hasActiveDocumentPath ? event.activeDocumentPath : prev?.activeDocumentPath,
                    shownArea: event.shownArea ?? prev?.shownArea,
                    privacyCoverActive: prev?.privacyCoverActive,
                    secondaryWindowId: prev?.secondaryWindowId,
                    secondaryPid: prev?.secondaryPid,
                    secondaryAppName: prev?.secondaryAppName,
                    splitRatio: prev?.splitRatio,
                    dpiScalePercent: prev?.dpiScalePercent,
                    refreshRate: prev?.refreshRate,
                    nativeTouch: prev?.nativeTouch
                )
                if event.shownArea != nil {
                    tryScheduleStageRevealOnMatchingFrame()
                }
            }
        case .textFocus:
            let nextFocused = event.focused ?? false
            let nextSecure = nextFocused ? (event.secure ?? stageTextFocus.secure) : false
            stageTextFocus = StageTextFocusState(
                focused: nextFocused,
                caretNormRect: event.caretNormRect,
                secure: nextSecure
            )
            if event.tapTriggered == true {
                stageTapFocusSeq &+= 1
                stageTapFocusSettlement = StageTapFocusSettlement(
                    seq: stageTapFocusSeq,
                    focused: nextFocused,
                    tapHitEditable: event.tapHitEditable ?? false,
                    secure: nextSecure
                )
            }
        case .privacyCoverChanged:
            pendingPrivacyCoverRequestId = nil
            pendingPrivacyCoverDeadlineNs = 0
            let active = event.privacyCoverActive ?? false
            let wasActive = stagePrivacyCover
            desiredStagePrivacyCover = active
            stagePrivacyCover = active
            if let prev = stageState {
                stageState = RemoteDesktopStageState(
                    mode: prev.mode,
                    backend: prev.backend,
                    activeWindowId: prev.activeWindowId,
                    activePid: prev.activePid,
                    activeAppName: prev.activeAppName,
                    activeBundleId: prev.activeBundleId,
                    activeDocumentPath: prev.activeDocumentPath,
                    shownArea: prev.shownArea,
                    privacyCoverActive: active
                )
            }
            if wasActive && !active {
                showStageNotice(L10n.tr("隐私黑屏已在电脑端解除"))
            }
        }
    }

    func consumeArtifactChunk(_ chunk: ArtifactChunk) {
        guard isRemoteDesktopTransferId(chunk.transferId),
              chunk.transferId == activeSessionId else {
            return
        }
        if RemoteDesktopAudioPacket.isAudioPacket(chunk.bytes) {
            if let audioPacket = try? RemoteDesktopAudioPacket.decode(chunk.bytes) {
                decodedAudioPacketCount += 1
                onAudioPacketReceived?(audioPacket)
                if audioEnabled {
                    audioPlayer.enqueue(audioPacket)
                }
            }
            return
        }
        guard let mediaFrame = try? RemoteDesktopMediaFrame.decode(chunk.bytes) else {
            return
        }
        if udpDirectActive, stateSnapshot?.transportMode != .udpP2P {
            udpDirectActive = false
            udpPeerIsLan = false
        }
        decoder.enqueue(mediaFrame, sessionId: chunk.transferId)
    }
}
