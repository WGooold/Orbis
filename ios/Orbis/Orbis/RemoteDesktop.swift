import Foundation
import Combine
import CryptoKit
import Network
import CoreGraphics
import ImageIO
import CoreMedia
import CoreVideo
import VideoToolbox
import AVFoundation
#if canImport(UIKit)
import UIKit
#endif

let hostRemoteDesktopFeature = "host.desktop.v1"
let remoteDesktopBinaryRuntimeId = "host:desktop"
let remoteDesktopTransferPrefix = "orbis-desktop:"
let remoteDesktopMediaHeaderBytes = 20
let remoteDesktopMaxFrameBytes = 960 * 1024

private let remoteDesktopMediaMagic: [UInt8] = [0x4f, 0x52, 0x42, 0x44] // "ORBD"
private let remoteDesktopUdpMagic: [UInt8] = [0x4f, 0x52, 0x42, 0x55]   // "ORBU"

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
    case h264
    case jpeg

    var displayLabel: String {
        switch self {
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
}

struct RemoteDesktopPermissions: Equatable, Sendable {
    let screenRecording: String
    let accessibility: String
}

struct RemoteDesktopPolicy: Equatable, Sendable {
    let enabled: Bool
    let allowInput: Bool
    let mcpMode: String?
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
}

struct RemoteDesktopCursorState: Equatable, Sendable {
    let displayId: String
    let normX: Double
    let normY: Double
    let visible: Bool
    let shape: RemoteDesktopCursorShape?
}

struct HostDesktopStateSnapshot: Equatable, Sendable {
    let requestId: String?
    let platform: String
    let policy: RemoteDesktopPolicy
    let permissions: RemoteDesktopPermissions
    let displays: [RemoteDesktopDisplay]
    let supportedCodecs: [RemoteDesktopCodec]
    let activeSessionId: String?
    let activeDisplayId: String?
    let activeCodec: RemoteDesktopCodec?
    let transportMode: RemoteDesktopTransportMode?
    let targetBitrateKbps: Int?
    let targetFps: Int?
    let udpOffer: RemoteDesktopUdpOffer?
    let error: String?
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
    let error: String?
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
        modifiers: [RemoteDesktopModifier] = []
    )
    case key(
        action: String,
        key: String,
        modifiers: [RemoteDesktopModifier] = []
    )
    case text(String)

    private static func orderedModifiers(_ list: [RemoteDesktopModifier]) -> [String] {
        guard !list.isEmpty else { return [] }
        let set = Set(list)
        return RemoteDesktopModifier.canonicalWireOrder.filter { set.contains($0) }.map(\.rawValue)
    }

    func toWireObject() -> [String: Any] {
        switch self {
        case let .mouse(action, button, displayId, normX, normY, deltaX, deltaY, scrollX, scrollY, modifiers):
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
            let mods = Self.orderedModifiers(modifiers)
            if !mods.isEmpty { out["modifiers"] = mods }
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
        }
    }
}

// MARK: - Sticky Modifiers, Input Geometry & Formatting

struct RemoteDesktopStickyModifiers: Equatable, Sendable {
    private(set) var armed: Set<RemoteDesktopModifier> = []

    var isEmpty: Bool { armed.isEmpty }

    var orderedList: [RemoteDesktopModifier] {
        RemoteDesktopModifier.canonicalWireOrder.filter { armed.contains($0) }
    }

    func isArmed(_ modifier: RemoteDesktopModifier) -> Bool {
        armed.contains(modifier)
    }

    mutating func toggle(_ modifier: RemoteDesktopModifier) {
        if armed.contains(modifier) {
            armed.remove(modifier)
        } else {
            armed.insert(modifier)
        }
    }

    mutating func consume() -> [RemoteDesktopModifier] {
        let current = orderedList
        armed.removeAll()
        return current
    }

    mutating func clear() {
        armed.removeAll()
    }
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

    static func fittedVideoRect(containerSize: CGSize, videoSize: CGSize) -> CGRect {
        guard containerSize.width > 0, containerSize.height > 0 else { return .zero }
        guard videoSize.width > 0, videoSize.height > 0 else {
            return CGRect(origin: .zero, size: containerSize)
        }
        let scale = min(containerSize.width / videoSize.width, containerSize.height / videoSize.height)
        let fittedWidth = videoSize.width * scale
        let fittedHeight = videoSize.height * scale
        return CGRect(
            x: (containerSize.width - fittedWidth) * 0.5,
            y: (containerSize.height - fittedHeight) * 0.5,
            width: fittedWidth,
            height: fittedHeight
        )
    }

    static func normalizePoint(_ point: CGPoint, in videoRect: CGRect) -> (normX: Double, normY: Double)? {
        guard videoRect.width > 0, videoRect.height > 0 else { return nil }
        let rawX = Double((point.x - videoRect.minX) / videoRect.width) * 1000.0
        let rawY = Double((point.y - videoRect.minY) / videoRect.height) * 1000.0
        return (clampNorm(rawX), clampNorm(rawY))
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

func formatRemoteDesktopTransportBadge(
    activePath: String?,
    transportMode: RemoteDesktopTransportMode?,
    udpDirectActive: Bool,
    codec: RemoteDesktopCodec?
) -> String {
    let route: String
    if udpDirectActive || transportMode == .udpP2P {
        route = "P2P"
    } else if activePath == "lan" {
        route = "LAN"
    } else {
        route = "Relay"
    }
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

func buildHostDesktopStartMessage(
    protocolVersion: Int = orbisProtocolVersion,
    requestId: String,
    sessionId: String,
    displayId: String? = nil,
    quality: RemoteDesktopQualityPreset = .auto,
    maxDimension: Int? = nil,
    maxFps: Int? = nil,
    preferredCodecs: [RemoteDesktopCodec]? = [.h264, .jpeg],
    controlEnabled: Bool = false,
    udpCandidates: [RemoteDesktopUdpCandidate]? = nil
) -> [String: Any] {
    var msg: [String: Any] = [
        "type": "host.desktop.start",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "sessionId": sessionId,
        "quality": quality.rawValue,
        "controlEnabled": controlEnabled,
    ]
    if let displayId, !displayId.isEmpty {
        msg["displayId"] = displayId
    }
    if let maxDimension {
        msg["maxDimension"] = min(3840, max(320, maxDimension))
    }
    if let maxFps {
        msg["maxFps"] = min(60, max(1, maxFps))
    }
    if let preferredCodecs, !preferredCodecs.isEmpty {
        msg["preferredCodecs"] = Array(preferredCodecs.prefix(2)).map(\.rawValue)
    }
    if let udpCandidates, !udpCandidates.isEmpty {
        msg["udpCandidates"] = Array(udpCandidates.prefix(16)).map { $0.toWireObject() }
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
    controlEnabled: Bool? = nil,
    requestKeyframe: Bool? = nil,
    udpCandidates: [RemoteDesktopUdpCandidate]? = nil
) -> [String: Any] {
    var msg: [String: Any] = [
        "type": "host.desktop.configure",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "sessionId": sessionId,
    ]
    if let displayId, !displayId.isEmpty { msg["displayId"] = displayId }
    if let quality { msg["quality"] = quality.rawValue }
    if let maxDimension { msg["maxDimension"] = min(3840, max(320, maxDimension)) }
    if let maxFps { msg["maxFps"] = min(60, max(1, maxFps)) }
    if let controlEnabled { msg["controlEnabled"] = controlEnabled }
    if let requestKeyframe { msg["requestKeyframe"] = requestKeyframe }
    if let udpCandidates, !udpCandidates.isEmpty {
        msg["udpCandidates"] = Array(udpCandidates.prefix(16)).map { $0.toWireObject() }
    }
    return msg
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
    text: String? = nil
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

func parseHostDesktopStateMessage(_ raw: [String: Any]) -> HostDesktopStateSnapshot? {
    guard (raw["type"] as? String ?? "host.desktop.state") == "host.desktop.state",
          let policyDict = raw["policy"] as? [String: Any],
          let permsDict = raw["permissions"] as? [String: Any] else {
        return nil
    }

    let policy = RemoteDesktopPolicy(
        enabled: policyDict["enabled"] as? Bool ?? false,
        allowInput: policyDict["allowInput"] as? Bool ?? false,
        mcpMode: rdOptionalString(policyDict["mcpMode"])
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
            isPrimary: d["isPrimary"] as? Bool ?? false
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
        udpOffer = RemoteDesktopUdpOffer(sessionKey: sessionKey, token: token, candidates: candidates)
    }

    let activeCodec = rdOptionalString(raw["activeCodec"]).flatMap { RemoteDesktopCodec(rawValue: $0) }
    let transportMode = rdOptionalString(raw["transportMode"]).flatMap { RemoteDesktopTransportMode(rawValue: $0) }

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
        transportMode: transportMode,
        targetBitrateKbps: rdOptionalInt(raw["targetBitrateKbps"]),
        targetFps: rdOptionalInt(raw["targetFps"]),
        udpOffer: udpOffer,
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
    return HostDesktopClipboardResult(
        requestId: requestId,
        sessionId: sessionId,
        ok: raw["ok"] as? Bool ?? false,
        text: raw["text"] as? String,
        error: rdOptionalString(raw["error"])
    )
}

// MARK: - Binary Media Frame ("ORBD", 20 bytes)

enum RemoteDesktopProtocolError: Error, Equatable {
    case invalidMediaFrame
    case invalidUdpPacket
    case invalidSessionKey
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
        out.append(codec == .h264 ? 1 : 2)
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

    /// `"ORBU" + 0x01 + 0x00,0x00,0x00 + 12B nonce + AES.GCM.seal(tokenBytes, using: key, nonce: nonce, authenticating: header[0..<8]).ciphertext+tag`
    static func encodePing(
        token: String,
        key: SymmetricKey,
        packetType: UInt8 = pingType,
        nonce: AES.GCM.Nonce? = nil
    ) throws -> Data {
        let header = Data(remoteDesktopUdpMagic + [packetType, 0x00, 0x00, 0x00])
        let actualNonce = nonce ?? AES.GCM.Nonce()
        let tokenBytes = Data(token.utf8)
        let sealed = try AES.GCM.seal(tokenBytes, using: key, nonce: actualNonce, authenticating: header)
        var out = Data(capacity: 8 + 12 + sealed.ciphertext.count + sealed.tag.count)
        out.append(header)
        out.append(contentsOf: actualNonce)
        out.append(sealed.ciphertext)
        out.append(sealed.tag)
        return out
    }

    static func decodeHandshake(
        _ packet: Data,
        expectedType: UInt8 = pingType,
        key: SymmetricKey,
        expectedToken: String? = nil
    ) throws -> String {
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
        if let expectedToken {
            let expectedBytes = Data(expectedToken.utf8)
            // Host pong appends 4-byte uint32 BE clientSeq after the UTF-8 token.
            if opened == expectedBytes ||
                (opened.count == expectedBytes.count + 4 && opened.prefix(expectedBytes.count) == expectedBytes) {
                return expectedToken
            }
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        guard let token = String(data: opened, encoding: .utf8) else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        return token
    }

    /// `"ORBU" + 0x03 + chunkIdx + chunkCount + 0x00 + frameSeq(4B BE) + 12B nonce + ciphertext+16B tag`
    static func encodeMediaChunk(
        frameSeq: UInt32,
        chunkIndex: UInt8,
        chunkCount: UInt8,
        payload: Data,
        key: SymmetricKey,
        nonce: AES.GCM.Nonce? = nil
    ) throws -> Data {
        guard chunkCount >= 1, chunkIndex < chunkCount else {
            throw RemoteDesktopProtocolError.invalidUdpPacket
        }
        var header = Data(capacity: 12)
        header.append(contentsOf: remoteDesktopUdpMagic)
        header.append(mediaChunkType)
        header.append(chunkIndex)
        header.append(chunkCount)
        header.append(0x00)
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
        let chunkIdx = Int(packet[s + 5])
        let chunkCount = Int(packet[s + 6])
        guard chunkCount >= 1, chunkIdx < chunkCount, packet[s + 7] == 0x00 else {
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
}

final class RemoteDesktopUdpReassembler {
    private struct PartialFrame {
        let chunkCount: Int
        var chunks: [Int: Data]
        var totalBytes: Int
        let createdAtNs: UInt64
    }

    private let maxInFlightFrames: Int
    private let ttlNs: UInt64
    private var partials: [UInt32: PartialFrame] = [:]
    private var completedRecent: Set<UInt32> = []
    private var completedOrder: [UInt32] = []

    init(maxInFlightFrames: Int = 16, ttlNs: UInt64 = 1_500_000_000) {
        self.maxInFlightFrames = max(2, maxInFlightFrames)
        self.ttlNs = ttlNs
    }

    func reset() {
        partials.removeAll()
        completedRecent.removeAll()
        completedOrder.removeAll()
    }

    func ingest(
        _ chunk: RemoteDesktopUdpPacket.MediaChunk,
        nowNs: UInt64 = DispatchTime.now().uptimeNanoseconds
    ) -> (frameSeq: UInt32, data: Data)? {
        guard chunk.chunkCount >= 1,
              chunk.chunkIndex >= 0,
              chunk.chunkIndex < chunk.chunkCount,
              chunk.payload.count <= remoteDesktopMaxFrameBytes else {
            return nil
        }

        if completedRecent.contains(chunk.frameSeq) {
            return nil
        }

        evictExpired(nowNs: nowNs)

        if chunk.chunkCount == 1 {
            markCompleted(chunk.frameSeq)
            return (chunk.frameSeq, chunk.payload)
        }

        var entry = partials[chunk.frameSeq] ?? PartialFrame(
            chunkCount: chunk.chunkCount,
            chunks: [:],
            totalBytes: 0,
            createdAtNs: nowNs
        )
        guard entry.chunkCount == chunk.chunkCount else {
            partials.removeValue(forKey: chunk.frameSeq)
            return nil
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
            markCompleted(chunk.frameSeq)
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

    private func evictExpired(nowNs: UInt64) {
        guard !partials.isEmpty else { return }
        partials = partials.filter { _, value in
            nowNs < value.createdAtNs || (nowNs - value.createdAtNs) <= ttlNs
        }
    }

    private func markCompleted(_ seq: UInt32) {
        guard !completedRecent.contains(seq) else { return }
        completedRecent.insert(seq)
        completedOrder.append(seq)
        if completedOrder.count > 64 {
            let dropped = completedOrder.removeFirst()
            completedRecent.remove(dropped)
        }
    }
}

final class RemoteDesktopUdpClient {
    private let queue = DispatchQueue(label: "com.orbis.remote-desktop.udp", qos: .userInteractive)
    private let reassembler = RemoteDesktopUdpReassembler()
    private var connections: [NWConnection] = []
    private var activeOffer: RemoteDesktopUdpOffer?
    private var symmetricKey: SymmetricKey?
    private var pingTimer: DispatchSourceTimer?
    private var pingCount = 0
    private var markedActive = false
    private var stopped = true

    var onMediaFrame: ((RemoteDesktopMediaFrame) -> Void)?
    var onActiveChanged: ((Bool) -> Void)?

    func connect(offer: RemoteDesktopUdpOffer) {
        queue.async { [weak self] in
            guard let self else { return }
            if !self.stopped, self.activeOffer == offer {
                return
            }
            self.stopOnQueue()
            guard !offer.candidates.isEmpty,
                  let key = try? RemoteDesktopUdpPacket.symmetricKey(fromBase64URL: offer.sessionKey) else {
                return
            }
            self.activeOffer = offer
            self.symmetricKey = key
            self.stopped = false
            self.pingCount = 0
            self.markedActive = false
            self.reassembler.reset()

            let sortedCandidates = offer.candidates.prefix(8).sorted { lhs, rhs in
                if lhs.family != rhs.family { return lhs.family == "ipv4" }
                return lhs.port < rhs.port
            }

            for candidate in sortedCandidates {
                guard (1...65_535).contains(candidate.port),
                      let port = NWEndpoint.Port(rawValue: UInt16(candidate.port)) else { continue }
                let params = NWParameters.udp
                params.serviceClass = .interactiveVideo
                let conn = NWConnection(host: NWEndpoint.Host(candidate.address), port: port, using: params)
                self.connections.append(conn)
                self.setupConnection(conn, token: offer.token, key: key)
                conn.start(queue: self.queue)
            }

            self.startPingTimer(token: offer.token, key: key)
        }
    }

    func stop() {
        queue.async { [weak self] in
            self?.stopOnQueue()
        }
    }

    private func setupConnection(_ conn: NWConnection, token: String, key: SymmetricKey) {
        conn.stateUpdateHandler = { [weak self, weak conn] state in
            guard let self, let conn, !self.stopped else { return }
            if case .ready = state {
                self.sendPing(on: conn, token: token, key: key)
                self.receiveLoop(on: conn, expectedToken: token, key: key)
            }
        }
    }

    private func startPingTimer(token: String, key: SymmetricKey) {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + .milliseconds(150), repeating: .milliseconds(350))
        timer.setEventHandler { [weak self] in
            guard let self, !self.stopped else { return }
            self.pingCount += 1
            // After initial burst (10 probes ~ 3.5s), slow keepalive pings to every ~2.1s.
            if self.pingCount > 10 && (self.pingCount % 6) != 0 {
                return
            }
            for conn in self.connections where conn.state == .ready {
                self.sendPing(on: conn, token: token, key: key)
            }
        }
        pingTimer = timer
        timer.resume()
    }

    private func sendPing(on conn: NWConnection, token: String, key: SymmetricKey) {
        guard let packet = try? RemoteDesktopUdpPacket.encodePing(token: token, key: key) else { return }
        conn.send(content: packet, completion: .contentProcessed { _ in })
    }

    private func receiveLoop(on conn: NWConnection, expectedToken: String, key: SymmetricKey) {
        conn.receiveMessage { [weak self, weak conn] content, _, _, error in
            guard let self, let conn, !self.stopped else { return }
            if let data = content, data.count >= 24 {
                self.handleDatagram(data, expectedToken: expectedToken, key: key)
            }
            if error == nil {
                self.receiveLoop(on: conn, expectedToken: expectedToken, key: key)
            }
        }
    }

    private func handleDatagram(_ data: Data, expectedToken: String, key: SymmetricKey) {
        let s = data.startIndex
        guard data.count >= 28,
              data[s] == remoteDesktopUdpMagic[0],
              data[s + 1] == remoteDesktopUdpMagic[1],
              data[s + 2] == remoteDesktopUdpMagic[2],
              data[s + 3] == remoteDesktopUdpMagic[3] else {
            return
        }
        let kind = data[s + 4]
        if kind == RemoteDesktopUdpPacket.pongType {
            if let tok = try? RemoteDesktopUdpPacket.decodeHandshake(
                data,
                expectedType: RemoteDesktopUdpPacket.pongType,
                key: key,
                expectedToken: expectedToken
            ), tok == expectedToken {
                noteActive()
            }
            return
        }
        guard kind == RemoteDesktopUdpPacket.mediaChunkType,
              let chunk = try? RemoteDesktopUdpPacket.decodeMediaChunk(data, key: key) else {
            return
        }
        noteActive()
        guard let assembled = reassembler.ingest(chunk),
              let mediaFrame = try? RemoteDesktopMediaFrame.decode(assembled.data) else {
            return
        }
        onMediaFrame?(mediaFrame)
    }

    private func noteActive() {
        guard !markedActive else { return }
        markedActive = true
        onActiveChanged?(true)
    }

    private func stopOnQueue() {
        let wasActive = markedActive
        stopped = true
        markedActive = false
        activeOffer = nil
        symmetricKey = nil
        pingTimer?.cancel()
        pingTimer = nil
        for conn in connections {
            conn.stateUpdateHandler = nil
            conn.cancel()
        }
        connections.removeAll()
        reassembler.reset()
        if wasActive {
            onActiveChanged?(false)
        }
    }

    deinit {
        pingTimer?.cancel()
        for conn in connections {
            conn.cancel()
        }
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

    private let queue = DispatchQueue(label: "com.orbis.remote-desktop.decode", qos: .userInteractive)
    private var currentSessionId: String?
    private var lastProcessedSeq: UInt32?
    private var lastDecodedSeq: UInt32?
    private var awaitingKeyframe = true
    private var activeSPS: Data?
    private var activePPS: Data?
    private var formatDescription: CMVideoFormatDescription?
    private var decompressionSession: VTDecompressionSession?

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

    func reset(sessionId: String? = nil) {
        queue.async { [weak self] in
            self?.resetOnQueue(sessionId: sessionId)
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
        activeSPS = nil
        activePPS = nil
        formatDescription = nil
        if let session = decompressionSession {
            VTDecompressionSessionInvalidate(session)
            decompressionSession = nil
        }
    }

    private func decodeOnQueue(_ frame: RemoteDesktopMediaFrame, sessionId: String) {
        if currentSessionId != sessionId {
            resetOnQueue(sessionId: sessionId)
        }

        // Ignore duplicate deliveries (e.g., race between UDP P2P and E2EE fallback).
        if let lastSeq = lastProcessedSeq, frame.seq <= lastSeq, (lastSeq - frame.seq) < 32_768 {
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
                let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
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
            onFrameAck?(sessionId, Int(frame.seq), decodeMs, false)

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
                let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                return
            }

            if sps != activeSPS || pps != activePPS || formatDescription == nil {
                guard let newDesc = Self.makeH264FormatDescription(sps: sps, pps: pps) else {
                    awaitingKeyframe = true
                    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                    onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                    return
                }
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
                let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                return
            }

            if decompressionSession == nil {
                decompressionSession = Self.makeDecompressionSession(formatDescription: fmt)
            }

            guard let session = decompressionSession,
                  let sampleBuffer = Self.makeAVCCSampleBuffer(avccData: au.avccData, formatDescription: fmt, timestampMs: frame.timestampMs) else {
                awaitingKeyframe = true
                let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                return
            }

            var decodedPixelBuffer: CVPixelBuffer?
            var callbackStatus: OSStatus = noErr
            var infoFlags = VTDecodeInfoFlags()
            let decodeStatus = VTDecompressionSessionDecodeFrame(
                session,
                sampleBuffer: sampleBuffer,
                flags: [],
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
                let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                onFrameAck?(sessionId, Int(frame.seq), elapsed, true)
                return
            }

            // Keep H.264 hardware playback zero-copy via AVSampleBufferDisplayLayer;
            // avoid per-frame CPU BGRA VTCreateCGImageFromCVPixelBuffer readback.
            let displaySB = Self.makeDisplaySampleBuffer(pixelBuffer: pixelBuffer, timestampMs: frame.timestampMs)
            awaitingKeyframe = false
            lastDecodedSeq = frame.seq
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
            onFrameAck?(sessionId, Int(frame.seq), decodeMs, false)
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

// MARK: - MainActor Remote Desktop Session Controller

@MainActor
final class RemoteDesktopController: ObservableObject {
    @Published private(set) var stateSnapshot: HostDesktopStateSnapshot?
    @Published private(set) var activeSessionId: String?
    @Published private(set) var selectedDisplayId: String?
    @Published private(set) var isStarting = false
    @Published private(set) var isStreaming = false
    @Published private(set) var controlEnabled = false
    @Published private(set) var dragLocked = false
    @Published private(set) var quality: RemoteDesktopQualityPreset = .auto
    @Published private(set) var pointerMode: RemoteDesktopPointerMode = .trackpad
    @Published private(set) var stickyModifiers = RemoteDesktopStickyModifiers()
    @Published private(set) var cursorState: RemoteDesktopCursorState?
    @Published private(set) var localCursorNormX: Double = 500
    @Published private(set) var localCursorNormY: Double = 500
    @Published private(set) var activeCodec: RemoteDesktopCodec?
    @Published private(set) var udpDirectActive = false
    @Published private(set) var frameSize: CGSize = .zero
    @Published private(set) var hasReceivedFrame = false
    @Published private(set) var statusError: String?
    @Published private(set) var endedReason: String?
    @Published private(set) var clipboardFeedback: String?
    @Published private(set) var clipboardBusy = false

    /// Non-published latest decoded frame so 24fps frames bypass SwiftUI view-tree diffing.
    private(set) var latestFrameImage: CGImage?
    private(set) var latestDisplaySampleBuffer: CMSampleBuffer?
    private(set) var decodedFrameCount: Int = 0
    var onFrameRendered: ((RemoteDesktopVideoDecoder.DecodedDesktopFrame) -> Void)?

    var send: (([String: Any]) -> Bool)?
    var writeSystemClipboard: ((String) -> Void)?
    var readSystemClipboard: (() -> String?)?

    private let decoder = RemoteDesktopVideoDecoder()
    private let udpClient = RemoteDesktopUdpClient()
    private var pendingClipboardRequests: [String: String] = [:]
    private var clipboardFeedbackTask: Task<Void, Never>?
    private var pendingMoveDeltaX: Double = 0
    private var pendingMoveDeltaY: Double = 0
    private var moveFlushTask: Task<Void, Never>?
    private var lastMoveSentNs: UInt64 = 0
    private var lastLocalMoveNs: UInt64 = 0

    init() {
        #if canImport(UIKit)
        writeSystemClipboard = { text in
            UIPasteboard.general.string = text
        }
        readSystemClipboard = {
            UIPasteboard.general.string
        }
        #endif

        decoder.onDecodedFrame = { [weak self] decoded in
            DispatchQueue.main.async {
                guard let self, self.activeSessionId == decoded.sessionId else { return }
                if let cgImage = decoded.cgImage {
                    self.latestFrameImage = cgImage
                } else if decoded.codec == .h264 {
                    self.latestFrameImage = nil
                }
                self.latestDisplaySampleBuffer = decoded.displaySampleBuffer
                self.decodedFrameCount += 1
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
                let nextSize = CGSize(width: decoded.width, height: decoded.height)
                if self.frameSize != nextSize {
                    self.frameSize = nextSize
                }
                self.onFrameRendered?(decoded)
            }
        }

        decoder.onFrameAck = { [weak self] sessionId, lastSeq, decodeMs, requestKeyframe in
            DispatchQueue.main.async {
                guard let self, self.activeSessionId == sessionId else { return }
                let ack = buildHostDesktopFrameAckMessage(
                    sessionId: sessionId,
                    lastSeq: lastSeq,
                    decodeMs: decodeMs,
                    requestKeyframe: requestKeyframe ? true : nil
                )
                _ = self.send?(ack)
            }
        }

        udpClient.onMediaFrame = { [weak self] frame in
            guard let self else { return }
            DispatchQueue.main.async {
                guard let sessionId = self.activeSessionId else { return }
                self.decoder.enqueue(frame, sessionId: sessionId)
            }
        }

        udpClient.onActiveChanged = { [weak self] active in
            DispatchQueue.main.async {
                guard let self else { return }
                if self.udpDirectActive != active {
                    self.udpDirectActive = active
                }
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

    func transportBadge(activePath: String?) -> String {
        formatRemoteDesktopTransportBadge(
            activePath: activePath,
            transportMode: stateSnapshot?.transportMode,
            udpDirectActive: udpDirectActive,
            codec: activeCodec ?? stateSnapshot?.activeCodec
        )
    }

    @discardableResult
    func readState() -> Bool {
        let reqId = "host-desktop:state:" + UUID().uuidString
        return send?(buildHostDesktopStateReadMessage(requestId: reqId)) ?? false
    }

    @discardableResult
    func startSession(displayId: String? = nil) -> Bool {
        guard let send else { return false }
        if activeSessionId != nil {
            stopSession(sendStop: true)
        }
        let sessionId = makeRemoteDesktopSessionId()
        let chosenDisplay = displayId ?? selectedDisplayId ?? stateSnapshot?.displays.first(where: { $0.isPrimary })?.id ?? stateSnapshot?.displays.first?.id
        activeSessionId = sessionId
        selectedDisplayId = chosenDisplay
        controlEnabled = false // Security invariant (ADR-0117 §6): always start in View-Only mode.
        dragLocked = false
        stickyModifiers.clear()
        statusError = nil
        endedReason = nil
        isStarting = true
        isStreaming = false
        hasReceivedFrame = false
        udpDirectActive = false
        latestFrameImage = nil
        latestDisplaySampleBuffer = nil
        decoder.reset(sessionId: sessionId)

        let reqId = "host-desktop:start:" + UUID().uuidString
        let payload = buildHostDesktopStartMessage(
            requestId: reqId,
            sessionId: sessionId,
            displayId: chosenDisplay,
            quality: quality,
            preferredCodecs: [.h264, .jpeg],
            controlEnabled: false
        )
        let ok = send(payload)
        if !ok {
            activeSessionId = nil
            isStarting = false
            statusError = L10n.tr("操作未完成，请稍后重试")
        }
        return ok
    }

    func stopSession(sendStop: Bool = true) {
        if dragLocked, controlEnabled, let sessionId = activeSessionId, sendStop {
            let upEv: RemoteDesktopInputEvent = .mouse(
                action: "up",
                button: "left",
                displayId: activeDisplay?.id,
                normX: localCursorNormX,
                normY: localCursorNormY
            )
            _ = send?(buildHostDesktopInputMessage(sessionId: sessionId, events: [upEv]))
        }
        dragLocked = false
        moveFlushTask?.cancel()
        moveFlushTask = nil
        pendingMoveDeltaX = 0
        pendingMoveDeltaY = 0
        pendingClipboardRequests.removeAll()
        clipboardBusy = false
        udpClient.stop()
        udpDirectActive = false
        stickyModifiers.clear()
        controlEnabled = false
        isStarting = false
        isStreaming = false
        if let sessionId = activeSessionId {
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

    func handleDisconnect() {
        stopSession(sendStop: false)
        stateSnapshot = nil
        cursorState = nil
        activeCodec = nil
        frameSize = .zero
        hasReceivedFrame = false
        latestFrameImage = nil
        latestDisplaySampleBuffer = nil
        statusError = nil
        endedReason = nil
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
        guard quality != preset else { return }
        quality = preset
        guard let sessionId = activeSessionId else { return }
        let reqId = "host-desktop:cfg:" + UUID().uuidString
        _ = send?(buildHostDesktopConfigureMessage(
            requestId: reqId,
            sessionId: sessionId,
            quality: preset,
            requestKeyframe: true
        ))
    }

    func toggleControlMode() {
        setControlEnabled(!controlEnabled)
    }

    func setControlEnabled(_ enabled: Bool) {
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
            if dragLocked {
                setDragLocked(false)
            }
            stickyModifiers.clear()
            pendingMoveDeltaX = 0
            pendingMoveDeltaY = 0
            moveFlushTask?.cancel()
            moveFlushTask = nil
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
        if pointerMode != mode && dragLocked {
            setDragLocked(false)
        }
        pointerMode = mode
    }

    func setDragLocked(_ locked: Bool) {
        if locked {
            guard controlEnabled, activeSessionId != nil else { return }
            if dragLocked { return }
            dragLocked = true
            sendMouseDragEvent(action: "down", button: "left")
        } else {
            guard dragLocked else { return }
            dragLocked = false
            if controlEnabled && activeSessionId != nil {
                flushPendingTrackpadMove()
                sendMouseDragEvent(action: "up", button: "left")
            }
        }
    }

    func toggleDragLock() {
        setDragLocked(!dragLocked)
    }

    func toggleModifier(_ modifier: RemoteDesktopModifier) {
        stickyModifiers.toggle(modifier)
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
        if now - lastMoveSentNs >= 14_000_000 {
            flushPendingTrackpadMove()
        } else if moveFlushTask == nil {
            moveFlushTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(15))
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
        return .mouse(
            action: "move",
            displayId: activeDisplay?.id,
            normX: localCursorNormX,
            normY: localCursorNormY,
            deltaX: dx,
            deltaY: dy
        )
    }

    private func flushPendingTrackpadMove() {
        guard let sessionId = activeSessionId, let ev = takePendingMoveEvent() else { return }
        _ = send?(buildHostDesktopInputMessage(sessionId: sessionId, events: [ev]))
    }

    func sendTrackpadClick(button: String = "left", doubleClick: Bool = false) {
        guard controlEnabled, let sessionId = activeSessionId else { return }
        // Click embeds authoritative localCursorNormX/Y; clear any pending move so no stale move races it.
        moveFlushTask?.cancel()
        moveFlushTask = nil
        pendingMoveDeltaX = 0
        pendingMoveDeltaY = 0
        lastLocalMoveNs = DispatchTime.now().uptimeNanoseconds
        let mods = stickyModifiers.consume()
        let clickEv: RemoteDesktopInputEvent = .mouse(
            action: doubleClick ? "double_click" : "click",
            button: button,
            displayId: activeDisplay?.id,
            normX: localCursorNormX,
            normY: localCursorNormY,
            modifiers: mods
        )
        _ = send?(buildHostDesktopInputMessage(sessionId: sessionId, events: [clickEv]))
    }

    func sendTrackpadScroll(deltaX: Double, deltaY: Double) {
        guard controlEnabled, let sessionId = activeSessionId else { return }
        let clampedX = RemoteDesktopInputGeometry.clampDelta(deltaX)
        let clampedY = RemoteDesktopInputGeometry.clampDelta(deltaY)
        guard abs(clampedX) >= 0.25 || abs(clampedY) >= 0.25 else { return }
        let ev: RemoteDesktopInputEvent = .mouse(
            action: "scroll",
            displayId: activeDisplay?.id,
            normX: localCursorNormX,
            normY: localCursorNormY,
            scrollX: clampedX,
            scrollY: clampedY,
            modifiers: stickyModifiers.orderedList
        )
        _ = send?(buildHostDesktopInputMessage(sessionId: sessionId, events: [ev]))
    }

    func sendMouseDragEvent(
        action: String,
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
        let mods = action == "down" ? stickyModifiers.orderedList : (action == "up" ? stickyModifiers.consume() : stickyModifiers.orderedList)
        let ev: RemoteDesktopInputEvent = .mouse(
            action: action,
            button: button,
            displayId: activeDisplay?.id,
            normX: clampedX,
            normY: clampedY,
            modifiers: mods
        )
        _ = send?(buildHostDesktopInputMessage(sessionId: sessionId, events: [ev]))
    }

    func sendDirectTap(normX: Double, normY: Double, button: String = "left", doubleClick: Bool = false) {
        guard controlEnabled, let sessionId = activeSessionId else { return }
        let clampedX = RemoteDesktopInputGeometry.clampNorm(normX)
        let clampedY = RemoteDesktopInputGeometry.clampNorm(normY)
        localCursorNormX = clampedX
        localCursorNormY = clampedY
        lastLocalMoveNs = DispatchTime.now().uptimeNanoseconds
        let mods = stickyModifiers.consume()
        let ev: RemoteDesktopInputEvent = .mouse(
            action: doubleClick ? "double_click" : "click",
            button: button,
            displayId: activeDisplay?.id,
            normX: clampedX,
            normY: clampedY,
            modifiers: mods
        )
        _ = send?(buildHostDesktopInputMessage(sessionId: sessionId, events: [ev]))
    }

    func sendKeyPress(_ key: String, explicitModifiers: [RemoteDesktopModifier]? = nil) {
        guard controlEnabled, let sessionId = activeSessionId, !key.isEmpty else { return }
        let mods = explicitModifiers ?? stickyModifiers.consume()
        let ev: RemoteDesktopInputEvent = .key(action: "press", key: key, modifiers: mods)
        _ = send?(buildHostDesktopInputMessage(sessionId: sessionId, events: [ev]))
    }

    func sendShortcut(_ kind: String) {
        let isMac = (stateSnapshot?.platform ?? "darwin") == "darwin"
        let primary: RemoteDesktopModifier = isMac ? .meta : .ctrl
        switch kind {
        case "copy":
            sendKeyPress("c", explicitModifiers: [primary])
        case "paste":
            sendKeyPress("v", explicitModifiers: [primary])
        case "select_all":
            sendKeyPress("a", explicitModifiers: [primary])
        case "undo":
            sendKeyPress("z", explicitModifiers: [primary])
        case "switch_window":
            sendKeyPress("Tab", explicitModifiers: [isMac ? .meta : .alt])
        default:
            break
        }
    }

    func sendText(_ text: String) {
        guard controlEnabled, let sessionId = activeSessionId, !text.isEmpty else { return }
        if !stickyModifiers.isEmpty,
           text.count == 1,
           let scalar = text.unicodeScalars.first,
           scalar.value >= 0x20, scalar.value <= 0x7e,
           stickyModifiers.isArmed(.ctrl) || stickyModifiers.isArmed(.alt) || stickyModifiers.isArmed(.meta) {
            sendKeyPress(text.lowercased())
            return
        }
        let normalized = text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        if normalized == "\n" {
            sendKeyPress("Enter")
            return
        }
        stickyModifiers.clear()
        let lines = normalized.components(separatedBy: "\n")
        for (idx, segment) in lines.enumerated() {
            if !segment.isEmpty {
                let events = buildRemoteDesktopTextEvents(segment)
                var offset = 0
                while offset < events.count {
                    let end = min(events.count, offset + 32)
                    _ = send?(buildHostDesktopInputMessage(sessionId: sessionId, events: Array(events[offset..<end])))
                    offset = end
                }
            }
            if idx < lines.count - 1 {
                let enterEv: RemoteDesktopInputEvent = .key(action: "press", key: "Enter")
                _ = send?(buildHostDesktopInputMessage(sessionId: sessionId, events: [enterEv]))
            }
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
        stateSnapshot = snapshot
        if let err = snapshot.error, !err.isEmpty {
            statusError = err
        } else if !snapshot.policy.enabled {
            statusError = L10n.tr("电脑端未开启远程桌面")
            if activeSessionId != nil {
                stopSession(sendStop: false)
            }
        } else if snapshot.permissions.screenRecording == "denied" {
            statusError = L10n.tr("电脑端缺少屏幕录制权限")
        } else {
            statusError = nil
        }

        if selectedDisplayId == nil || !(snapshot.displays.contains(where: { $0.id == selectedDisplayId })) {
            selectedDisplayId = snapshot.activeDisplayId
                ?? snapshot.displays.first(where: { $0.isPrimary })?.id
                ?? snapshot.displays.first?.id
        }

        if let codec = snapshot.activeCodec {
            activeCodec = codec
        }

        if controlEnabled && !snapshot.policy.allowInput {
            controlEnabled = false
            dragLocked = false
            stickyModifiers.clear()
        }

        if activeSessionId != nil, snapshot.activeSessionId == activeSessionId {
            isStarting = false
            if let offer = snapshot.udpOffer, !offer.candidates.isEmpty {
                udpClient.connect(offer: offer)
            } else if snapshot.transportMode == .e2ee {
                udpDirectActive = false
            }
        } else if activeSessionId != nil, let offer = snapshot.udpOffer, !offer.candidates.isEmpty {
            udpClient.connect(offer: offer)
        }
    }

    func consumeEnded(_ raw: [String: Any]) {
        guard let ended = parseHostDesktopEndedMessage(raw) else { return }
        guard activeSessionId == nil || ended.sessionId == activeSessionId else { return }
        udpClient.stop()
        udpDirectActive = false
        decoder.reset(sessionId: nil)
        activeSessionId = nil
        isStarting = false
        isStreaming = false
        controlEnabled = false
        dragLocked = false
        stickyModifiers.clear()
        endedReason = ended.reason
        if let err = ended.error, !err.isEmpty {
            statusError = err
        } else {
            switch ended.reason {
            case "disabled":
                statusError = L10n.tr("电脑端未开启远程桌面")
            case "permission_denied":
                statusError = L10n.tr("电脑端缺少屏幕录制权限")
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
        if !cursor.displayId.isEmpty,
           let activeDisplayId = activeDisplay?.id,
           cursor.displayId != activeDisplayId {
            return
        }
        cursorState = cursor
        // Suppress remote cursor position echo for 1.5s after local touch/trackpad activity (CrossDesk kInputActivityMs)
        // so high-RTT Relay echoes never snap the local 0ms cursor backward while aiming or dragging.
        let now = DispatchTime.now().uptimeNanoseconds
        if lastLocalMoveNs == 0 || now < lastLocalMoveNs || (now - lastLocalMoveNs) > 1_500_000_000 {
            localCursorNormX = cursor.normX
            localCursorNormY = cursor.normY
        }
    }

    func consumeClipboardResult(_ raw: [String: Any]) {
        guard let result = parseHostDesktopClipboardResultMessage(raw) else { return }
        let action = pendingClipboardRequests.removeValue(forKey: result.requestId)
        clipboardBusy = !pendingClipboardRequests.isEmpty
        guard result.ok else {
            showClipboardNotice(result.error ?? L10n.tr("剪贴板同步失败"))
            return
        }
        if action == "read" {
            if let text = result.text {
                writeSystemClipboard?(text)
            }
            showClipboardNotice(L10n.tr("已复制到手机剪贴板"))
        } else if action == "write" {
            showClipboardNotice(L10n.tr("已写入电脑剪贴板"))
        }
    }

    func consumeProtocolError(requestId: String?, detail: String?) -> Bool {
        guard let requestId, requestId.hasPrefix("host-desktop:") else { return false }
        if requestId.hasPrefix("host-desktop:clip:") {
            pendingClipboardRequests.removeValue(forKey: requestId)
            clipboardBusy = !pendingClipboardRequests.isEmpty
        }
        if requestId.hasPrefix("host-desktop:start:") {
            isStarting = false
            isStreaming = false
            activeSessionId = nil
        }
        statusError = detail ?? L10n.tr("操作未完成，请稍后重试")
        return true
    }

    func consumeArtifactChunk(_ chunk: ArtifactChunk) {
        guard isRemoteDesktopTransferId(chunk.transferId),
              chunk.transferId == activeSessionId,
              let mediaFrame = try? RemoteDesktopMediaFrame.decode(chunk.bytes) else {
            return
        }
        if udpDirectActive {
            udpDirectActive = false
        }
        decoder.enqueue(mediaFrame, sessionId: chunk.transferId)
    }
}
