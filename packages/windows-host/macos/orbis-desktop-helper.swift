import AppKit
import ApplicationServices
import AudioToolbox
import CoreGraphics
import CoreMedia
import CoreVideo
import Darwin
import Foundation
import ImageIO
import PDFKit
import ScreenCaptureKit
import UniformTypeIdentifiers
import VideoToolbox
import Vision

// MARK: - Constants & Wire Protocol

private let kOrhMagic: [UInt8] = [0x4F, 0x52, 0x48] // "ORH"
private let kOrbdMagic: [UInt8] = [0x4F, 0x52, 0x42, 0x44] // "ORBD"
private let kOrbaMagic: [UInt8] = [0x4F, 0x52, 0x42, 0x41] // "ORBA"
private let kPacketKindJson: UInt8 = 1
private let kPacketKindMedia: UInt8 = 2
private let kPacketKindAudio: UInt8 = 3
private let kCodecH264: UInt8 = 1
private let kCodecJpeg: UInt8 = 2
private let kCodecHevc: UInt8 = 3
private let kAudioCodecImaAdpcm: UInt8 = 1
private let kMaxPacketPayloadBytes = 8_388_608
private let kOrbdHeaderBytes = 20
private let kOrbaHeaderBytes = 16
private let kMaxMediaFrameBytes = 960 * 1024 // Matches REMOTE_DESKTOP_MAX_FRAME_BYTES in protocol
private let kMaxAudioPacketBytes = 16 * 1024
private let kMaxScreenshotBytes = 2_500_000
let kOrbisEventUserData: Int64 = 0x4F52_4253 // "ORBS"
private let kHeldInputLeaseMs: UInt64 = 15_000

let kOrbisManagedModifierMask: CGEventFlags = [
    .maskShift,
    .maskControl,
    .maskAlternate,
    .maskCommand,
]

func orbisModifierFlag(forKeyCode code: CGKeyCode) -> CGEventFlags? {
    switch code {
    case 56, 60: return .maskShift
    case 59, 62: return .maskControl
    case 58, 61: return .maskAlternate
    case 55, 54: return .maskCommand
    default: return nil
    }
}

/// Emits `.flagsChanged` transitions for any modifier bits differing between `previous` and `target`
/// so macOS `WindowServer` (`.hidSystemState` / `.combinedSessionState`) and target apps never retain
/// latched synthetic modifiers (such as `.maskCommand` after `⌘+V` clipboard paste).
func orbisPostModifierFlagsTransition(
    source: CGEventSource?,
    from previous: CGEventFlags,
    to target: CGEventFlags,
    targetPid: pid_t? = nil
) {
    let prevClean = previous.intersection(kOrbisManagedModifierMask)
    let nextClean = target.intersection(kOrbisManagedModifierMask)
    let delta = prevClean.symmetricDifference(nextClean)
    guard !delta.isEmpty else { return }

    let ordered: [(CGEventFlags, CGKeyCode)] = [
        (.maskCommand, 55),
        (.maskShift, 56),
        (.maskAlternate, 58),
        (.maskControl, 59),
    ]
    var running = prevClean
    for (flag, keyCode) in ordered where delta.contains(flag) {
        if nextClean.contains(flag) {
            running.insert(flag)
        } else {
            running.remove(flag)
        }
        let isDown = nextClean.contains(flag)
        guard let fc = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: isDown) else {
            continue
        }
        fc.type = .flagsChanged
        fc.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
        fc.flags = running
        if let pid = targetPid, pid > 0 {
            fc.postToPid(pid)
        } else {
            fc.post(tap: .cghidEventTap)
        }
    }
}

struct HelperError: Error {
    let code: String
}

func monotonicMillis() -> UInt64 {
    var info = mach_timebase_info_data_t()
    mach_timebase_info(&info)
    let ticks = mach_absolute_time()
    let nanos = (ticks / UInt64(max(1, info.denom))) * UInt64(info.numer) +
        ((ticks % UInt64(max(1, info.denom))) * UInt64(info.numer)) / UInt64(max(1, info.denom))
    return nanos / 1_000_000
}

private func buildOrbdFrame(
    codec: UInt8,
    keyframe: Bool,
    width: Int,
    height: Int,
    scalePercent: Int,
    seq: UInt32,
    timestampMs: UInt32,
    encoded: Data
) -> Data? {
    guard width >= 1, width <= 65_535,
          height >= 1, height <= 65_535,
          scalePercent >= 1, scalePercent <= 65_535,
          !encoded.isEmpty,
          encoded.count + kOrbdHeaderBytes <= kMaxMediaFrameBytes else {
        return nil
    }
    var out = Data(capacity: kOrbdHeaderBytes + encoded.count)
    out.append(contentsOf: kOrbdMagic)
    out.append(codec)
    out.append(keyframe ? 1 : 0)
    let w = UInt16(width)
    let h = UInt16(height)
    let s = UInt16(scalePercent)
    out.append(UInt8((w >> 8) & 0xFF))
    out.append(UInt8(w & 0xFF))
    out.append(UInt8((h >> 8) & 0xFF))
    out.append(UInt8(h & 0xFF))
    out.append(UInt8((s >> 8) & 0xFF))
    out.append(UInt8(s & 0xFF))
    out.append(UInt8((seq >> 24) & 0xFF))
    out.append(UInt8((seq >> 16) & 0xFF))
    out.append(UInt8((seq >> 8) & 0xFF))
    out.append(UInt8(seq & 0xFF))
    out.append(UInt8((timestampMs >> 24) & 0xFF))
    out.append(UInt8((timestampMs >> 16) & 0xFF))
    out.append(UInt8((timestampMs >> 8) & 0xFF))
    out.append(UInt8(timestampMs & 0xFF))
    out.append(encoded)
    return out
}

private func buildOrbaPacket(
    codec: UInt8,
    channels: UInt8,
    sampleRateHz: Int,
    sampleFrames: Int,
    seq: UInt16,
    timestampMs: UInt32,
    encoded: Data
) -> Data? {
    let srDiv100 = sampleRateHz / 100
    guard (channels == 1 || channels == 2),
          srDiv100 >= 80, srDiv100 <= 1920, srDiv100 * 100 == sampleRateHz,
          sampleFrames >= 1, sampleFrames <= 8192,
          !encoded.isEmpty,
          encoded.count + kOrbaHeaderBytes <= kMaxAudioPacketBytes else {
        return nil
    }
    var out = Data(capacity: kOrbaHeaderBytes + encoded.count)
    out.append(contentsOf: kOrbaMagic)
    out.append(codec)
    out.append(channels)
    let sr = UInt16(srDiv100)
    let sf = UInt16(sampleFrames)
    out.append(UInt8((sr >> 8) & 0xFF))
    out.append(UInt8(sr & 0xFF))
    out.append(UInt8((sf >> 8) & 0xFF))
    out.append(UInt8(sf & 0xFF))
    out.append(UInt8((seq >> 8) & 0xFF))
    out.append(UInt8(seq & 0xFF))
    out.append(UInt8((timestampMs >> 24) & 0xFF))
    out.append(UInt8((timestampMs >> 16) & 0xFF))
    out.append(UInt8((timestampMs >> 8) & 0xFF))
    out.append(UInt8(timestampMs & 0xFF))
    out.append(encoded)
    return out
}

// MARK: - Low-Latency Stereo IMA ADPCM Audio Encoder

private let kImaIndexTable: [Int] = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8]
private let kImaStepTable: [Int] = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
    50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
    253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
    1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
    3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
    11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
    32767,
]

private final class ImaAdpcmStereoEncoder {
    private var predL: Int = 0
    private var indexL: Int = 0
    private var predR: Int = 0
    private var indexR: Int = 0

    func reset() {
        predL = 0
        indexL = 0
        predR = 0
        indexR = 0
    }

    private static func encodeSample(_ sample: Int, predictor: inout Int, stepIndex: inout Int) -> UInt8 {
        let step = kImaStepTable[stepIndex]
        var diff = sample - predictor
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
        var nextPred = (sign != 0) ? (predictor - vpdiff) : (predictor + vpdiff)
        if nextPred > 32767 { nextPred = 32767 }
        else if nextPred < -32768 { nextPred = -32768 }
        predictor = nextPred
        code |= sign
        var nextIdx = stepIndex + kImaIndexTable[code]
        if nextIdx < 0 { nextIdx = 0 }
        else if nextIdx > 88 { nextIdx = 88 }
        stepIndex = nextIdx
        return UInt8(code & 0x0F)
    }

    func encodeStereo(interleavedPcm16: [Int16], sampleFrames: Int) -> Data? {
        guard sampleFrames >= 1, interleavedPcm16.count >= sampleFrames * 2 else { return nil }
        predL = max(-32768, min(32767, predL))
        indexL = max(0, min(88, indexL))
        predR = max(-32768, min(32767, predR))
        indexR = max(0, min(88, indexR))

        var out = Data(count: 8 + sampleFrames)
        out.withUnsafeMutableBytes { raw in
            guard let dst = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
            let pl = Int16(predL)
            let pr = Int16(predR)
            dst[0] = UInt8(truncatingIfNeeded: pl)
            dst[1] = UInt8(truncatingIfNeeded: pl >> 8)
            dst[2] = UInt8(indexL)
            dst[3] = 0
            dst[4] = UInt8(truncatingIfNeeded: pr)
            dst[5] = UInt8(truncatingIfNeeded: pr >> 8)
            dst[6] = UInt8(indexR)
            dst[7] = 0
            for i in 0..<sampleFrames {
                let l = Self.encodeSample(Int(interleavedPcm16[i * 2]), predictor: &predL, stepIndex: &indexL)
                let r = Self.encodeSample(Int(interleavedPcm16[i * 2 + 1]), predictor: &predR, stepIndex: &indexR)
                dst[8 + i] = (r << 4) | l
            }
        }
        return out
    }
}

private func buildOrhPacket(kind: UInt8, payload: Data) -> Data? {
    guard !payload.isEmpty, payload.count <= kMaxPacketPayloadBytes else {
        return nil
    }
    let len = UInt32(payload.count)
    var packet = Data(capacity: 8 + payload.count)
    packet.append(contentsOf: kOrhMagic)
    packet.append(kind)
    packet.append(UInt8((len >> 24) & 0xFF))
    packet.append(UInt8((len >> 16) & 0xFF))
    packet.append(UInt8((len >> 8) & 0xFF))
    packet.append(UInt8(len & 0xFF))
    packet.append(payload)
    return packet
}

// MARK: - Thread-Safe Non-Blocking Priority Binary Packet Writer

final class PacketWriter: @unchecked Sendable {
    private let fd: Int32
    private let lock = NSLock()
    private let writeQueue = DispatchQueue(label: "com.orbis.desktop.helper.writer", qos: .userInteractive)
    private var controlQueue: [Data] = []
    private var mediaQueue: [Data] = []
    private var audioQueue: [Data] = []
    private var drainScheduled = false
    private var closed = false
    private var onMediaDrained: (() -> Void)? = nil
    private var onMediaDropped: (() -> Void)? = nil

    private static let maxQueuedMediaSoft = 2
    private static let maxQueuedMediaKeyframe = 4
    private static let maxQueuedMediaHard = 8
    private static let maxQueuedAudio = 32

    init(fd: Int32) {
        self.fd = fd
    }

    func setMediaFlowCallbacks(onDrained: (() -> Void)?, onDropped: (() -> Void)?) {
        lock.lock()
        self.onMediaDrained = onDrained
        self.onMediaDropped = onDropped
        lock.unlock()
    }

    func hasMediaWriteRoom(isKeyframe: Bool) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        let limit = isKeyframe ? Self.maxQueuedMediaKeyframe : Self.maxQueuedMediaSoft
        return !closed && mediaQueue.count < limit
    }

    private func writeAllBlocking(_ packet: Data) -> Bool {
        return packet.withUnsafeBytes { rawBuf -> Bool in
            guard let base = rawBuf.baseAddress else { return true }
            var written = 0
            let total = rawBuf.count
            while written < total {
                let n = Darwin.write(fd, base.advanced(by: written), total - written)
                if n > 0 {
                    written += n
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    return false
                }
            }
            return true
        }
    }

    private func drainLoopOnWriteQueue() {
        while true {
            var nextPacket: Data? = nil
            var notifyMediaDrained: (() -> Void)? = nil

            lock.lock()
            if closed {
                controlQueue.removeAll()
                mediaQueue.removeAll()
                audioQueue.removeAll()
                drainScheduled = false
                lock.unlock()
                return
            }
            // Control JSON responses & Stage/focus events always jump ahead of video/audio frames.
            if !controlQueue.isEmpty {
                nextPacket = controlQueue.removeFirst()
            } else if !audioQueue.isEmpty {
                nextPacket = audioQueue.removeFirst()
            } else if !mediaQueue.isEmpty {
                nextPacket = mediaQueue.removeFirst()
                if mediaQueue.isEmpty {
                    notifyMediaDrained = onMediaDrained
                }
            } else {
                drainScheduled = false
                lock.unlock()
                return
            }
            lock.unlock()

            if let pkt = nextPacket {
                if !writeAllBlocking(pkt) {
                    lock.lock()
                    closed = true
                    controlQueue.removeAll()
                    mediaQueue.removeAll()
                    audioQueue.removeAll()
                    drainScheduled = false
                    lock.unlock()
                    return
                }
            }
            notifyMediaDrained?()
        }
    }

    @discardableResult
    func sendRawPacket(kind: UInt8, payload: Data, isKeyframe: Bool = true) -> Bool {
        guard let packet = buildOrhPacket(kind: kind, payload: payload) else {
            return false
        }
        var shouldSchedule = false
        var droppedCallback: (() -> Void)? = nil
        var accepted = true

        lock.lock()
        if closed {
            lock.unlock()
            return false
        }
        switch kind {
        case kPacketKindJson:
            controlQueue.append(packet)
        case kPacketKindAudio:
            if audioQueue.count >= Self.maxQueuedAudio {
                audioQueue.removeFirst(audioQueue.count - Self.maxQueuedAudio + 1)
            }
            audioQueue.append(packet)
        default:
            if mediaQueue.count >= Self.maxQueuedMediaHard {
                if isKeyframe {
                    // Self-contained IDR keyframe safely supersedes stale queued frames.
                    mediaQueue.removeAll(keepingCapacity: true)
                    mediaQueue.append(packet)
                    droppedCallback = onMediaDropped
                } else {
                    // Never enqueue an orphan P-frame after dropping its DPB reference frames;
                    // reject without advancing `seq` and request a compact IDR next.
                    accepted = false
                    droppedCallback = onMediaDropped
                }
            } else {
                mediaQueue.append(packet)
            }
        }
        if accepted && !drainScheduled {
            drainScheduled = true
            shouldSchedule = true
        }
        lock.unlock()

        droppedCallback?()
        if shouldSchedule {
            writeQueue.async { [weak self] in
                self?.drainLoopOnWriteQueue()
            }
        }
        return accepted
    }

    func flushSync() {
        writeQueue.sync { [weak self] in
            self?.drainLoopOnWriteQueue()
        }
    }

    func sendJsonObject(_ obj: [String: Any]) {
        guard JSONSerialization.isValidJSONObject(obj),
              let data = try? JSONSerialization.data(withJSONObject: obj, options: []) else {
            return
        }
        sendRawPacket(kind: kPacketKindJson, payload: data)
    }

    func sendOk(id: String, result: Any) {
        sendJsonObject([
            "id": id,
            "ok": true,
            "result": result,
        ])
    }

    func sendError(id: String, error: String) {
        sendJsonObject([
            "id": id,
            "ok": false,
            "error": error,
        ])
    }

    func sendMedia(
        codec: UInt8,
        keyframe: Bool,
        width: Int,
        height: Int,
        scalePercent: Int,
        seq: UInt32,
        timestampMs: UInt32,
        encoded: Data
    ) -> Bool {
        guard let orbd = buildOrbdFrame(
            codec: codec,
            keyframe: keyframe,
            width: width,
            height: height,
            scalePercent: scalePercent,
            seq: seq,
            timestampMs: timestampMs,
            encoded: encoded
        ) else {
            return false
        }
        return sendRawPacket(kind: kPacketKindMedia, payload: orbd, isKeyframe: keyframe)
    }

    @discardableResult
    func sendAudio(
        codec: UInt8,
        channels: UInt8,
        sampleRateHz: Int,
        sampleFrames: Int,
        seq: UInt16,
        timestampMs: UInt32,
        encoded: Data
    ) -> Bool {
        guard let orba = buildOrbaPacket(
            codec: codec,
            channels: channels,
            sampleRateHz: sampleRateHz,
            sampleFrames: sampleFrames,
            seq: seq,
            timestampMs: timestampMs,
            encoded: encoded
        ) else {
            return false
        }
        sendRawPacket(kind: kPacketKindAudio, payload: orba)
        return true
    }
}

// MARK: - Display Enumeration

struct DisplayInfo {
    let cgId: CGDirectDisplayID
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
    let refreshHz: Int

    var scalePercent: Int {
        return max(1, min(65_535, Int((scaleFactor * 100.0).rounded())))
    }

    func toDict() -> [String: Any] {
        var dict: [String: Any] = [
            "id": id,
            "name": name,
            "width": width,
            "height": height,
            "physicalWidth": physicalWidth,
            "physicalHeight": physicalHeight,
            "scaleFactor": scaleFactor,
            "originX": originX,
            "originY": originY,
            "isPrimary": isPrimary,
        ]
        if refreshHz > 0 {
            dict["refreshHz"] = refreshHz
        }
        return dict
    }
}

func runOnMainSync<T>(_ block: () -> T) -> T {
    if Thread.isMainThread {
        return block()
    }
    return DispatchQueue.main.sync(execute: block)
}

private func displayReconfigCallback(
    _ display: CGDirectDisplayID,
    _ flags: CGDisplayChangeSummaryFlags,
    _ userInfo: UnsafeMutableRawPointer?
) {
    DisplayCache.shared.invalidate()
}

final class DisplayCache: @unchecked Sendable {
    static let shared = DisplayCache()
    private let lock = NSLock()
    private var cached: [DisplayInfo] = []
    private var cachedAtMs: UInt64 = 0
    private var callbackRegistered = false
    private static let ttlMs: UInt64 = 1_500

    private func ensureCallbackRegisteredLocked() {
        guard !callbackRegistered else { return }
        callbackRegistered = true
        CGDisplayRegisterReconfigurationCallback(displayReconfigCallback, nil)
    }

    func invalidate() {
        lock.lock()
        cached.removeAll(keepingCapacity: true)
        cachedAtMs = 0
        lock.unlock()
    }

    func getIfFresh() -> [DisplayInfo]? {
        lock.lock()
        defer { lock.unlock() }
        ensureCallbackRegisteredLocked()
        guard !cached.isEmpty else { return nil }
        let now = monotonicMillis()
        guard now >= cachedAtMs && (now - cachedAtMs) <= Self.ttlMs else {
            return nil
        }
        return cached
    }

    func store(_ displays: [DisplayInfo]) {
        lock.lock()
        ensureCallbackRegisteredLocked()
        cached = displays
        cachedAtMs = monotonicMillis()
        lock.unlock()
    }
}

func isStageVirtualCGDisplay(_ did: CGDirectDisplayID) -> Bool {
    if CGDisplayVendorNumber(did) == StageDisplay.vendor {
        return true
    }
    let runtime = StageRuntime.shared
    runtime.lock.lock()
    let activeStageDisplayId = runtime.display?.id
    runtime.lock.unlock()
    return activeStageDisplayId == did
}

func enumerateDisplays(allowCached: Bool = false, includeStageVirtual: Bool = false) -> [DisplayInfo] {
    if allowCached, !includeStageVirtual, let hit = DisplayCache.shared.getIfFresh() {
        return hit
    }
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else {
        return []
    }
    let capacity = Int(min(count, 16))
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetActiveDisplayList(count, &ids, &count) == .success else {
        return []
    }

    let screenMetadata: [CGDirectDisplayID: (name: String, scale: Double, maxFps: Int)] = runOnMainSync {
        var map: [CGDirectDisplayID: (String, Double, Int)] = [:]
        for screen in NSScreen.screens {
            if let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber {
                let did = CGDirectDisplayID(num.uint32Value)
                var maxHz = 0
                if #available(macOS 12.0, *) {
                    maxHz = screen.maximumFramesPerSecond
                }
                map[did] = (screen.localizedName, Double(screen.backingScaleFactor), maxHz)
            }
        }
        return map
    }

    let mainId = CGMainDisplayID()
    var result: [DisplayInfo] = []
    var sawPrimary = false

    for i in 0..<min(Int(count), capacity) {
        let did = ids[i]
        if !includeStageVirtual && isStageVirtualCGDisplay(did) {
            continue
        }
        let bounds = CGDisplayBounds(did)
        let logicalW = max(1, min(32_768, Int(bounds.width.rounded())))
        let logicalH = max(1, min(32_768, Int(bounds.height.rounded())))
        let origX = max(-131_072, min(131_072, Int(bounds.origin.x.rounded())))
        let origY = max(-131_072, min(131_072, Int(bounds.origin.y.rounded())))

        let meta = screenMetadata[did]
        var physW = logicalW
        var physH = logicalH
        var detectedHz = meta?.maxFps ?? 0
        if let mode = CGDisplayCopyDisplayMode(did) {
            if mode.pixelWidth > 0, mode.pixelHeight > 0 {
                physW = mode.pixelWidth
                physH = mode.pixelHeight
            }
            let modeHz = Int(mode.refreshRate.rounded())
            if modeHz > detectedHz {
                detectedHz = modeHz
            }
        } else if let scale = meta?.scale, scale > 0 {
            physW = Int((Double(logicalW) * scale).rounded())
            physH = Int((Double(logicalH) * scale).rounded())
        }
        physW = max(1, min(65_536, physW))
        physH = max(1, min(65_536, physH))
        let refreshHz = detectedHz > 0 ? max(1, min(500, detectedHz)) : 60

        let rawScale = Double(physW) / Double(logicalW)
        let scale = max(0.25, min(16.0, (rawScale * 100.0).rounded() / 100.0))

        let rawName = (meta?.name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let name = rawName.isEmpty ? "Display \(i + 1)" : String(rawName.prefix(256))
        let isPrimary = (did == mainId) || (CGDisplayIsMain(did) != 0)
        if isPrimary {
            sawPrimary = true
        }

        result.append(DisplayInfo(
            cgId: did,
            id: String(did),
            name: name,
            width: logicalW,
            height: logicalH,
            physicalWidth: physW,
            physicalHeight: physH,
            scaleFactor: scale,
            originX: origX,
            originY: origY,
            isPrimary: isPrimary,
            refreshHz: refreshHz
        ))
    }

    if !sawPrimary, !result.isEmpty {
        let first = result[0]
        result[0] = DisplayInfo(
            cgId: first.cgId,
            id: first.id,
            name: first.name,
            width: first.width,
            height: first.height,
            physicalWidth: first.physicalWidth,
            physicalHeight: first.physicalHeight,
            scaleFactor: first.scaleFactor,
            originX: first.originX,
            originY: first.originY,
            isPrimary: true,
            refreshHz: first.refreshHz
        )
    }

    // Sort primary display first for deterministic indexing
    result.sort { a, b in
        if a.isPrimary != b.isPrimary { return a.isPrimary }
        if a.originX != b.originX { return a.originX < b.originX }
        return a.originY < b.originY
    }
    if !includeStageVirtual {
        DisplayCache.shared.store(result)
    }
    return result
}

private func resolveDisplay(displayId: String?, displays: [DisplayInfo]) -> DisplayInfo? {
    guard !displays.isEmpty else { return nil }
    guard let raw = displayId?.trimmingCharacters(in: .whitespacesAndNewlines),
          !raw.isEmpty,
          raw != "primary" else {
        return displays.first(where: { $0.isPrimary }) ?? displays.first
    }
    if let exact = displays.first(where: { $0.id == raw }) {
        return exact
    }
    if let idx = Int(raw), idx >= 1, idx <= displays.count {
        return displays[idx - 1]
    }
    return nil
}

// MARK: - Image Utilities & Hashing

func computeScaledDimensions(srcWidth: Int, srcHeight: Int, maxDimension: Int, forceEven: Bool) -> (Int, Int) {
    let clampedMax = max(64, maxDimension)
    let longest = max(srcWidth, srcHeight)
    var outW = srcWidth
    var outH = srcHeight
    if longest > clampedMax, longest > 0 {
        let ratio = Double(clampedMax) / Double(longest)
        outW = Int((Double(srcWidth) * ratio).rounded())
        outH = Int((Double(srcHeight) * ratio).rounded())
    }
    if forceEven {
        outW = max(16, (outW + 1) & ~1)
        outH = max(16, (outH + 1) & ~1)
        if outW > clampedMax && clampedMax >= 16 { outW = clampedMax & ~1 }
        if outH > clampedMax && clampedMax >= 16 { outH = clampedMax & ~1 }
    } else {
        outW = max(1, outW)
        outH = max(1, outH)
    }
    return (outW, outH)
}

func resizeCGImage(_ image: CGImage, width: Int, height: Int) -> CGImage? {
    if image.width == width && image.height == height {
        return image
    }
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        return nil
    }
    ctx.interpolationQuality = .high
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return ctx.makeImage()
}

func encodeCGImage(_ image: CGImage, format: String, quality: Int, maxBytes: Int) -> (data: Data, mimeType: String)? {
    let isPng = (format.lowercased() == "png")
    if isPng {
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 1, nil) else {
            return nil
        }
        CGImageDestinationAddImage(dest, image, nil)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return (out as Data, "image/png")
    }

    var currentQuality = max(15, min(100, quality))
    while true {
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else {
            return nil
        }
        let opts: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: Double(currentQuality) / 100.0,
        ]
        CGImageDestinationAddImage(dest, image, opts as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }
        let data = out as Data
        if data.count <= maxBytes || currentQuality <= 20 {
            return (data, "image/jpeg")
        }
        currentQuality = max(20, currentQuality - 15)
    }
}

private func createBgraPixelBuffer(width: Int, height: Int) -> CVPixelBuffer? {
    let attrs: [CFString: Any] = [
        kCVPixelBufferCGImageCompatibilityKey: true,
        kCVPixelBufferCGBitmapContextCompatibilityKey: true,
        kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
    ]
    var pb: CVPixelBuffer?
    let status = CVPixelBufferCreate(
        kCFAllocatorDefault,
        width,
        height,
        kCVPixelFormatType_32BGRA,
        attrs as CFDictionary,
        &pb
    )
    return status == kCVReturnSuccess ? pb : nil
}

private func drawCGImageIntoPixelBuffer(_ image: CGImage, width: Int, height: Int) -> CVPixelBuffer? {
    guard let pb = createBgraPixelBuffer(width: width, height: height) else {
        return nil
    }
    CVPixelBufferLockBaseAddress(pb, [])
    defer { CVPixelBufferUnlockBaseAddress(pb, []) }
    guard let base = CVPixelBufferGetBaseAddress(pb) else {
        return nil
    }
    let bpr = CVPixelBufferGetBytesPerRow(pb)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    guard let ctx = CGContext(
        data: base,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: bpr,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        return nil
    }
    ctx.interpolationQuality = .medium
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return pb
}

private func makeCGImageFromPixelBuffer(_ pb: CVPixelBuffer) -> CGImage? {
    CVPixelBufferLockBaseAddress(pb, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
    let w = CVPixelBufferGetWidth(pb)
    let h = CVPixelBufferGetHeight(pb)
    let bpr = CVPixelBufferGetBytesPerRow(pb)
    guard let base = CVPixelBufferGetBaseAddress(pb) else {
        return nil
    }
    let data = Data(bytes: base, count: bpr * h)
    guard let provider = CGDataProvider(data: data as CFData) else {
        return nil
    }
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
    return CGImage(
        width: w,
        height: h,
        bitsPerComponent: 8,
        bitsPerPixel: 32,
        bytesPerRow: bpr,
        space: colorSpace,
        bitmapInfo: bitmapInfo,
        provider: provider,
        decode: nil,
        shouldInterpolate: false,
        intent: .defaultIntent
    )
}

/// Fast FNV-1a 64-bit hash across a dense 64x36 sample grid of BGRA pixels so static screens emit 0 frames.
private func computePixelBufferHash(_ pb: CVPixelBuffer) -> UInt64 {
    CVPixelBufferLockBaseAddress(pb, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
    let w = CVPixelBufferGetWidth(pb)
    let h = CVPixelBufferGetHeight(pb)
    guard w > 0, h > 0 else { return 0 }

    var hash: UInt64 = 14_695_981_039_346_656_037
    let prime: UInt64 = 1_099_511_628_211

    if CVPixelBufferIsPlanar(pb) {
        let planes = CVPixelBufferGetPlaneCount(pb)
        for p in 0..<planes {
            guard let base = CVPixelBufferGetBaseAddressOfPlane(pb, p) else { continue }
            let pw = CVPixelBufferGetWidthOfPlane(pb, p)
            let ph = CVPixelBufferGetHeightOfPlane(pb, p)
            let bpr = CVPixelBufferGetBytesPerRowOfPlane(pb, p)
            let ptr = base.assumingMemoryBound(to: UInt8.self)
            let stepY = max(1, ph / 36)
            let stepX = max(1, pw / 64)
            var y = 0
            while y < ph {
                let row = ptr.advanced(by: y * bpr)
                var x = 0
                while x < pw {
                    hash ^= UInt64(row[x])
                    hash &*= prime
                    x += stepX
                }
                y += stepY
            }
        }
        return hash
    }

    guard let base = CVPixelBufferGetBaseAddress(pb) else { return 0 }
    let bpr = CVPixelBufferGetBytesPerRow(pb)
    let ptr = base.assumingMemoryBound(to: UInt8.self)
    let stepY = max(1, h / 48)
    let stepX = max(1, w / 64)
    var y = 0
    while y < h {
        let row = ptr.advanced(by: y * bpr)
        var x = 0
        while x < w {
            let off = x * 4
            let px = UInt64(row[off]) | (UInt64(row[off + 1]) << 8) | (UInt64(row[off + 2]) << 16)
            hash ^= px
            hash &*= prime
            x += stepX
        }
        y += stepY
    }
    return hash
}

/// Fast FNV-1a 64-bit hash across a dense sample grid of CGImage pixels for observation delta & wait checks.
private func computeCGImageHash(_ image: CGImage) -> String {
    let w = image.width
    let h = image.height
    guard w > 0, h > 0 else { return "0000000000000000" }
    let sampleW = min(w, 96)
    let sampleH = min(h, 64)
    var buf = [UInt8](repeating: 0, count: sampleW * sampleH * 4)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    let rendered: Bool = buf.withUnsafeMutableBytes { raw in
        guard let base = raw.baseAddress,
              let ctx = CGContext(
                  data: base,
                  width: sampleW,
                  height: sampleH,
                  bitsPerComponent: 8,
                  bytesPerRow: sampleW * 4,
                  space: colorSpace,
                  bitmapInfo: bitmapInfo
              ) else {
            return false
        }
        ctx.interpolationQuality = .low
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: sampleW, height: sampleH))
        return true
    }
    guard rendered else { return "0000000000000000" }
    var hash: UInt64 = 14_695_981_039_346_656_037
    let prime: UInt64 = 1_099_511_628_211
    var i = 0
    while i + 3 < buf.count {
        let px = UInt64(buf[i]) | (UInt64(buf[i + 1]) << 8) | (UInt64(buf[i + 2]) << 16)
        hash ^= px
        hash &*= prime
        i += 4
    }
    return String(format: "%016llx", hash)
}

/// On-device Apple Vision OCR returning text blocks in display-logical and normalized [0..1000] coordinates.
private func recognizeOcrBlocks(in image: CGImage, display: DisplayInfo, localRect: CGRect?) -> [[String: Any]] {
    var results: [[String: Any]] = []
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.usesLanguageCorrection = false
    req.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]

    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do {
        try handler.perform([req])
    } catch {
        return []
    }
    guard let observations = req.results else { return [] }
    let baseRect = localRect ?? CGRect(x: 0, y: 0, width: display.width, height: display.height)
    let dispW = Double(max(1, display.width))
    let dispH = Double(max(1, display.height))

    for obs in observations.prefix(200) {
        guard let candidate = obs.topCandidates(1).first else { continue }
        let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { continue }
        let bb = obs.boundingBox
        let relX = Double(bb.origin.x)
        let relY = 1.0 - Double(bb.origin.y + bb.size.height)
        let relW = Double(bb.size.width)
        let relH = Double(bb.size.height)

        let lx = Double(baseRect.origin.x) + relX * Double(baseRect.size.width)
        let ly = Double(baseRect.origin.y) + relY * Double(baseRect.size.height)
        let lw = max(1.0, relW * Double(baseRect.size.width))
        let lh = max(1.0, relH * Double(baseRect.size.height))
        let cx = lx + lw * 0.5
        let cy = ly + lh * 0.5
        let normX = max(0.0, min(1000.0, (cx / dispW) * 1000.0))
        let normY = max(0.0, min(1000.0, (cy / dispH) * 1000.0))

        results.append([
            "text": text,
            "confidence": Double((Double(candidate.confidence) * 1000.0).rounded() / 1000.0),
            "normX": (normX * 10.0).rounded() / 10.0,
            "normY": (normY * 10.0).rounded() / 10.0,
            "bounds": [
                "x": Int(lx.rounded()),
                "y": Int(ly.rounded()),
                "width": Int(lw.rounded()),
                "height": Int(lh.rounded()),
            ],
        ])
    }
    return results
}

private func isMacSessionLocked() -> Bool {
    guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else {
        return false
    }
    if let locked = dict["CGSSessionScreenIsLocked"] as? Bool, locked {
        return true
    }
    if let lockedNum = dict["CGSSessionScreenIsLocked"] as? NSNumber, lockedNum.boolValue {
        return true
    }
    return false
}

func isAxElementSecure(_ elem: AXUIElement) -> Bool {
    var roleRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(elem, kAXRoleAttribute as CFString, &roleRef) == .success,
       let role = roleRef as? String,
       role == "AXSecureTextField" {
        return true
    }
    var subroleRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(elem, kAXSubroleAttribute as CFString, &subroleRef) == .success,
       let subrole = subroleRef as? String,
       subrole == "AXSecureTextField" {
        return true
    }
    return false
}

private func isFocusedElementSecurePasswordField(targetPid: pid_t? = nil) -> Bool {
    guard AXIsProcessTrusted() else { return false }
    if let pid = targetPid, pid > 0 {
        let appAx = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appAx, 0.04)
        if let elem = stageUnwrapFocusedLeafElement(from: appAx),
           isAxElementOrAncestorSecure(elem).secure {
            return true
        }
        return false
    }
    let sysWide = AXUIElementCreateSystemWide()
    var focusedAppRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(sysWide, kAXFocusedApplicationAttribute as CFString, &focusedAppRef) == .success,
       let appObj = focusedAppRef,
       let elem = stageUnwrapFocusedLeafElement(from: appObj as! AXUIElement),
       isAxElementOrAncestorSecure(elem).secure {
        return true
    }
    var focusedRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(sysWide, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
          let focusedObj = focusedRef else {
        return false
    }
    let elem = focusedObj as! AXUIElement
    return isAxElementOrAncestorSecure(elem).secure
}

/// Scans the focused element and frontmost window on `display` (bounded budget) for visible `AXSecureTextField` rects
/// so password fields can be blacked out of screenshots before encoding (ported from `FreefallClient/SecureFieldMask.swift`).
private func collectVisibleSecureFieldRects(for display: DisplayInfo) -> [CGRect] {
    guard AXIsProcessTrusted() else { return [] }
    let dispRect = CGRect(x: display.originX, y: display.originY, width: display.width, height: display.height)
    var found: [CGRect] = []

    let sysWide = AXUIElementCreateSystemWide()
    var focusedRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(sysWide, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
       let focusedObj = focusedRef {
        let sec = isAxElementOrAncestorSecure(focusedObj as! AXUIElement)
        if sec.secure, let r = axCopyBounds(sec.element), r.width > 1, r.height > 1, r.intersects(dispRect) {
            found.append(r)
        }
    }

    let frontPid: pid_t = runOnMainSync {
        NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
    }
    if frontPid > 0, frontPid != getpid() {
        let appAx = AXUIElementCreateApplication(frontPid)
        AXUIElementSetMessagingTimeout(appAx, 0.025)
        var visited = 0
        func scan(_ elem: AXUIElement, depth: Int) {
            guard visited < 96, depth <= 7 else { return }
            visited += 1
            if isAxElementSecure(elem), let r = axCopyBounds(elem), r.width > 1, r.height > 1, r.intersects(dispRect) {
                if !found.contains(where: { abs($0.minX - r.minX) < 2 && abs($0.minY - r.minY) < 2 }) {
                    found.append(r)
                }
            }
            guard depth < 7 else { return }
            for child in axCopyChildren(elem).prefix(32) {
                if visited >= 96 { break }
                scan(child, depth: depth + 1)
            }
        }
        var focusedWinRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appAx, kAXFocusedWindowAttribute as CFString, &focusedWinRef) == .success,
           let fw = focusedWinRef {
            scan(fw as! AXUIElement, depth: 0)
        }
    }
    return found
}

private func redactSecureFieldRectsInCGImage(
    _ image: CGImage,
    secureGlobalRects: [CGRect],
    display: DisplayInfo,
    localRect: CGRect?
) -> (image: CGImage, maskedCount: Int) {
    guard !secureGlobalRects.isEmpty else { return (image, 0) }
    let srcLogical = localRect ?? CGRect(x: 0, y: 0, width: display.width, height: display.height)
    guard srcLogical.width > 0, srcLogical.height > 0 else { return (image, 0) }
    let imgW = CGFloat(image.width)
    let imgH = CGFloat(image.height)

    var pixelBoxes: [CGRect] = []
    for gr in secureGlobalRects {
        let localX = gr.origin.x - CGFloat(display.originX) - srcLogical.origin.x
        let localY = gr.origin.y - CGFloat(display.originY) - srcLogical.origin.y
        let localBox = CGRect(x: localX, y: localY, width: gr.width, height: gr.height)
        let clipped = localBox.intersection(CGRect(x: 0, y: 0, width: srcLogical.width, height: srcLogical.height))
        guard !clipped.isNull, clipped.width >= 1, clipped.height >= 1 else { continue }

        let scaleX = imgW / srcLogical.width
        let scaleY = imgH / srcLogical.height
        let pxX = clipped.origin.x * scaleX - 2.0
        let topDownY = clipped.origin.y * scaleY - 2.0
        let pxW = clipped.width * scaleX + 4.0
        let pxH = clipped.height * scaleY + 4.0
        // CGContext origin is bottom-left
        let cgY = imgH - topDownY - pxH
        pixelBoxes.append(CGRect(x: max(0, pxX), y: max(0, cgY), width: min(imgW, pxW), height: min(imgH, pxH)))
    }
    guard !pixelBoxes.isEmpty else { return (image, 0) }

    let w = image.width
    let h = image.height
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: w * 4,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        return (image, 0)
    }
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    ctx.setFillColor(red: 0.067, green: 0.075, blue: 0.094, alpha: 1.0)
    for box in pixelBoxes {
        ctx.fill(box)
    }
    guard let masked = ctx.makeImage() else { return (image, 0) }
    return (masked, pixelBoxes.count)
}

// MARK: - Single-Frame Screenshot Capture

private func normalizeRegion(_ regionDict: [String: Any]?, for display: DisplayInfo) -> CGRect? {
    guard let r = regionDict,
          let rx = (r["x"] as? NSNumber)?.doubleValue,
          let ry = (r["y"] as? NSNumber)?.doubleValue,
          let rw = (r["width"] as? NSNumber)?.doubleValue,
          let rh = (r["height"] as? NSNumber)?.doubleValue,
          rw >= 1, rh >= 1 else {
        return nil
    }
    var localX = rx
    var localY = ry
    // Accept either display-local (0..width) or global coordinates on secondary monitors
    if (localX < 0 || localX >= Double(display.width) || localY < 0 || localY >= Double(display.height)),
       rx >= Double(display.originX), rx < Double(display.originX + display.width),
       ry >= Double(display.originY), ry < Double(display.originY + display.height) {
        localX = rx - Double(display.originX)
        localY = ry - Double(display.originY)
    }
    let clampedX = max(0.0, min(Double(display.width - 1), localX))
    let clampedY = max(0.0, min(Double(display.height - 1), localY))
    let clampedW = max(1.0, min(Double(display.width) - clampedX, rw))
    let clampedH = max(1.0, min(Double(display.height) - clampedY, rh))
    return CGRect(x: clampedX, y: clampedY, width: clampedW, height: clampedH)
}

@available(macOS 12.3, *)
private final class ShareableContentCache: @unchecked Sendable {
    static let shared = ShareableContentCache()
    private let lock = NSLock()
    private var cachedContent: SCShareableContent?
    private var cachedAtMs: UInt64 = 0
    private let ttlMs: UInt64 = 2_500

    func invalidate() {
        lock.lock()
        cachedContent = nil
        cachedAtMs = 0
        lock.unlock()
    }

    func fetch(forceRefresh: Bool = false) -> SCShareableContent? {
        let now = monotonicMillis()
        lock.lock()
        if !forceRefresh, let c = cachedContent, now >= cachedAtMs, (now - cachedAtMs) <= ttlMs {
            lock.unlock()
            return c
        }
        lock.unlock()

        final class ContentBox: @unchecked Sendable {
            var content: SCShareableContent?
        }
        let box = ContentBox()
        let sem = DispatchSemaphore(value: 0)
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, err in
            if err == nil {
                box.content = content
            }
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 3.0)
        if let fresh = box.content {
            lock.lock()
            cachedContent = fresh
            cachedAtMs = monotonicMillis()
            lock.unlock()
        }
        return box.content
    }
}

func orbisInvalidateShareableContentCache() {
    if #available(macOS 12.3, *) {
        ShareableContentCache.shared.invalidate()
    }
}

@available(macOS 12.3, *)
private func fetchShareableContentEnsuringPrivacyCurtains(forceRefresh: Bool = false) -> SCShareableContent? {
    let curtainIds = StagePrivacyCover.shared.curtainWindowIDs
    guard var content = ShareableContentCache.shared.fetch(forceRefresh: forceRefresh) else {
        return nil
    }
    guard !curtainIds.isEmpty else {
        return content
    }
    let hasAllCurtains = { (c: SCShareableContent) -> Bool in
        let present = Set(c.windows.map(\.windowID))
        return curtainIds.isSubset(of: present)
    }
    if hasAllCurtains(content) {
        return content
    }
    if !forceRefresh, let refreshed = ShareableContentCache.shared.fetch(forceRefresh: true) {
        content = refreshed
        if hasAllCurtains(content) {
            return content
        }
    }
    usleep(25_000)
    if let retried = ShareableContentCache.shared.fetch(forceRefresh: true) {
        content = retried
    }
    return content
}

@available(macOS 12.3, *)
private func fetchShareableContentContainingDisplay(
    _ displayId: CGDirectDisplayID,
    forceRefresh: Bool = false
) -> SCShareableContent? {
    if let content = fetchShareableContentEnsuringPrivacyCurtains(forceRefresh: forceRefresh),
       content.displays.contains(where: { $0.displayID == displayId }) {
        return content
    }
    if !forceRefresh,
       let refreshed = fetchShareableContentEnsuringPrivacyCurtains(forceRefresh: true),
       refreshed.displays.contains(where: { $0.displayID == displayId }) {
        return refreshed
    }
    // Newly spawned CGVirtualDisplay instances can lag SCShareableContent by one WindowServer tick.
    usleep(25_000)
    if let retried = fetchShareableContentEnsuringPrivacyCurtains(forceRefresh: true),
       retried.displays.contains(where: { $0.displayID == displayId }) {
        return retried
    }
    return nil
}

@available(macOS 14.0, *)
private func captureWithSCScreenshotManager(
    display: DisplayInfo,
    localRect: CGRect?,
    maxDimension: Int,
    showCursor: Bool,
    excludeApps: [String]
) -> CGImage? {
    let loweredExcludes = excludeApps.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
    guard let content = fetchShareableContentContainingDisplay(display.cgId, forceRefresh: !loweredExcludes.isEmpty),
          let scDisplay = content.displays.first(where: { $0.displayID == display.cgId }) else {
        return nil
    }
    let excludedScApps: [SCRunningApplication]
    if loweredExcludes.isEmpty {
        excludedScApps = []
    } else {
        excludedScApps = content.applications.filter { app in
            let name = app.applicationName.lowercased()
            let bid = app.bundleIdentifier.lowercased()
            return loweredExcludes.contains(where: { ex in
                name == ex || bid == ex || name.contains(ex) || bid.contains(ex)
            })
        }
    }
    let filter: SCContentFilter
    if excludedScApps.isEmpty {
        filter = SCContentFilter(
            display: scDisplay,
            excludingWindows: stagePrivacyExcludedSCWindows(from: content)
        )
    } else {
        let selfPid = getpid()
        let curtainIds = StagePrivacyCover.shared.curtainWindowIDs
        var appsToExclude = excludedScApps
        if !curtainIds.isEmpty,
           !appsToExclude.contains(where: { $0.processID == selfPid }),
           let selfApp = content.applications.first(where: { $0.processID == selfPid }) {
            appsToExclude.append(selfApp)
        }
        filter = SCContentFilter(display: scDisplay, excludingApplications: appsToExclude, exceptingWindows: [])
    }
    let config = SCStreamConfiguration()
    let srcLogicalRect = localRect ?? CGRect(x: 0, y: 0, width: display.width, height: display.height)
    if localRect != nil {
        config.sourceRect = srcLogicalRect
    }
    let srcPhysW = max(1, Int((srcLogicalRect.width * display.scaleFactor).rounded()))
    let srcPhysH = max(1, Int((srcLogicalRect.height * display.scaleFactor).rounded()))
    let (outW, outH) = computeScaledDimensions(srcWidth: srcPhysW, srcHeight: srcPhysH, maxDimension: maxDimension, forceEven: false)
    config.width = outW
    config.height = outH
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.showsCursor = showCursor

    final class Box: @unchecked Sendable {
        var image: CGImage?
    }
    let box = Box()
    let sem = DispatchSemaphore(value: 0)
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { img, _ in
        box.image = img
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 4.0)
    return box.image
}

@available(macOS 12.3, *)
private func stagePrivacyExcludedSCWindows(from content: SCShareableContent) -> [SCWindow] {
    let curtainIds = StagePrivacyCover.shared.curtainWindowIDs
    guard !curtainIds.isEmpty else { return [] }
    return content.windows.filter { curtainIds.contains($0.windowID) }
}

@available(macOS 14.0, *)
private func capturePixelBufferWithSCScreenshotManager(
    display: DisplayInfo,
    width: Int,
    height: Int,
    showCursor: Bool = false
) -> CVPixelBuffer? {
    guard let content = fetchShareableContentContainingDisplay(display.cgId, forceRefresh: false),
          let scDisplay = content.displays.first(where: { $0.displayID == display.cgId }) else {
        return nil
    }
    let filter = SCContentFilter(
        display: scDisplay,
        excludingWindows: stagePrivacyExcludedSCWindows(from: content)
    )
    let config = SCStreamConfiguration()
    config.width = max(16, width)
    config.height = max(16, height)
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.showsCursor = showCursor

    final class SampleBox: @unchecked Sendable {
        var pixelBuffer: CVPixelBuffer?
    }
    let box = SampleBox()
    let sem = DispatchSemaphore(value: 0)
    SCScreenshotManager.captureSampleBuffer(contentFilter: filter, configuration: config) { sampleBuffer, _ in
        if let sb = sampleBuffer, CMSampleBufferDataIsReady(sb) {
            box.pixelBuffer = CMSampleBufferGetImageBuffer(sb)
        }
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 2.0)
    return box.pixelBuffer
}

private func captureImmediatePixelBuffer(display: DisplayInfo, width: Int, height: Int) -> CVPixelBuffer? {
    if #available(macOS 14.0, *) {
        if let pb = capturePixelBufferWithSCScreenshotManager(display: display, width: width, height: height, showCursor: false) {
            return pb
        }
    }
    if let img = captureScreenshotImage(display: display, localRect: nil, maxDimension: max(width, height), showCursor: false) {
        return drawCGImageIntoPixelBuffer(img, width: width, height: height)
    }
    return nil
}

private func captureScreenshotImage(
    display: DisplayInfo,
    localRect: CGRect?,
    maxDimension: Int,
    showCursor: Bool = true,
    excludeApps: [String] = []
) -> CGImage? {
    if #available(macOS 14.0, *) {
        if let scImage = captureWithSCScreenshotManager(
            display: display,
            localRect: localRect,
            maxDimension: maxDimension,
            showCursor: showCursor,
            excludeApps: excludeApps
        ) {
            return scImage
        }
    }
    let rawImage: CGImage?
    if let rect = localRect {
        rawImage = CGDisplayCreateImage(display.cgId, rect: rect)
    } else {
        rawImage = CGDisplayCreateImage(display.cgId)
    }
    guard let img = rawImage else {
        return nil
    }
    let (outW, outH) = computeScaledDimensions(srcWidth: img.width, srcHeight: img.height, maxDimension: maxDimension, forceEven: false)
    return resizeCGImage(img, width: outW, height: outH)
}

// MARK: - Zero-Latency VideoToolbox HEVC / H.264 Annex-B Encoder (Uniform Discrete-Time Clock)

private let kHardwareHevcEncoderSupported: Bool = {
    var vtSession: VTCompressionSession?
    let spec: [CFString: Any] = [
        kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: kCFBooleanTrue as Any,
    ]
    let status = VTCompressionSessionCreate(
        allocator: kCFAllocatorDefault,
        width: 256,
        height: 256,
        codecType: kCMVideoCodecType_HEVC,
        encoderSpecification: spec as CFDictionary,
        imageBufferAttributes: nil,
        compressedDataAllocator: nil,
        outputCallback: nil,
        refcon: nil,
        compressionSessionOut: &vtSession
    )
    if status == noErr, let s = vtSession {
        VTCompressionSessionInvalidate(s)
        return true
    }
    return false
}()

private struct EncodedH264Frame {
    let data: Data
    let keyframe: Bool
    let width: Int
    let height: Int
    let nalTypes: [UInt8]
}

private enum H264EncodeOutcome {
    case emitted
    case droppedByRateControl
    case failed
}

private final class H264AnnexBEncoder: @unchecked Sendable {
    let codec: String
    let width: Int
    let height: Int
    private var session: VTCompressionSession?
    private var bitrateKbps: Int
    private var requestedMaxFps: Int
    private var maxFps: Int
    private var ptsCursorUs: Int64 = 0
    private var hasIssuedFirstPts: Bool = false
    private var hasEmittedKeyframe: Bool = false
    private var lastRebuildAtMs: UInt64 = 0
    private var consecutiveRebuildFailures: Int = 0
    private let onFrame: (EncodedH264Frame) -> Void

    var effectiveMaxFps: Int {
        return maxFps
    }

    var isHevc: Bool {
        return codec == "hevc"
    }

    /// Clamps `ExpectedFrameRate` to hardware Level 5.2 throughput (`3840x2160` -> `60` fps; Stage viewports -> up to `120` fps).
    static func clampHardwareFps(width: Int, height: Int, requestedFps: Int, lowLatency _: Bool = true) -> Int {
        let base = max(1, min(120, requestedFps))
        let mbW = max(1, (width + 15) / 16)
        let mbH = max(1, (height + 15) / 16)
        let mbPerFrame = mbW * mbH
        let level52SafeCap = max(1, min(120, 2_000_000 / mbPerFrame))
        if mbPerFrame >= 30_000 {
            return min(base, min(60, level52SafeCap))
        }
        return min(base, level52SafeCap)
    }

    init?(
        codec: String = "h264",
        width: Int,
        height: Int,
        bitrateKbps: Int,
        maxFps: Int,
        onFrame: @escaping (EncodedH264Frame) -> Void
    ) {
        let normalizedCodec = codec.lowercased()
        guard normalizedCodec == "hevc" || normalizedCodec == "h264" else {
            return nil
        }
        if normalizedCodec == "hevc" && !kHardwareHevcEncoderSupported {
            return nil
        }
        self.codec = normalizedCodec
        self.width = max(16, (width + 1) & ~1)
        self.height = max(16, (height + 1) & ~1)
        self.bitrateKbps = max(100, min(100_000, bitrateKbps))
        self.requestedMaxFps = max(1, min(120, maxFps))
        self.maxFps = H264AnnexBEncoder.clampHardwareFps(
            width: self.width,
            height: self.height,
            requestedFps: self.requestedMaxFps
        )
        self.onFrame = onFrame

        guard rebuildSession() else {
            return nil
        }
    }

    @discardableResult
    private func rebuildSession() -> Bool {
        invalidate()
        var vtSession: VTCompressionSession?
        let codecType: CMVideoCodecType = isHevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264
        let encoderSpec: CFDictionary? = isHevc
            ? ([kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: kCFBooleanTrue as Any] as CFDictionary)
            : ([kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: kCFBooleanTrue as Any] as CFDictionary)
        // ADR-0157 §2.2 & §2.3: Zero-frame-reorder real-time hardware encoding (HEVC Main / H.264 High)
        // without FaceTime's single-frame CBR clipper, preserving VBV headroom and SpatialAdaptiveQPLevel for sharp text.
        var status = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            width: Int32(self.width),
            height: Int32(self.height),
            codecType: codecType,
            encoderSpecification: encoderSpec,
            imageBufferAttributes: nil,
            compressedDataAllocator: nil,
            outputCallback: nil,
            refcon: nil,
            compressionSessionOut: &vtSession
        )
        if status != noErr && !isHevc {
            status = VTCompressionSessionCreate(
                allocator: kCFAllocatorDefault,
                width: Int32(self.width),
                height: Int32(self.height),
                codecType: codecType,
                encoderSpecification: nil,
                imageBufferAttributes: nil,
                compressedDataAllocator: nil,
                outputCallback: nil,
                refcon: nil,
                compressionSessionOut: &vtSession
            )
        }
        guard status == noErr, let s = vtSession else {
            return false
        }
        self.session = s
        self.ptsCursorUs = 0
        self.hasIssuedFirstPts = false
        self.hasEmittedKeyframe = false

        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        if isHevc {
            _ = VTSessionSetProperty(
                s,
                key: kVTCompressionPropertyKey_ProfileLevel,
                value: kVTProfileLevel_HEVC_Main_AutoLevel
            )
        } else {
            var profileStatus = VTSessionSetProperty(
                s,
                key: kVTCompressionPropertyKey_ProfileLevel,
                value: kVTProfileLevel_H264_High_AutoLevel
            )
            if profileStatus != noErr {
                profileStatus = VTSessionSetProperty(
                    s,
                    key: kVTCompressionPropertyKey_ProfileLevel,
                    value: kVTProfileLevel_H264_Main_AutoLevel
                )
            }
            if profileStatus != noErr {
                VTSessionSetProperty(
                    s,
                    key: kVTCompressionPropertyKey_ProfileLevel,
                    value: kVTProfileLevel_H264_Baseline_AutoLevel
                )
            }
        }
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        if #available(macOS 15.0, *) {
            VTSessionSetProperty(
                s,
                key: kVTCompressionPropertyKey_SpatialAdaptiveQPLevel,
                value: kVTQPModulationLevel_Default as CFNumber
            )
        }
        let maxGop: Int = 3600
        let maxGopDur: Double = 300.0
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: maxGop as CFNumber)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: maxGopDur as CFNumber)
        applyRateControl(bitrateKbps: self.bitrateKbps, maxFps: self.requestedMaxFps)
        VTCompressionSessionPrepareToEncodeFrames(s)
        return true
    }

    deinit {
        invalidate()
    }

    func applyRateControl(bitrateKbps: Int, maxFps: Int) {
        guard let s = session else { return }
        self.bitrateKbps = max(100, min(100_000, bitrateKbps))
        self.requestedMaxFps = max(1, min(120, maxFps))
        self.maxFps = H264AnnexBEncoder.clampHardwareFps(
            width: self.width,
            height: self.height,
            requestedFps: self.requestedMaxFps
        )
        let bps = self.bitrateKbps * 1000
        let bpsBytes = Double(bps) / 8.0
        let quarterSecBytes: Int
        let oneSecBytes: Int
        if self.bitrateKbps <= 4_000 {
            quarterSecBytes = max(120_000, Int((bpsBytes * 1.45 * 0.25).rounded()))
            oneSecBytes = max(48_000, Int((bpsBytes * 1.30).rounded()))
        } else if self.bitrateKbps <= 24_000 {
            quarterSecBytes = max(180_000, Int((bpsBytes * 1.35 * 0.25).rounded()))
            oneSecBytes = max(180_000, Int((bpsBytes * 1.20).rounded()))
        } else {
            quarterSecBytes = max(320_000, Int((bpsBytes * 1.45 * 0.25).rounded()))
            oneSecBytes = max(320_000, Int((bpsBytes * 1.35).rounded()))
        }
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: self.maxFps as CFNumber)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AverageBitRate, value: bps as CFNumber)
        // Dual-window `[0.25s, 1.0s]` hard rate limits aligned with the 1.35x Host UDP leaky-bucket pacer.
        let dualLimits: [NSNumber] = [
            NSNumber(value: quarterSecBytes),
            NSNumber(value: 0.25),
            NSNumber(value: oneSecBytes),
            NSNumber(value: 1.0),
        ]
        if VTSessionSetProperty(s, key: kVTCompressionPropertyKey_DataRateLimits, value: dualLimits as CFArray) != noErr {
            let fallbackLimits: [NSNumber] = [NSNumber(value: oneSecBytes), NSNumber(value: 1)]
            VTSessionSetProperty(s, key: kVTCompressionPropertyKey_DataRateLimits, value: fallbackLimits as CFArray)
        }
    }

    private func encodeOnce(pixelBuffer: CVPixelBuffer, forceKeyframe: Bool) -> H264EncodeOutcome {
        guard let s = session else { return .failed }
        // ADR-0157 §2.2: Strictly uniform discrete-time encoder clock (`pts += stepUs`, `dur = stepUs`),
        // matching Windows `orbis_desktop_helper_win.cpp` and decoupling VideoToolbox's VBV rate controller
        // completely from wall-clock idle gaps (`nowMs`) and asynchronous `SCStream` burst jitter.
        let stepUs = Int64(max(1_000, 1_000_000 / max(1, maxFps)))
        let ptsUs: Int64
        if hasIssuedFirstPts {
            ptsCursorUs += stepUs
            ptsUs = ptsCursorUs
        } else {
            ptsCursorUs = 0
            hasIssuedFirstPts = true
            ptsUs = 0
        }
        let pts = CMTime(value: ptsUs, timescale: 1_000_000)
        let dur = CMTime(value: stepUs, timescale: 1_000_000)

        var frameProps: CFDictionary? = nil
        if forceKeyframe || !hasEmittedKeyframe {
            let dict: [CFString: Any] = [
                kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue as Any,
            ]
            frameProps = dict as CFDictionary
        }

        let w = self.width
        let h = self.height
        let hevcMode = self.isHevc
        let callback = self.onFrame
        final class EmitOutcomeBox: @unchecked Sendable {
            var emitted = false
            var droppedByRateControl = false
        }
        let outcome = EmitOutcomeBox()
        var flagsOut = VTEncodeInfoFlags()
        let status = VTCompressionSessionEncodeFrame(
            s,
            imageBuffer: pixelBuffer,
            presentationTimeStamp: pts,
            duration: dur,
            frameProperties: frameProps,
            infoFlagsOut: &flagsOut
        ) { encodeStatus, infoFlags, sampleBuffer in
            if encodeStatus == noErr && infoFlags.contains(.frameDropped) {
                outcome.droppedByRateControl = true
                return
            }
            guard encodeStatus == noErr,
                  let sb = sampleBuffer,
                  CMSampleBufferDataIsReady(sb),
                  let converted = H264AnnexBEncoder.convertSampleBufferToAnnexB(sb, width: w, height: h, isHevc: hevcMode) else {
                return
            }
            outcome.emitted = true
            callback(converted)
        }
        guard status == noErr else {
            return .failed
        }
        VTCompressionSessionCompleteFrames(s, untilPresentationTimeStamp: pts)
        if outcome.emitted {
            hasEmittedKeyframe = true
            return .emitted
        }
        if outcome.droppedByRateControl || flagsOut.contains(.frameDropped) {
            return .droppedByRateControl
        }
        return .failed
    }

    func encode(pixelBuffer: CVPixelBuffer, forceKeyframe: Bool, nowMs: UInt64 = monotonicMillis()) -> H264EncodeOutcome {
        let initial = encodeOnce(pixelBuffer: pixelBuffer, forceKeyframe: forceKeyframe)
        switch initial {
        case .emitted:
            consecutiveRebuildFailures = 0
            return .emitted
        case .droppedByRateControl:
            consecutiveRebuildFailures = 0
            return .droppedByRateControl
        case .failed:
            break
        }
        let cooldownMs = min(UInt64(4_000), UInt64(500) << min(3, max(0, consecutiveRebuildFailures)))
        guard lastRebuildAtMs == 0 || (nowMs >= lastRebuildAtMs && nowMs - lastRebuildAtMs >= cooldownMs) else {
            return .failed
        }
        lastRebuildAtMs = nowMs
        consecutiveRebuildFailures += 1
        let fallbackFps = min(60, requestedMaxFps)
        self.requestedMaxFps = fallbackFps
        guard rebuildSession() else {
            return .failed
        }
        let retried = encodeOnce(pixelBuffer: pixelBuffer, forceKeyframe: true)
        if retried == .emitted {
            consecutiveRebuildFailures = 0
        }
        return retried
    }

    func invalidate() {
        if let s = session {
            VTCompressionSessionInvalidate(s)
            session = nil
        }
    }

    private static func convertSampleBufferToAnnexB(
        _ sampleBuffer: CMSampleBuffer,
        width: Int,
        height: Int,
        isHevc: Bool
    ) -> EncodedH264Frame? {
        var isKeyframe = true
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[CFString: Any]],
           let first = attachments.first,
           let notSync = first[kCMSampleAttachmentKey_NotSync] as? Bool,
           notSync {
            isKeyframe = false
        }

        guard let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else {
            return nil
        }

        var paramCount: Int = 0
        var nalHeaderLen: Int32 = 4
        let paramHeaderStatus: OSStatus
        if isHevc {
            paramHeaderStatus = CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
                formatDesc,
                parameterSetIndex: 0,
                parameterSetPointerOut: nil,
                parameterSetSizeOut: nil,
                parameterSetCountOut: &paramCount,
                nalUnitHeaderLengthOut: &nalHeaderLen
            )
        } else {
            paramHeaderStatus = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                formatDesc,
                parameterSetIndex: 0,
                parameterSetPointerOut: nil,
                parameterSetSizeOut: nil,
                parameterSetCountOut: &paramCount,
                nalUnitHeaderLengthOut: &nalHeaderLen
            )
        }
        let headerBytes = Int(nalHeaderLen > 0 ? nalHeaderLen : 4)
        let startCode: [UInt8] = [0x00, 0x00, 0x00, 0x01]

        var parameterSetData = Data()
        var paramNalTypes: [UInt8] = []
        if paramHeaderStatus == noErr, paramCount > 0 {
            for i in 0..<paramCount {
                var ptr: UnsafePointer<UInt8>?
                var size: Int = 0
                let getStatus: OSStatus
                if isHevc {
                    getStatus = CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
                        formatDesc,
                        parameterSetIndex: i,
                        parameterSetPointerOut: &ptr,
                        parameterSetSizeOut: &size,
                        parameterSetCountOut: nil,
                        nalUnitHeaderLengthOut: nil
                    )
                } else {
                    getStatus = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                        formatDesc,
                        parameterSetIndex: i,
                        parameterSetPointerOut: &ptr,
                        parameterSetSizeOut: &size,
                        parameterSetCountOut: nil,
                        nalUnitHeaderLengthOut: nil
                    )
                }
                if getStatus == noErr, let p = ptr, size > 0 {
                    parameterSetData.append(contentsOf: startCode)
                    parameterSetData.append(p, count: size)
                    let pType = isHevc ? ((p[0] >> 1) & 0x3F) : (p[0] & 0x1F)
                    paramNalTypes.append(pType)
                }
            }
        }

        let totalLength = CMBlockBufferGetDataLength(blockBuffer)
        guard totalLength > headerBytes else { return nil }
        var rawBytes = [UInt8](repeating: 0, count: totalLength)
        let copyStatus = CMBlockBufferCopyDataBytes(blockBuffer, atOffset: 0, dataLength: totalLength, destination: &rawBytes)
        guard copyStatus == kCMBlockBufferNoErr else { return nil }

        var bodyData = Data(capacity: totalLength + 64)
        var sliceNalTypes: [UInt8] = []
        var offset = 0
        while offset + headerBytes <= totalLength {
            var naluLen = 0
            for b in 0..<headerBytes {
                naluLen = (naluLen << 8) | Int(rawBytes[offset + b])
            }
            offset += headerBytes
            guard naluLen > 0, offset + naluLen <= totalLength else {
                break
            }
            let nalType: UInt8 = isHevc
                ? ((rawBytes[offset] >> 1) & 0x3F)
                : (rawBytes[offset] & 0x1F)
            if isHevc {
                if (16...21).contains(nalType) {
                    isKeyframe = true
                }
                if (nalType == 32 || nalType == 33 || nalType == 34) && !parameterSetData.isEmpty {
                    offset += naluLen
                    continue
                }
            } else {
                if nalType == 5 {
                    isKeyframe = true
                }
                if (nalType == 7 || nalType == 8) && !parameterSetData.isEmpty {
                    offset += naluLen
                    continue
                }
            }
            bodyData.append(contentsOf: startCode)
            rawBytes.withUnsafeBufferPointer { buf in
                if let base = buf.baseAddress {
                    bodyData.append(base.advanced(by: offset), count: naluLen)
                }
            }
            sliceNalTypes.append(nalType)
            offset += naluLen
        }

        guard !bodyData.isEmpty else { return nil }
        var annexB = Data()
        var allTypes: [UInt8] = []
        if isKeyframe && !parameterSetData.isEmpty {
            annexB.append(parameterSetData)
            allTypes.append(contentsOf: paramNalTypes)
        }
        annexB.append(bodyData)
        allTypes.append(contentsOf: sliceNalTypes)
        return EncodedH264Frame(data: annexB, keyframe: isKeyframe, width: width, height: height, nalTypes: allTypes)
    }
}

// MARK: - Event-Driven Screen Capture & Stream Controller

@available(macOS 12.3, *)
private final class SCStreamOutputBridge: NSObject, SCStreamOutput, SCStreamDelegate {
    private let onScreenSample: (CMSampleBuffer) -> Void
    private let onAudioSample: ((CMSampleBuffer) -> Void)?

    init(
        onScreenSample: @escaping (CMSampleBuffer) -> Void,
        onAudioSample: ((CMSampleBuffer) -> Void)? = nil
    ) {
        self.onScreenSample = onScreenSample
        self.onAudioSample = onAudioSample
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard CMSampleBufferDataIsReady(sampleBuffer) else { return }
        if #available(macOS 13.0, *), type == .audio {
            onAudioSample?(sampleBuffer)
            return
        }
        guard type == .screen else { return }
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
           let first = attachments.first,
           let rawStatus = first[.status] as? Int,
           let status = SCFrameStatus(rawValue: rawStatus),
           status != .complete {
            return
        }
        onScreenSample(sampleBuffer)
    }
}

final class StreamController: @unchecked Sendable {
    private let writer: PacketWriter
    private let queue = DispatchQueue(label: "com.orbis.desktop.helper.stream", qos: .userInteractive)

    private var active = false
    private var display: DisplayInfo?
    private var stageCapture: StageCaptureTarget? = nil
    // ADR-0157 §2.2: Hysteresis latch keeping Stage `1:1` physical Retina pixels across the entire UDP P2P
    // operating band (`5..72 Mbps`) so dynamic BWE backoffs never rebuild `VTCompressionSession` mid-scroll,
    // while applying the `1.15x` viewport cap only on narrowband Relay E2EE (`<= 3.8..4.2 Mbps`).
    private static let stageViewportCapInitMaxBitrateKbps = 4_200
    private static let stageViewportCapEnterMaxBitrateKbps = 3_800
    private static let stageViewportCapExitMinBitrateKbps = 6_500
    private var stageViewportCapActive: Bool = false

    private struct AppliedSCStreamConfig: Equatable {
        let displayCgId: CGDirectDisplayID
        let width: Int
        let height: Int
        let captureFps: Int
        let capturesAudio: Bool
        let sourceRect: CGRect?
    }
    private var appliedSCConfig: AppliedSCStreamConfig? = nil

    static func resolveStageViewportCapActive(current: Bool?, bitrateKbps: Int) -> Bool {
        guard let current else {
            return bitrateKbps <= stageViewportCapInitMaxBitrateKbps
        }
        if current {
            return bitrateKbps < stageViewportCapExitMinBitrateKbps
        }
        return bitrateKbps <= stageViewportCapEnterMaxBitrateKbps
    }

    static func resolveSCStreamCaptureFps(effectiveEncoderFps: Int, previousCaptureFps: Int?) -> Int {
        let clamped = max(1, min(120, effectiveEncoderFps))
        if clamped > 60 {
            return 120
        }
        if clamped <= 30 {
            return 30
        }
        // Keep SCStream producer at 120 Hz across active high-refresh UDP P2P motion (45..60 fps ABR floor)
        // while `encodeTickTimer` paces encoding in-process with zero `replayd` / CoreAudio clock XPC churn.
        if previousCaptureFps == 120 && clamped >= 45 {
            return 120
        }
        return 60
    }

    private var codec: String = "h264"
    private var isVideoCodec: Bool {
        return codec == "hevc" || codec == "h264"
    }
    private var maxDimension: Int = 1920
    private var maxFps: Int = 24
    private var bitrateKbps: Int = 1200
    private var oversizeBitrateScale: Double = 1.0
    private var quality: Int = 68

    private var effectiveEncoderBitrateKbps: Int {
        return max(150, min(100_000, Int((Double(bitrateKbps) * oversizeBitrateScale).rounded())))
    }
    private var targetWidth: Int = 1920
    private var targetHeight: Int = 1080

    private var seq: UInt32 = 0
    private var lastFrameHash: UInt64?
    private var lastPixelBuffer: CVPixelBuffer?
    private var forceKeyframePending: Bool = true
    private var minFrameIntervalMs: UInt64 = 41
    private var lastEmitMs: UInt64 = 0
    private var lastEncodeFailureAtMs: UInt64 = 0
    private var latestCaptureGeneration: UInt64 = 0
    private var encodedCaptureGeneration: UInt64 = 0
    private var convergenceTicksRemaining: Int = 0
    private var convergenceRefinementEmitted: Int = 0
    private var lastEncodedFrameBytes: Int = 0

    private var h264Encoder: H264AnnexBEncoder?
    private var scStreamRef: AnyObject?
    private var scOutputRef: AnyObject?
    private var fallbackTimer: DispatchSourceTimer?
    private var encodeTickTimer: DispatchSourceTimer?
    private var encodeTickIntervalMs: UInt64 = 0
    private var h264PacerTimer: DispatchSourceTimer?
    private var cursorTimer: DispatchSourceTimer?
    private var lastCursorKey: String = ""

    private let captureQueue = DispatchQueue(label: "com.orbis.desktop.helper.capture", qos: .userInteractive)
    private let latestCaptureLock = NSLock()
    private var pendingCapturedBuffer: CVPixelBuffer? = nil
    private var captureDrainScheduled: Bool = false
    private let audioQueue = DispatchQueue(label: "com.orbis.desktop.helper.audio", qos: .userInteractive)
    private let snapshotQueue = DispatchQueue(label: "com.orbis.desktop.helper.snapshot", qos: .userInitiated)
    private var snapshotGeneration: UInt64 = 0
    private var audioEnabled: Bool = true
    private var audioSeq: UInt16 = 0
    private var audioSampleRateHz: Int = 24_000
    private var audioPcmAccum: [Int16] = []
    private var audioHangoverPackets: Int = 0
    private let adpcmEncoder = ImaAdpcmStereoEncoder()

    init(writer: PacketWriter) {
        self.writer = writer
        StagePrivacyCover.shared.onCurtainWindowsChanged = { [weak self] completion in
            if #available(macOS 12.3, *) {
                ShareableContentCache.shared.invalidate()
            }
            guard let self else {
                completion()
                return
            }
            self.refreshPrivacyExclusion(completion: completion)
        }
        writer.setMediaFlowCallbacks(
            onDrained: { [weak self] in
                self?.queue.async { [weak self] in
                    self?.flushDeferredFreshFrameLocked()
                }
            },
            onDropped: { [weak self] in
                self?.queue.async { [weak self] in
                    guard let self = self, self.active else { return }
                    self.forceKeyframePending = true
                    self.convergenceTicksRemaining = max(self.convergenceTicksRemaining, 3)
                    if self.isVideoCodec {
                        self.ensureEncodeTickTimerLocked()
                    }
                }
            }
        )
    }

    func start(params: [String: Any]) -> Result<[String: Any], HelperError> {
        guard CGPreflightScreenCaptureAccess() else {
            return .failure(HelperError(code: "screen_recording_denied"))
        }
        let isStageMode: Bool = queue.sync {
            self.stageCapture?.mode == "stage"
        }
        let displays = enumerateDisplays(includeStageVirtual: isStageMode)
        guard !displays.isEmpty else {
            return .failure(HelperError(code: "no_displays"))
        }
        guard let targetDisplay = resolveDisplay(displayId: params["displayId"] as? String, displays: displays)
            ?? (isStageMode ? nil : (displays.first(where: { $0.isPrimary }) ?? displays.first)) else {
            return .failure(HelperError(code: "display_not_found"))
        }

        let reqCodec = ((params["codec"] as? String) ?? "h264").lowercased()
        guard reqCodec == "hevc" || reqCodec == "h264" || reqCodec == "jpeg" else {
            return .failure(HelperError(code: "unsupported_codec"))
        }
        let preferredCodecs = (params["preferredCodecs"] as? [String])?.map { $0.lowercased() }
        let allowH264Fallback = preferredCodecs.map { $0.contains("h264") } ?? true
        let allowJpegFallback = preferredCodecs.map { $0.contains("jpeg") } ?? true
        let reqMaxDim = max(320, min(4096, (params["maxDimension"] as? NSNumber)?.intValue ?? 1920))
        let reqMaxFps = max(1, min(120, (params["maxFps"] as? NSNumber)?.intValue ?? 24))
        let reqBitrate = max(100, min(100_000, (params["bitrateKbps"] as? NSNumber)?.intValue ?? 1200))
        let reqQuality = max(15, min(95, (params["quality"] as? NSNumber)?.intValue ?? 68))
        let reqAudio = (params["audio"] as? Bool) ?? true

        return queue.sync { () -> Result<[String: Any], HelperError> in
            stopLocked()
            var activeCodec = reqCodec
            let activeStage = self.stageCapture
            let effectiveDisplay: DisplayInfo
            if let st = activeStage,
               st.mode == "stage",
               let vdid = st.displayID,
               params["displayId"] == nil,
               let vDisp = displays.first(where: { $0.cgId == vdid }) {
                effectiveDisplay = vDisp
            } else {
                effectiveDisplay = targetDisplay
            }
            self.display = effectiveDisplay
            self.codec = activeCodec
            self.maxDimension = reqMaxDim
            self.maxFps = reqMaxFps
            self.bitrateKbps = reqBitrate
            self.stageViewportCapActive = Self.resolveStageViewportCapActive(current: nil, bitrateKbps: reqBitrate)
            self.oversizeBitrateScale = 1.0
            self.quality = reqQuality
            self.audioEnabled = reqAudio
            self.resetAudioStateLocked()
            self.minFrameIntervalMs = UInt64(max(1, 1000 / reqMaxFps))
            self.seq = 0
            self.lastFrameHash = nil
            self.lastPixelBuffer = nil
            self.forceKeyframePending = true
            self.lastEmitMs = 0
            self.lastEncodeFailureAtMs = 0
            self.latestCaptureGeneration = 0
            self.encodedCaptureGeneration = 0
            self.convergenceTicksRemaining = 0
            self.convergenceRefinementEmitted = 0
            self.lastEncodedFrameBytes = 0
            self.lastCursorKey = ""

            let (outW, outH) = computeOutputDimensionsLocked(display: effectiveDisplay, maxDim: reqMaxDim)
            self.targetWidth = outW
            self.targetHeight = outH

            var effectiveFps = reqMaxFps
            if activeCodec == "hevc" {
                if let enc = makeEncoderLocked(codec: "hevc", width: outW, height: outH, bitrateKbps: self.effectiveEncoderBitrateKbps, maxFps: reqMaxFps) {
                    self.h264Encoder = enc
                    effectiveFps = enc.effectiveMaxFps
                } else if allowH264Fallback {
                    activeCodec = "h264"
                    self.codec = "h264"
                } else if allowJpegFallback {
                    activeCodec = "jpeg"
                    self.codec = "jpeg"
                } else {
                    return .failure(HelperError(code: "hevc_encoder_init_failed"))
                }
            }
            if activeCodec == "h264" && self.h264Encoder == nil {
                if let enc = makeEncoderLocked(codec: "h264", width: outW, height: outH, bitrateKbps: self.effectiveEncoderBitrateKbps, maxFps: reqMaxFps) {
                    self.h264Encoder = enc
                    effectiveFps = enc.effectiveMaxFps
                } else if allowJpegFallback {
                    activeCodec = "jpeg"
                    self.codec = "jpeg"
                } else {
                    return .failure(HelperError(code: "h264_encoder_init_failed"))
                }
            }
            self.minFrameIntervalMs = UInt64(max(1, 1000 / max(1, effectiveFps)))

            self.active = true
            startCaptureBackendLocked(display: effectiveDisplay, width: outW, height: outH, fps: effectiveFps)
            startCursorPollingLocked()
            kickImmediateInitialFrameLocked(display: effectiveDisplay, width: outW, height: outH, requireNativeSize: false)

            return .success([
                "started": true,
                "displayId": effectiveDisplay.id,
                "codec": activeCodec,
                "width": outW,
                "height": outH,
                "scalePercent": effectiveDisplay.scalePercent,
            ])
        }
    }

    func configure(params: [String: Any]) -> Result<[String: Any], HelperError> {
        return queue.sync { () -> Result<[String: Any], HelperError> in
            guard active, let currentDisplay = display else {
                return .failure(HelperError(code: "stream_not_active"))
            }

            var targetDisplay = currentDisplay
            var needsRestartCapture = false
            var needsResizeStream = false

            if let newDisplayId = params["displayId"] as? String {
                let isStageMode = (self.stageCapture?.mode == "stage")
                let displays = enumerateDisplays(includeStageVirtual: isStageMode)
                guard let resolved = resolveDisplay(displayId: newDisplayId, displays: displays)
                    ?? (isStageMode ? nil : (displays.first(where: { $0.isPrimary }) ?? displays.first)) else {
                    return .failure(HelperError(code: "display_not_found"))
                }
                if resolved.cgId != currentDisplay.cgId {
                    targetDisplay = resolved
                    needsRestartCapture = true
                }
            }

            if let newMaxDim = (params["maxDimension"] as? NSNumber)?.intValue {
                let clamped = max(320, min(4096, newMaxDim))
                if clamped != maxDimension {
                    maxDimension = clamped
                    needsResizeStream = true
                }
            }

            var fpsChanged = false
            if let newFps = (params["maxFps"] as? NSNumber)?.intValue {
                let clamped = max(1, min(120, newFps))
                if clamped != maxFps {
                    maxFps = clamped
                    fpsChanged = true
                }
            }

            if let newBitrate = (params["bitrateKbps"] as? NSNumber)?.intValue {
                bitrateKbps = max(100, min(100_000, newBitrate))
                stageViewportCapActive = Self.resolveStageViewportCapActive(
                    current: stageViewportCapActive,
                    bitrateKbps: bitrateKbps
                )
                oversizeBitrateScale = 1.0
            }

            if !needsRestartCapture && !needsResizeStream {
                let (checkW, checkH) = computeOutputDimensionsLocked(display: targetDisplay, maxDim: maxDimension)
                if checkW != targetWidth || checkH != targetHeight {
                    needsResizeStream = true
                }
            }

            if let newQuality = (params["quality"] as? NSNumber)?.intValue {
                quality = max(15, min(95, newQuality))
            }

            var audioChanged = false
            if let newAudio = params["audio"] as? Bool, newAudio != audioEnabled {
                audioEnabled = newAudio
                resetAudioStateLocked()
                audioChanged = true
            }

            let reqKeyframe = (params["requestKeyframe"] as? Bool) ?? false
            if reqKeyframe {
                forceKeyframePending = true
            }

            if needsRestartCapture {
                stopCaptureBackendLocked()
                h264Encoder?.invalidate()
                h264Encoder = nil
                self.display = targetDisplay
                let (outW, outH) = computeOutputDimensionsLocked(display: targetDisplay, maxDim: maxDimension)
                self.targetWidth = outW
                self.targetHeight = outH
                self.lastFrameHash = nil
                self.lastPixelBuffer = nil
                self.forceKeyframePending = true
                self.convergenceTicksRemaining = 0
                self.convergenceRefinementEmitted = 0
                let encBitrate = self.effectiveEncoderBitrateKbps
                var effectiveFps = maxFps
                if isVideoCodec {
                    guard let enc = makeEncoderLocked(codec: codec, width: outW, height: outH, bitrateKbps: encBitrate, maxFps: maxFps) else {
                        stopLocked()
                        return .failure(HelperError(code: "\(codec)_encoder_init_failed"))
                    }
                    self.h264Encoder = enc
                    effectiveFps = enc.effectiveMaxFps
                }
                self.minFrameIntervalMs = UInt64(max(1, 1000 / max(1, effectiveFps)))
                startCaptureBackendLocked(display: targetDisplay, width: outW, height: outH, fps: effectiveFps)
                kickImmediateInitialFrameLocked(display: targetDisplay, width: outW, height: outH, requireNativeSize: false)
            } else if needsResizeStream {
                let (outW, outH) = computeOutputDimensionsLocked(display: targetDisplay, maxDim: maxDimension)
                let dimsChanged = (outW != targetWidth || outH != targetHeight)
                self.targetWidth = outW
                self.targetHeight = outH
                self.lastFrameHash = nil
                self.forceKeyframePending = true
                self.convergenceTicksRemaining = 0
                self.convergenceRefinementEmitted = 0
                let encBitrate = self.effectiveEncoderBitrateKbps
                var effectiveFps = maxFps
                if isVideoCodec {
                    if dimsChanged || h264Encoder == nil {
                        h264Encoder?.invalidate()
                        h264Encoder = nil
                        guard let enc = makeEncoderLocked(codec: codec, width: outW, height: outH, bitrateKbps: encBitrate, maxFps: maxFps) else {
                            stopLocked()
                            return .failure(HelperError(code: "\(codec)_encoder_init_failed"))
                        }
                        self.h264Encoder = enc
                        effectiveFps = enc.effectiveMaxFps
                    } else if let enc = h264Encoder {
                        enc.applyRateControl(bitrateKbps: encBitrate, maxFps: maxFps)
                        effectiveFps = enc.effectiveMaxFps
                    }
                }
                self.minFrameIntervalMs = UInt64(max(1, 1000 / max(1, effectiveFps)))
                // Reconfigure SCStream width/height/FPS in-place without stopping SCStream or dropping lastPixelBuffer!
                updateCaptureFpsLocked(fps: effectiveFps)
                if let cachedPb = lastPixelBuffer {
                    let cachedMatchesTarget = (CVPixelBufferGetWidth(cachedPb) == outW && CVPixelBufferGetHeight(cachedPb) == outH)
                    if isVideoCodec || cachedMatchesTarget {
                        // VideoToolbox hardware VScaler scales cachedPb to outW x outH in one pass (<35ms IDR).
                        processCapturedPixelBufferLocked(cachedPb)
                        if !cachedMatchesTarget {
                            scheduleNativeResolutionRefreshLocked(display: targetDisplay, width: outW, height: outH)
                        }
                    } else {
                        // JPEG mode uses pixelBuffer's raw dimensions; capture a fresh native-size buffer directly.
                        kickImmediateInitialFrameLocked(display: targetDisplay, width: outW, height: outH, requireNativeSize: true)
                    }
                } else {
                    kickImmediateInitialFrameLocked(display: targetDisplay, width: outW, height: outH, requireNativeSize: true)
                }
            } else {
                h264Encoder?.applyRateControl(bitrateKbps: self.effectiveEncoderBitrateKbps, maxFps: maxFps)
                let effectiveFps = (isVideoCodec ? h264Encoder?.effectiveMaxFps : nil) ?? maxFps
                self.minFrameIntervalMs = UInt64(max(1, 1000 / max(1, effectiveFps)))
                if fpsChanged || audioChanged {
                    updateCaptureFpsLocked(fps: effectiveFps)
                } else if encodeTickTimer != nil && encodeTickIntervalMs != minFrameIntervalMs {
                    ensureEncodeTickTimerLocked()
                }
                if forceKeyframePending {
                    if let cachedPb = lastPixelBuffer {
                        processCapturedPixelBufferLocked(cachedPb)
                    } else {
                        kickImmediateInitialFrameLocked(display: targetDisplay, width: targetWidth, height: targetHeight, requireNativeSize: false)
                    }
                }
            }

            return .success([
                "configured": true,
                "displayId": targetDisplay.id,
                "width": targetWidth,
                "height": targetHeight,
            ])
        }
    }

    private func computeOutputDimensionsLocked(display: DisplayInfo, maxDim: Int) -> (Int, Int) {
        if let st = stageCapture, st.mode == "stage", st.displayID == display.cgId {
            let srcPhysW = max(16, Int((Double(st.localShownArea.width) * display.scaleFactor).rounded()))
            let srcPhysH = max(16, Int((Double(st.localShownArea.height) * display.scaleFactor).rounded()))
            var effectiveMaxDim = maxDim
            // ADR-0157 §2.2: Preserve 1:1 source physical pixels across all Direct / UDP P2P bitrates (`>= 5 Mbps`)
            // so SCStream never introduces sub-pixel phase aliasing and BWE fluctuations never rebuild
            // `VTCompressionSession` mid-scroll; apply the 1.15x viewport cap only when latched in narrowband Relay mode.
            if stageViewportCapActive {
                let vpLong = Double(max(st.viewport.width, st.viewport.height))
                if vpLong >= 100.0 {
                    let clientScale = max(1.0, min(4.0, StageRuntime.shared.currentScale()))
                    let viewportPhysCap = max(1280, Int((vpLong * clientScale * 1.15).rounded()))
                    effectiveMaxDim = min(maxDim, viewportPhysCap)
                }
            }
            return computeScaledDimensions(srcWidth: srcPhysW, srcHeight: srcPhysH, maxDimension: effectiveMaxDim, forceEven: true)
        }
        return computeScaledDimensions(
            srcWidth: display.physicalWidth,
            srcHeight: display.physicalHeight,
            maxDimension: maxDim,
            forceEven: true
        )
    }

    private func makeAppliedSCConfigLocked(
        display: DisplayInfo,
        width: Int,
        height: Int,
        captureFps: Int
    ) -> AppliedSCStreamConfig {
        let cropRect: CGRect? = (stageCapture?.mode == "stage" && stageCapture?.displayID == display.cgId)
            ? stageCapture?.localShownArea
            : nil
        let capturesAudioNow: Bool
        if #available(macOS 13.0, *) {
            capturesAudioNow = audioEnabled
        } else {
            capturesAudioNow = false
        }
        return AppliedSCStreamConfig(
            displayCgId: display.cgId,
            width: width,
            height: height,
            captureFps: max(1, captureFps),
            capturesAudio: capturesAudioNow,
            sourceRect: cropRect
        )
    }

    private func desiredSCStreamCaptureFpsLocked(effectiveEncoderFps: Int, resetHistory: Bool = false) -> Int {
        if isVideoCodec {
            return Self.resolveSCStreamCaptureFps(
                effectiveEncoderFps: effectiveEncoderFps,
                previousCaptureFps: resetHistory ? nil : appliedSCConfig?.captureFps
            )
        }
        return max(1, min(120, effectiveEncoderFps))
    }

    @available(macOS 12.3, *)
    private func buildSCConfigOnlyLocked(
        display: DisplayInfo,
        width: Int,
        height: Int,
        fps: Int
    ) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        if let st = stageCapture, st.mode == "stage", st.displayID == display.cgId {
            config.sourceRect = st.localShownArea
            config.scalesToFit = true
        }
        config.width = width
        config.height = height
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(1, fps)))
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.queueDepth = 4
        config.showsCursor = false
        if #available(macOS 13.0, *) {
            config.capturesAudio = audioEnabled
            config.sampleRate = 24_000
            config.channelCount = 2
            config.excludesCurrentProcessAudio = false
        }
        return config
    }

    @available(macOS 12.3, *)
    private func buildSCFilterAndConfigLocked(
        content: SCShareableContent,
        display: DisplayInfo,
        width: Int,
        height: Int,
        fps: Int
    ) -> (filter: SCContentFilter, config: SCStreamConfiguration)? {
        guard let scDisplay = content.displays.first(where: { $0.displayID == display.cgId }) else {
            return nil
        }
        // Capture the entire dedicated virtual display surface (cropped to `sourceRect`) rather than
        // filtering to a single PID, so out-of-process macOS Open/Save panels (`openAndSavePanelService`),
        // Share sheets, QuickLook, and IME candidate popups are 100% visible AND same-display window
        // hot-switches never pay a ~200ms `SCShareableContent` + `updateContentFilter` IPC penalty.
        let filter = SCContentFilter(
            display: scDisplay,
            excludingWindows: stagePrivacyExcludedSCWindows(from: content)
        )
        let config = buildSCConfigOnlyLocked(display: display, width: width, height: height, fps: fps)
        return (filter, config)
    }

    func refreshPrivacyExclusion(completion: (@Sendable () -> Void)? = nil) {
        queue.async { [weak self] in
            defer { completion?() }
            guard let self = self,
                  self.active,
                  let curDisp = self.display,
                  !isStageVirtualCGDisplay(curDisp.cgId) else {
                return
            }
            if #available(macOS 12.3, *), let stream = self.scStreamRef as? SCStream {
                if let content = fetchShareableContentEnsuringPrivacyCurtains(forceRefresh: true),
                   let scDisplay = content.displays.first(where: { $0.displayID == curDisp.cgId }) {
                    let filter = SCContentFilter(
                        display: scDisplay,
                        excludingWindows: stagePrivacyExcludedSCWindows(from: content)
                    )
                    let sem = DispatchSemaphore(value: 0)
                    stream.updateContentFilter(filter) { _ in sem.signal() }
                    _ = sem.wait(timeout: .now() + 0.5)
                }
            }
            self.forceKeyframePending = true
            self.convergenceTicksRemaining = max(self.convergenceTicksRemaining, 3)
            if self.isVideoCodec {
                self.ensureEncodeTickTimerLocked()
            }
        }
    }

    /// Hot-switches SCStream configuration in-place on the same virtual display without stopping capture,
    /// fetching `SCShareableContent`, or interrupting audio; only recreates VTCompressionSession if dimensions change.
    @discardableResult
    func applyStageCapture(_ next: StageCaptureTarget?) -> Bool {
        return queue.sync {
            self.stageCapture = next
            guard self.active else { return true }

            let wantStage = (next?.mode == "stage")
            let displays = enumerateDisplays(includeStageVirtual: wantStage)
            let targetDisplay: DisplayInfo
            if let next, next.mode == "stage", let vdid = next.displayID,
               let vDisp = displays.first(where: { $0.cgId == vdid }) {
                targetDisplay = vDisp
            } else if let cur = self.display,
                      displays.contains(where: { $0.cgId == cur.cgId && !isStageVirtualCGDisplay($0.cgId) }) {
                targetDisplay = cur
            } else if let primary = displays.first(where: { $0.isPrimary }) ?? displays.first {
                targetDisplay = primary
            } else {
                return false
            }

            let (outW, outH) = computeOutputDimensionsLocked(display: targetDisplay, maxDim: maxDimension)
            let sameDisplay = (self.display?.cgId == targetDisplay.cgId)

            if #available(macOS 12.3, *), sameDisplay, let stream = scStreamRef as? SCStream {
                let dimsChanged = (outW != self.targetWidth || outH != self.targetHeight)
                self.display = targetDisplay
                self.targetWidth = outW
                self.targetHeight = outH
                self.clearPendingCapturedBuffer()
                self.stopEncodeTickTimerLocked()
                self.lastPixelBuffer = nil
                self.lastFrameHash = nil
                self.forceKeyframePending = true
                self.convergenceTicksRemaining = 0
                self.convergenceRefinementEmitted = 0

                if dimsChanged && isVideoCodec {
                    h264Encoder?.invalidate()
                    h264Encoder = makeEncoderLocked(codec: codec, width: outW, height: outH, bitrateKbps: self.effectiveEncoderBitrateKbps, maxFps: maxFps)
                }

                let effFps = self.h264Encoder?.effectiveMaxFps ?? maxFps
                self.minFrameIntervalMs = UInt64(max(1, 1000 / max(1, effFps)))
                let captureFps = self.desiredSCStreamCaptureFpsLocked(effectiveEncoderFps: effFps)
                let nextApplied = self.makeAppliedSCConfigLocked(
                    display: targetDisplay,
                    width: outW,
                    height: outH,
                    captureFps: captureFps
                )
                if self.appliedSCConfig != nextApplied {
                    self.appliedSCConfig = nextApplied
                    let config = buildSCConfigOnlyLocked(
                        display: targetDisplay,
                        width: outW,
                        height: outH,
                        fps: captureFps
                    )
                    let semConfig = DispatchSemaphore(value: 0)
                    stream.updateConfiguration(config) { _ in semConfig.signal() }
                    _ = semConfig.wait(timeout: .now() + 0.5)
                }
                kickImmediateInitialFrameLocked(display: targetDisplay, width: outW, height: outH, requireNativeSize: false)
                return true
            }

            // Different display (e.g. desktop <-> virtual display transition): rebuild stream cleanly.
            stopCaptureBackendLocked()
            h264Encoder?.invalidate()
            h264Encoder = nil
            self.display = targetDisplay
            self.targetWidth = outW
            self.targetHeight = outH
            self.lastFrameHash = nil
            self.lastPixelBuffer = nil
            self.forceKeyframePending = true
            self.convergenceTicksRemaining = 0
            self.convergenceRefinementEmitted = 0
            var effFps = maxFps
            if isVideoCodec {
                self.h264Encoder = makeEncoderLocked(codec: codec, width: outW, height: outH, bitrateKbps: self.effectiveEncoderBitrateKbps, maxFps: maxFps)
                effFps = self.h264Encoder?.effectiveMaxFps ?? maxFps
            }
            self.minFrameIntervalMs = UInt64(max(1, 1000 / max(1, effFps)))
            startCaptureBackendLocked(display: targetDisplay, width: outW, height: outH, fps: effFps)
            kickImmediateInitialFrameLocked(display: targetDisplay, width: outW, height: outH, requireNativeSize: false)
            return true
        }
    }

    func stop() {
        queue.sync {
            stopLocked()
        }
    }

    private func makeEncoderLocked(
        codec encoderCodec: String,
        width: Int,
        height: Int,
        bitrateKbps: Int,
        maxFps: Int
    ) -> H264AnnexBEncoder? {
        let wireCodec: UInt8 = encoderCodec == "hevc" ? kCodecHevc : kCodecH264
        return H264AnnexBEncoder(codec: encoderCodec, width: width, height: height, bitrateKbps: bitrateKbps, maxFps: maxFps) { [weak self] frame in
            guard let self = self, self.active, let disp = self.display else { return }
            self.lastEncodedFrameBytes = frame.data.count
            let ts = UInt32(truncatingIfNeeded: monotonicMillis())
            let currentSeq = self.seq
            if self.writer.sendMedia(
                codec: wireCodec,
                keyframe: frame.keyframe,
                width: frame.width,
                height: frame.height,
                scalePercent: disp.scalePercent,
                seq: currentSeq,
                timestampMs: ts,
                encoded: frame.data
            ) {
                self.seq &+= 1
                if self.oversizeBitrateScale < 1.0 {
                    let recovered = min(1.0, self.oversizeBitrateScale * 1.15)
                    self.oversizeBitrateScale = recovered >= 0.995 ? 1.0 : recovered
                    self.h264Encoder?.applyRateControl(
                        bitrateKbps: self.effectiveEncoderBitrateKbps,
                        maxFps: self.maxFps
                    )
                }
            } else {
                let exceededProtocolFrameCap = (frame.data.count + kOrbdHeaderBytes > kMaxMediaFrameBytes)
                if exceededProtocolFrameCap {
                    self.oversizeBitrateScale = max(0.35, self.oversizeBitrateScale * 0.68)
                    self.h264Encoder?.applyRateControl(
                        bitrateKbps: self.effectiveEncoderBitrateKbps,
                        maxFps: self.maxFps
                    )
                }
                self.forceKeyframePending = true
            }
        }
    }

    private func startCaptureBackendLocked(display: DisplayInfo, width: Int, height: Int, fps: Int) {
        if isVideoCodec {
            startH264PacerLocked(fps: fps)
        }
        if #available(macOS 12.3, *) {
            if startSCStreamLocked(display: display, width: width, height: height, fps: fps) {
                return
            }
        }
        startFallbackTimerLocked(display: display, width: width, height: height, fps: fps)
    }

    private func startH264PacerLocked(fps: Int) {
        h264PacerTimer?.cancel()
        h264PacerTimer = nil
        guard isVideoCodec else { return }
        // Lightweight 1 Hz idle keepalive & pending-IDR recovery watchdog while `encodeTickTimer` is hibernating.
        let timer = DispatchSource.makeTimerSource(queue: queue)
        let intervalMs = 250
        timer.schedule(deadline: .now() + .milliseconds(intervalMs), repeating: .milliseconds(intervalMs), leeway: .milliseconds(30))
        timer.setEventHandler { [weak self] in
            guard let self = self,
                  self.active,
                  self.isVideoCodec,
                  self.encodeTickTimer == nil,
                  let pb = self.lastPixelBuffer else {
                return
            }
            let nowMs = monotonicMillis()
            if self.lastEncodeFailureAtMs > 0 && nowMs >= self.lastEncodeFailureAtMs && (nowMs - self.lastEncodeFailureAtMs) < 250 {
                return
            }
            let idleElapsedMs = nowMs >= self.lastEmitMs ? (nowMs - self.lastEmitMs) : 0
            let hasUnencodedCapture = (self.encodedCaptureGeneration != self.latestCaptureGeneration)
            let needsEmit = self.forceKeyframePending || hasUnencodedCapture || idleElapsedMs >= 1_000
            guard needsEmit else { return }
            guard self.writer.hasMediaWriteRoom(isKeyframe: self.forceKeyframePending) else { return }
            if self.forceKeyframePending || hasUnencodedCapture {
                self.convergenceTicksRemaining = max(self.convergenceTicksRemaining, 3)
                _ = self.runUniformVideoTickLocked(pb: pb, nowMs: nowMs)
                if self.convergenceTicksRemaining > 0 {
                    self.ensureEncodeTickTimerLocked()
                }
            } else {
                // Converged 1 Hz idle keepalive tick (`P_SKIP`): keep session warm without waking multi-tick convergence.
                _ = self.runUniformVideoTickLocked(pb: pb, nowMs: nowMs, isIdleKeepalive: true)
            }
        }
        self.h264PacerTimer = timer
        timer.resume()
    }

    private func kickImmediateInitialFrameLocked(display: DisplayInfo, width: Int, height: Int, requireNativeSize: Bool) {
        snapshotGeneration &+= 1
        let expectedGen = snapshotGeneration
        let startSeq = self.seq
        let fallbackRect: CGRect? = (self.stageCapture?.mode == "stage" && self.stageCapture?.displayID == display.cgId)
            ? self.stageCapture?.localShownArea
            : nil
        snapshotQueue.async { [weak self] in
            let capturedPb: CVPixelBuffer?
            if let fallbackRect {
                if let img = captureScreenshotImage(display: display, localRect: fallbackRect, maxDimension: max(width, height)) {
                    capturedPb = drawCGImageIntoPixelBuffer(img, width: width, height: height)
                } else {
                    capturedPb = nil
                }
            } else {
                capturedPb = captureImmediatePixelBuffer(display: display, width: width, height: height)
            }
            guard let pb = capturedPb else {
                return
            }
            self?.queue.async { [weak self] in
                guard let self = self,
                      self.active,
                      self.snapshotGeneration == expectedGen,
                      self.display?.cgId == display.cgId,
                      self.targetWidth == width,
                      self.targetHeight == height else {
                    return
                }
                if !requireNativeSize && self.seq != startSeq {
                    return
                }
                if requireNativeSize,
                   let cur = self.lastPixelBuffer,
                   CVPixelBufferGetWidth(cur) == width,
                   CVPixelBufferGetHeight(cur) == height,
                   self.seq != startSeq {
                    return
                }
                self.processCapturedPixelBufferLocked(pb)
            }
        }
    }

    private func scheduleNativeResolutionRefreshLocked(display: DisplayInfo, width: Int, height: Int) {
        snapshotGeneration &+= 1
        let expectedGen = snapshotGeneration
        queue.asyncAfter(deadline: .now() + .milliseconds(45)) { [weak self] in
            guard let self = self,
                  self.active,
                  self.snapshotGeneration == expectedGen,
                  self.display?.cgId == display.cgId,
                  self.targetWidth == width,
                  self.targetHeight == height else {
                return
            }
            if let cur = self.lastPixelBuffer,
               CVPixelBufferGetWidth(cur) == width,
               CVPixelBufferGetHeight(cur) == height {
                return
            }
            let fallbackRect: CGRect? = (self.stageCapture?.mode == "stage" && self.stageCapture?.displayID == display.cgId)
                ? self.stageCapture?.localShownArea
                : nil
            self.snapshotQueue.async { [weak self] in
                let capturedPb: CVPixelBuffer?
                if let fallbackRect {
                    if let img = captureScreenshotImage(display: display, localRect: fallbackRect, maxDimension: max(width, height)) {
                        capturedPb = drawCGImageIntoPixelBuffer(img, width: width, height: height)
                    } else {
                        capturedPb = nil
                    }
                } else {
                    capturedPb = captureImmediatePixelBuffer(display: display, width: width, height: height)
                }
                guard let pb = capturedPb else {
                    return
                }
                self?.queue.async { [weak self] in
                    guard let self = self,
                          self.active,
                          self.snapshotGeneration == expectedGen,
                          self.display?.cgId == display.cgId,
                          self.targetWidth == width,
                          self.targetHeight == height else {
                        return
                    }
                    if let cur = self.lastPixelBuffer,
                       CVPixelBufferGetWidth(cur) == width,
                       CVPixelBufferGetHeight(cur) == height {
                        return
                    }
                    self.forceKeyframePending = true
                    self.processCapturedPixelBufferLocked(pb)
                }
            }
        }
    }

    @available(macOS 12.3, *)
    private func startSCStreamLocked(display: DisplayInfo, width: Int, height: Int, fps: Int) -> Bool {
        guard let content = fetchShareableContentContainingDisplay(display.cgId, forceRefresh: false) else {
            return false
        }
        final class SetupBox: @unchecked Sendable {
            var stream: SCStream?
            var bridge: SCStreamOutputBridge?
            var ok = false
        }
        let box = SetupBox()
        let sem = DispatchSemaphore(value: 0)

        let captureFps = self.desiredSCStreamCaptureFpsLocked(effectiveEncoderFps: fps, resetHistory: true)
        guard let built = self.buildSCFilterAndConfigLocked(
            content: content,
            display: display,
            width: width,
            height: height,
            fps: captureFps
        ) else {
            return false
        }
        let filter = built.filter
        let config = built.config

        let bridge = SCStreamOutputBridge(
            onScreenSample: { [weak self] sampleBuffer in
                guard let self = self,
                      let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
                // ADR-0157 §2.8: O(1) latest-frame mailbox coalescing on dedicated `captureQueue` —
                // recycles superseded unencoded IOSurfaces back to `SCStream` (`queueDepth = 4`) immediately
                // and queues at most 1 drain closure onto `self.queue` so stale frames never accumulate lag.
                var shouldSchedule = false
                self.latestCaptureLock.lock()
                self.pendingCapturedBuffer = pb
                if !self.captureDrainScheduled {
                    self.captureDrainScheduled = true
                    shouldSchedule = true
                }
                self.latestCaptureLock.unlock()
                if shouldSchedule {
                    self.queue.async { [weak self] in
                        self?.drainPendingCapturedBufferLocked()
                    }
                }
            },
            onAudioSample: { [weak self] sampleBuffer in
                self?.processCapturedAudioSampleBuffer(sampleBuffer)
            }
        )
        let stream = SCStream(filter: filter, configuration: config, delegate: bridge)
        do {
            try stream.addStreamOutput(bridge, type: .screen, sampleHandlerQueue: self.captureQueue)
            if #available(macOS 13.0, *) {
                try? stream.addStreamOutput(bridge, type: .audio, sampleHandlerQueue: self.audioQueue)
            }
            stream.startCapture { startErr in
                if startErr == nil {
                    box.stream = stream
                    box.bridge = bridge
                    box.ok = true
                }
                sem.signal()
            }
        } catch {
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 4.0)
        if box.ok, let stream = box.stream, let bridge = box.bridge {
            self.scStreamRef = stream
            self.scOutputRef = bridge
            self.appliedSCConfig = self.makeAppliedSCConfigLocked(
                display: display,
                width: width,
                height: height,
                captureFps: captureFps
            )
            return true
        }
        return false
    }

    private func startFallbackTimerLocked(display: DisplayInfo, width: Int, height: Int, fps: Int) {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        let intervalMs = max(16, 1000 / max(1, fps))
        timer.schedule(deadline: .now(), repeating: .milliseconds(intervalMs))
        timer.setEventHandler { [weak self] in
            guard let self = self, self.active else { return }
            let curDisp = self.display ?? display
            let curW = max(16, self.targetWidth > 0 ? self.targetWidth : width)
            let curH = max(16, self.targetHeight > 0 ? self.targetHeight : height)
            guard let img = CGDisplayCreateImage(curDisp.cgId),
                  let pb = drawCGImageIntoPixelBuffer(img, width: curW, height: curH) else {
                return
            }
            self.processCapturedPixelBufferLocked(pb)
        }
        self.fallbackTimer = timer
        timer.resume()
    }

    private func updateCaptureFpsLocked(fps: Int) {
        if #available(macOS 12.3, *), let stream = scStreamRef as? SCStream, let curDisp = display {
            let captureFps = desiredSCStreamCaptureFpsLocked(effectiveEncoderFps: fps)
            let nextApplied = makeAppliedSCConfigLocked(
                display: curDisp,
                width: targetWidth,
                height: targetHeight,
                captureFps: captureFps
            )
            if appliedSCConfig != nextApplied {
                appliedSCConfig = nextApplied
                let config = buildSCConfigOnlyLocked(
                    display: curDisp,
                    width: targetWidth,
                    height: targetHeight,
                    fps: captureFps
                )
                stream.updateConfiguration(config) { _ in }
            }
        }
        if let timer = fallbackTimer {
            let intervalMs = max(16, 1000 / max(1, fps))
            timer.schedule(deadline: .now(), repeating: .milliseconds(intervalMs))
        }
        if isVideoCodec {
            if h264PacerTimer == nil {
                startH264PacerLocked(fps: fps)
            }
            if encodeTickTimer != nil && encodeTickIntervalMs != minFrameIntervalMs {
                ensureEncodeTickTimerLocked()
            }
        }
    }

    private func resetAudioStateLocked() {
        let enabled = audioEnabled
        audioQueue.async { [weak self] in
            guard let self else { return }
            self.audioPcmAccum.removeAll(keepingCapacity: true)
            self.audioHangoverPackets = 0
            self.adpcmEncoder.reset()
            if !enabled {
                self.audioSeq = 0
            }
        }
    }

    private func processCapturedAudioSampleBuffer(_ sampleBuffer: CMSampleBuffer) {
        guard active, audioEnabled else { return }
        let numFrames = CMSampleBufferGetNumSamples(sampleBuffer)
        guard numFrames > 0,
              let fmtDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(fmtDesc) else {
            return
        }
        let asbd = asbdPtr.pointee
        let rawRate = Int(asbd.mSampleRate.rounded())
        guard rawRate >= 8_000, rawRate <= 192_000 else { return }
        let outRate = (rawRate % 100 == 0 && rawRate <= 48_000) ? rawRate : 24_000
        if outRate != audioSampleRateHz {
            audioSampleRateHz = outRate
            audioPcmAccum.removeAll(keepingCapacity: true)
            adpcmEncoder.reset()
        }

        let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        let isSignedInt = (asbd.mFormatFlags & kAudioFormatFlagIsSignedInteger) != 0
        let isNonInterleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0
        let channels = max(1, Int(asbd.mChannelsPerFrame))

        let ablBytes = MemoryLayout<AudioBufferList>.size + max(0, channels - 1) * MemoryLayout<AudioBuffer>.size
        let ablRaw = UnsafeMutableRawPointer.allocate(
            byteCount: ablBytes,
            alignment: MemoryLayout<AudioBufferList>.alignment
        )
        defer { ablRaw.deallocate() }
        let ablPtr = ablRaw.assumingMemoryBound(to: AudioBufferList.self)
        var blockBuffer: CMBlockBuffer?
        let status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: nil,
            bufferListOut: ablPtr,
            bufferListSize: ablBytes,
            blockBufferAllocator: kCFAllocatorDefault,
            blockBufferMemoryAllocator: kCFAllocatorDefault,
            flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
            blockBufferOut: &blockBuffer
        )
        guard status == noErr else { return }
        let abl = UnsafeMutableAudioBufferListPointer(ablPtr)
        guard !abl.isEmpty else { return }

        @inline(__always)
        func clampFloatToPcm16(_ v: Float) -> Int16 {
            if !v.isFinite { return 0 }
            let scaled = max(-32768.0, min(32767.0, Double(v) * 32767.0))
            return Int16(scaled.rounded())
        }

        func readSrcStereo(_ srcFrame: Int) -> (Int16, Int16) {
            if isFloat && asbd.mBitsPerChannel == 32 {
                if isNonInterleaved {
                    guard let p0 = abl[0].mData?.assumingMemoryBound(to: Float.self) else { return (0, 0) }
                    let l = clampFloatToPcm16(p0[srcFrame])
                    if abl.count > 1, let p1 = abl[1].mData?.assumingMemoryBound(to: Float.self) {
                        return (l, clampFloatToPcm16(p1[srcFrame]))
                    }
                    return (l, l)
                } else {
                    guard let p = abl[0].mData?.assumingMemoryBound(to: Float.self) else { return (0, 0) }
                    let base = srcFrame * channels
                    let l = clampFloatToPcm16(p[base])
                    let r = channels > 1 ? clampFloatToPcm16(p[base + 1]) : l
                    return (l, r)
                }
            } else if isSignedInt && asbd.mBitsPerChannel == 16 {
                if isNonInterleaved {
                    guard let p0 = abl[0].mData?.assumingMemoryBound(to: Int16.self) else { return (0, 0) }
                    let l = p0[srcFrame]
                    if abl.count > 1, let p1 = abl[1].mData?.assumingMemoryBound(to: Int16.self) {
                        return (l, p1[srcFrame])
                    }
                    return (l, l)
                } else {
                    guard let p = abl[0].mData?.assumingMemoryBound(to: Int16.self) else { return (0, 0) }
                    let base = srcFrame * channels
                    let l = p[base]
                    let r = channels > 1 ? p[base + 1] : l
                    return (l, r)
                }
            }
            return (0, 0)
        }

        if rawRate == outRate {
            audioPcmAccum.reserveCapacity(audioPcmAccum.count + numFrames * 2)
            for i in 0..<numFrames {
                let (l, r) = readSrcStereo(i)
                audioPcmAccum.append(l)
                audioPcmAccum.append(r)
            }
        } else {
            let outFrames = max(1, Int((Double(numFrames) * Double(outRate) / Double(rawRate)).rounded()))
            audioPcmAccum.reserveCapacity(audioPcmAccum.count + outFrames * 2)
            for o in 0..<outFrames {
                let srcIdx = min(numFrames - 1, Int((Double(o) * Double(rawRate)) / Double(outRate)))
                let (l, r) = readSrcStereo(srcIdx)
                audioPcmAccum.append(l)
                audioPcmAccum.append(r)
            }
        }

        // Emit 20ms stereo IMA ADPCM packets (e.g. 480 frames @ 24kHz = 504B, 960 frames @ 48kHz = 984B)
        let packetFrames = max(160, outRate / 50)
        let samplesPerPacket = packetFrames * 2
        while audioPcmAccum.count >= samplesPerPacket {
            let chunk = Array(audioPcmAccum.prefix(samplesPerPacket))
            audioPcmAccum.removeFirst(samplesPerPacket)

            var peakAbs: Int = 0
            for s in chunk {
                let a = abs(Int(s))
                if a > peakAbs { peakAbs = a }
            }
            if peakAbs >= 24 {
                audioHangoverPackets = 6
            } else if audioHangoverPackets > 0 {
                audioHangoverPackets -= 1
            } else {
                // Pure digital silence: save 100% audio bandwidth and reset ADPCM state cleanly
                adpcmEncoder.reset()
                continue
            }

            guard let encoded = adpcmEncoder.encodeStereo(interleavedPcm16: chunk, sampleFrames: packetFrames) else {
                continue
            }
            let ts = UInt32(truncatingIfNeeded: monotonicMillis())
            let seq = audioSeq
            audioSeq &+= 1
            writer.sendAudio(
                codec: kAudioCodecImaAdpcm,
                channels: 2,
                sampleRateHz: outRate,
                sampleFrames: packetFrames,
                seq: seq,
                timestampMs: ts,
                encoded: encoded
            )
        }
    }

    private func stopEncodeTickTimerLocked() {
        encodeTickTimer?.cancel()
        encodeTickTimer = nil
        encodeTickIntervalMs = 0
    }

    private func ensureEncodeTickTimerLocked() {
        guard active, isVideoCodec else {
            stopEncodeTickTimerLocked()
            return
        }
        let targetIntervalMs = max(UInt64(4), minFrameIntervalMs)
        if encodeTickTimer != nil && encodeTickIntervalMs == targetIntervalMs {
            return
        }
        stopEncodeTickTimerLocked()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        let intervalInt = Int(targetIntervalMs)
        timer.schedule(
            deadline: .now() + .milliseconds(intervalInt),
            repeating: .milliseconds(intervalInt),
            leeway: .milliseconds(1)
        )
        timer.setEventHandler { [weak self] in
            self?.handleEncodeTickTimerLocked()
        }
        encodeTickIntervalMs = targetIntervalMs
        encodeTickTimer = timer
        timer.resume()
    }

    @discardableResult
    private func runUniformVideoTickLocked(
        pb: CVPixelBuffer,
        nowMs: UInt64,
        isIdleKeepalive: Bool = false
    ) -> H264EncodeOutcome {
        let forceIdr = forceKeyframePending
        let isFreshCapture = (encodedCaptureGeneration != latestCaptureGeneration) || forceIdr
        forceKeyframePending = false
        lastEmitMs = nowMs
        lastEncodedFrameBytes = 0
        let outcome = h264Encoder?.encode(pixelBuffer: pb, forceKeyframe: forceIdr, nowMs: nowMs) ?? .failed
        switch outcome {
        case .emitted:
            lastEncodeFailureAtMs = 0
            if isIdleKeepalive {
                return .emitted
            }
            if isFreshCapture {
                encodedCaptureGeneration = latestCaptureGeneration
                convergenceTicksRemaining = 6
                convergenceRefinementEmitted = 0
            } else {
                convergenceTicksRemaining = max(0, convergenceTicksRemaining - 1)
                convergenceRefinementEmitted += 1
                if (convergenceRefinementEmitted >= 2 && lastEncodedFrameBytes <= 2_048) || convergenceTicksRemaining <= 0 {
                    convergenceTicksRemaining = 0
                    stopEncodeTickTimerLocked()
                }
            }
        case .droppedByRateControl:
            lastEncodeFailureAtMs = 0
            if forceIdr {
                forceKeyframePending = true
            }
        case .failed:
            lastEncodeFailureAtMs = nowMs
            if forceIdr {
                forceKeyframePending = true
            }
        }
        return outcome
    }

    private func handleEncodeTickTimerLocked() {
        guard active, isVideoCodec, let pb = lastPixelBuffer else {
            stopEncodeTickTimerLocked()
            return
        }
        let hasWork = forceKeyframePending || (encodedCaptureGeneration != latestCaptureGeneration) || convergenceTicksRemaining > 0
        guard hasWork else {
            stopEncodeTickTimerLocked()
            return
        }
        let nowMs = monotonicMillis()
        if lastEncodeFailureAtMs > 0 && nowMs >= lastEncodeFailureAtMs && (nowMs - lastEncodeFailureAtMs) < 250 {
            return
        }
        guard writer.hasMediaWriteRoom(isKeyframe: forceKeyframePending) else {
            return
        }
        _ = runUniformVideoTickLocked(pb: pb, nowMs: nowMs)
    }

    private func flushDeferredFreshFrameLocked() {
        guard active,
              isVideoCodec,
              (forceKeyframePending || encodedCaptureGeneration != latestCaptureGeneration || convergenceTicksRemaining > 0),
              let pb = lastPixelBuffer else {
            return
        }
        let nowMs = monotonicMillis()
        if lastEncodeFailureAtMs > 0 && nowMs >= lastEncodeFailureAtMs && (nowMs - lastEncodeFailureAtMs) < 250 {
            return
        }
        if forceKeyframePending || lastEmitMs == 0 || (nowMs >= lastEmitMs && nowMs - lastEmitMs >= minFrameIntervalMs) {
            if writer.hasMediaWriteRoom(isKeyframe: forceKeyframePending) {
                _ = runUniformVideoTickLocked(pb: pb, nowMs: nowMs)
            }
        }
        if forceKeyframePending || encodedCaptureGeneration != latestCaptureGeneration || convergenceTicksRemaining > 0 {
            ensureEncodeTickTimerLocked()
        }
    }

    private func processCapturedPixelBufferLocked(_ pb: CVPixelBuffer) {
        guard active, let disp = display else { return }
        let nowMs = monotonicMillis()

        if isVideoCodec {
            lastPixelBuffer = pb
            latestCaptureGeneration &+= 1
            convergenceTicksRemaining = 6
            convergenceRefinementEmitted = 0

            let wasIdleHibernating = (encodeTickTimer == nil)
            let canEmitImmediately = forceKeyframePending
                || lastEmitMs == 0
                || (wasIdleHibernating && nowMs >= lastEmitMs && (nowMs - lastEmitMs >= minFrameIntervalMs))
            let coolingDown = (lastEncodeFailureAtMs > 0 && nowMs >= lastEncodeFailureAtMs && (nowMs - lastEncodeFailureAtMs) < 250)

            if canEmitImmediately && !coolingDown && writer.hasMediaWriteRoom(isKeyframe: forceKeyframePending) {
                // Zero-delay wake from idle hibernation (or immediate IDR emission) followed by uniform active/convergence clock!
                _ = runUniformVideoTickLocked(pb: pb, nowMs: nowMs)
            }
            if forceKeyframePending || encodedCaptureGeneration != latestCaptureGeneration || convergenceTicksRemaining > 0 {
                ensureEncodeTickTimerLocked()
            }
            return
        }

        let jitterSlackMs = max(UInt64(2), minFrameIntervalMs / 4)
        if !forceKeyframePending && nowMs >= lastEmitMs && (nowMs - lastEmitMs + jitterSlackMs < minFrameIntervalMs) {
            lastPixelBuffer = pb
            return
        }

        let frameHash = computePixelBufferHash(pb)
        if !forceKeyframePending, let prevHash = lastFrameHash, prevHash == frameHash {
            return
        }

        lastFrameHash = frameHash
        lastPixelBuffer = pb
        lastEmitMs = nowMs
        forceKeyframePending = false

        guard let cgImg = makeCGImageFromPixelBuffer(pb),
              let (jpegData, _) = encodeCGImage(cgImg, format: "jpeg", quality: quality, maxBytes: kMaxMediaFrameBytes - kOrbdHeaderBytes) else {
            return
        }
        let ts = UInt32(truncatingIfNeeded: nowMs)
        if writer.sendMedia(
            codec: kCodecJpeg,
            keyframe: true,
            width: cgImg.width,
            height: cgImg.height,
            scalePercent: disp.scalePercent,
            seq: seq,
            timestampMs: ts,
            encoded: jpegData
        ) {
            seq &+= 1
        }
    }

    private func startCursorPollingLocked() {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + .milliseconds(40), repeating: .milliseconds(67)) // ~15 Hz
        timer.setEventHandler { [weak self] in
            self?.pollCursorLocked()
        }
        self.cursorTimer = timer
        timer.resume()
    }

    private func pollCursorLocked() {
        guard active, let activeDisp = display else { return }
        guard let loc = CGEvent(source: nil)?.location else { return }

        let normX: Double
        let normY: Double
        let reportDisplayId: String
        if let st = stageCapture, st.mode == "stage", st.displayID == activeDisp.cgId {
            let resolved = StageCursor.shared.resolveNormPosition(livePoint: loc, in: st.globalShownArea)
            normX = resolved.normX
            normY = resolved.normY
            reportDisplayId = activeDisp.id
        } else {
            let displays = enumerateDisplays(allowCached: true)
            let containing = displays.first { d in
                loc.x >= CGFloat(d.originX) && loc.x < CGFloat(d.originX + d.width) &&
                    loc.y >= CGFloat(d.originY) && loc.y < CGFloat(d.originY + d.height)
            } ?? activeDisp
            normX = max(0.0, min(1000.0, ((Double(loc.x) - Double(containing.originX)) / Double(max(1, containing.width))) * 1000.0))
            normY = max(0.0, min(1000.0, ((Double(loc.y) - Double(containing.originY)) / Double(max(1, containing.height))) * 1000.0))
            reportDisplayId = containing.id
        }
        let visible = true
        let shape = StageCursor.shared.latestShape
        let qx = Int((normX * 10.0).rounded())
        let qy = Int((normY * 10.0).rounded())
        let key = "\(reportDisplayId):\(qx):\(qy):\(visible):\(shape)"
        guard key != lastCursorKey else { return }
        lastCursorKey = key

        let roundedX = Double(qx) / 10.0
        let roundedY = Double(qy) / 10.0
        writer.sendJsonObject([
            "event": "cursor",
            "cursor": [
                "displayId": reportDisplayId,
                "normX": roundedX,
                "normY": roundedY,
                "visible": visible,
                "shape": shape,
            ],
        ])
    }

    private func clearPendingCapturedBuffer() {
        latestCaptureLock.lock()
        pendingCapturedBuffer = nil
        captureDrainScheduled = false
        latestCaptureLock.unlock()
    }

    private func drainPendingCapturedBufferLocked() {
        latestCaptureLock.lock()
        let pb = pendingCapturedBuffer
        pendingCapturedBuffer = nil
        captureDrainScheduled = false
        latestCaptureLock.unlock()
        guard active, let pb else { return }
        processCapturedPixelBufferLocked(pb)
    }

    private func stopCaptureBackendLocked() {
        clearPendingCapturedBuffer()
        stopEncodeTickTimerLocked()
        if let pt = h264PacerTimer {
            pt.cancel()
            h264PacerTimer = nil
        }
        if let timer = fallbackTimer {
            timer.cancel()
            fallbackTimer = nil
        }
        if #available(macOS 12.3, *), let stream = scStreamRef as? SCStream {
            stream.stopCapture { _ in }
        }
        scStreamRef = nil
        scOutputRef = nil
        appliedSCConfig = nil
    }

    private func stopLocked() {
        active = false
        snapshotGeneration &+= 1
        convergenceTicksRemaining = 0
        convergenceRefinementEmitted = 0
        lastEncodeFailureAtMs = 0
        if let ct = cursorTimer {
            ct.cancel()
            cursorTimer = nil
        }
        stopCaptureBackendLocked()
        resetAudioStateLocked()
        h264Encoder?.invalidate()
        h264Encoder = nil
        lastPixelBuffer = nil
        lastFrameHash = nil
        display = nil
    }

    /// Reuses the live `SCStream` hot frame ring when active and `<250ms` fresh (zero extra capture IPC).
    func snapshotWarmCGImage(display target: DisplayInfo, localRect: CGRect?, maxDimension reqMaxDim: Int) -> CGImage? {
        return queue.sync {
            guard active,
                  let curDisp = display,
                  curDisp.id == target.id,
                  let pb = lastPixelBuffer,
                  lastEmitMs > 0 else {
                return nil
            }
            let ageMs = monotonicMillis() >= lastEmitMs ? (monotonicMillis() - lastEmitMs) : 0
            guard ageMs <= 250 else { return nil }
            let pbW = CVPixelBufferGetWidth(pb)
            let pbH = CVPixelBufferGetHeight(pb)
            guard reqMaxDim <= max(pbW, pbH),
                  let fullImg = makeCGImageFromPixelBuffer(pb) else {
                return nil
            }
            var working = fullImg
            if let st = stageCapture, st.mode == "stage", st.displayID == curDisp.cgId {
                // In Stage mode, `pb` is already cropped to `st.localShownArea`; avoid double-cropping by `pbW / curDisp.width`.
                if let rect = localRect, !stageSameFrame(rect, st.localShownArea, tolerance: 2.0) {
                    return nil
                }
            } else if let rect = localRect, curDisp.width > 0, curDisp.height > 0 {
                let sx = Double(fullImg.width) / Double(curDisp.width)
                let sy = Double(fullImg.height) / Double(curDisp.height)
                let crop = CGRect(
                    x: max(0.0, rect.origin.x * sx),
                    y: max(0.0, rect.origin.y * sy),
                    width: max(1.0, rect.size.width * sx),
                    height: max(1.0, rect.size.height * sy)
                )
                if let cropped = fullImg.cropping(to: crop) {
                    working = cropped
                }
            }
            let (outW, outH) = computeScaledDimensions(
                srcWidth: working.width,
                srcHeight: working.height,
                maxDimension: reqMaxDim,
                forceEven: false
            )
            if outW == working.width && outH == working.height {
                return working
            }
            return resizeCGImage(working, width: outW, height: outH)
        }
    }
}

// MARK: - Input Injection (CGEvent)

private final class InputInjector: @unchecked Sendable {
    private let lock = NSRecursiveLock()
    private var heldButtons: Set<String> = []
    private var heldKeys: Set<CGKeyCode> = []
    private var heldMouseModifiers: CGEventFlags = []
    private var heldKeyModifiers: [CGKeyCode: CGEventFlags] = [:]
    private var lastPointerLocation: CGPoint? = nil
    private var lastInjectedAtMs: UInt64 = 0
    private var lastBackgroundPid: pid_t = 0
    private var leaseGeneration: UInt64 = 0
    private let leaseQueue = DispatchQueue(label: "com.orbis.desktop.helper.lease", qos: .utility)

    /// Single authoritative projection of all currently held synthetic modifier flags
    /// across held modifier keys, held mouse buttons, and held chorded keys.
    private func activeModifierFlagsLocked() -> CGEventFlags {
        var out: CGEventFlags = heldMouseModifiers
        for code in heldKeys {
            if let flag = orbisModifierFlag(forKeyCode: code) {
                out.insert(flag)
            }
        }
        for (_, flags) in heldKeyModifiers {
            out.formUnion(flags)
        }
        return out
    }

    private func hasHeldInputLocked() -> Bool {
        !heldButtons.isEmpty ||
            !heldKeys.isEmpty ||
            !heldMouseModifiers.isEmpty ||
            !heldKeyModifiers.isEmpty
    }

    func physicalInputIdleMs() -> Int {
        lock.lock()
        let lastInj = lastInjectedAtMs
        lock.unlock()
        let nowMs = monotonicMillis()
        let eventTypes: [CGEventType] = [.mouseMoved, .leftMouseDown, .rightMouseDown, .scrollWheel, .keyDown]
        var minSec = Double.greatestFiniteMagnitude
        for t in eventTypes {
            let s = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: t)
            if s.isFinite && s >= 0 && s < minSec {
                minSec = s
            }
        }
        if !minSec.isFinite || minSec > 3_600_000 {
            return 3_600_000
        }
        let rawIdleMs = Int((minSec * 1000.0).rounded())
        if lastInj > 0 {
            let sinceInjMs = Int(nowMs >= lastInj ? (nowMs - lastInj) : 0)
            // Ignore idle resets caused within 110ms of our own injected event
            if abs(rawIdleMs - sinceInjMs) <= 110 {
                return max(rawIdleMs, 5_000)
            }
        }
        return max(0, rawIdleMs)
    }

    private func recordInjectionAndArmLeaseLocked() {
        lastInjectedAtMs = monotonicMillis()
        guard hasHeldInputLocked() else { return }
        leaseGeneration &+= 1
        let gen = leaseGeneration
        leaseQueue.asyncAfter(deadline: .now() + .milliseconds(Int(kHeldInputLeaseMs))) { [weak self] in
            guard let self = self else { return }
            self.lock.lock()
            let shouldRelease = (self.leaseGeneration == gen) && self.hasHeldInputLocked()
            self.lock.unlock()
            if shouldRelease {
                self.releaseHeldButtons()
            }
        }
    }

    func apply(events: [[String: Any]]) -> Result<Int, HelperError> {
        guard AXIsProcessTrusted() else {
            return .failure(HelperError(code: "accessibility_denied"))
        }
        lock.lock()
        defer { lock.unlock() }

        var lazyDisplays: [DisplayInfo]? = nil
        func displaysIfNeeded() -> [DisplayInfo] {
            if let existing = lazyDisplays {
                return existing
            }
            let includeStage = (StageRuntime.shared.currentTarget()?.mode == "stage")
            let fetched = enumerateDisplays(allowCached: !includeStage, includeStageVirtual: includeStage)
            lazyDisplays = fetched
            return fetched
        }
        let src = CGEventSource(stateID: .hidSystemState)
        var applied = 0

        for ev in events {
            guard let kind = ev["kind"] as? String else { continue }
            let isBackground = (ev["background"] as? Bool) ?? false
            let explicitPid = (ev["targetPid"] as? NSNumber)?.int32Value ?? 0
            switch kind {
            case "mouse":
                let isStageForeground: Bool = {
                    guard !isBackground,
                          let t = StageRuntime.shared.currentTarget(),
                          t.mode == "stage",
                          t.displayID != nil else {
                        return false
                    }
                    return true
                }()
                let displays = isStageForeground ? [] : displaysIfNeeded()
                switch applyMouse(ev, displays: displays, source: src) {
                case .success(let didApply):
                    if didApply {
                        applied += 1
                        if !isBackground {
                            recordInjectionAndArmLeaseLocked()
                        }
                    }
                case .failure(let err):
                    return .failure(err)
                }
            case "key":
                if !isBackground,
                   let st = StageRuntime.shared.currentTarget(),
                   st.mode == "stage" {
                    StageInput.shared.ensureKeyboardTargetFocusedIfNeeded(target: st)
                }
                let targetPid: pid_t? = isBackground
                    ? (explicitPid > 0 ? pid_t(explicitPid) : (lastBackgroundPid > 0 ? lastBackgroundPid : nil))
                    : nil
                if isBackground && targetPid == nil {
                    return .failure(HelperError(code: "window_not_found"))
                }
                if (ev["action"] as? String) == "type" {
                    if let text = ev["text"] as? String, !text.isEmpty {
                        let allowSecure = (ev["allowSecureField"] as? Bool) ?? false
                        if !allowSecure && isFocusedElementSecurePasswordField(targetPid: targetPid) {
                            return .failure(HelperError(code: "secure_field_refused"))
                        }
                        applyUnicodeText(text, source: src, targetPid: targetPid)
                        applied += 1
                        if !isBackground {
                            recordInjectionAndArmLeaseLocked()
                        }
                    }
                } else if applyKey(ev, source: src, targetPid: targetPid) {
                    applied += 1
                    if !isBackground {
                        recordInjectionAndArmLeaseLocked()
                    }
                }
            case "text":
                if !isBackground,
                   let st = StageRuntime.shared.currentTarget(),
                   st.mode == "stage" {
                    StageInput.shared.ensureKeyboardTargetFocusedIfNeeded(target: st)
                }
                let targetPid: pid_t? = isBackground
                    ? (explicitPid > 0 ? pid_t(explicitPid) : (lastBackgroundPid > 0 ? lastBackgroundPid : nil))
                    : nil
                if isBackground && targetPid == nil {
                    return .failure(HelperError(code: "window_not_found"))
                }
                if let text = ev["text"] as? String, !text.isEmpty {
                    let allowSecure = (ev["allowSecureField"] as? Bool) ?? false
                    if !allowSecure && isFocusedElementSecurePasswordField(targetPid: targetPid) {
                        return .failure(HelperError(code: "secure_field_refused"))
                    }
                    applyUnicodeText(text, source: src, targetPid: targetPid)
                    applied += 1
                    if !isBackground {
                        recordInjectionAndArmLeaseLocked()
                    }
                }
            default:
                break
            }
        }
        return .success(applied)
    }

    private func modifierFlags(from raw: Any?) -> CGEventFlags {
        guard let list = raw as? [String] else { return [] }
        var flags: CGEventFlags = []
        for item in list {
            switch item.lowercased() {
            case "shift": flags.insert(.maskShift)
            case "ctrl", "control": flags.insert(.maskControl)
            case "alt", "option": flags.insert(.maskAlternate)
            case "meta", "cmd", "command", "win", "super": flags.insert(.maskCommand)
            default: break
            }
        }
        return flags
    }

    private func resolvePointFromNorm(normX: Double, normY: Double, displayId: String?, displays: [DisplayInfo]) -> CGPoint? {
        guard let disp = resolveDisplay(displayId: displayId, displays: displays) else {
            return nil
        }
        let clampedX = max(0.0, min(1000.0, normX))
        let clampedY = max(0.0, min(1000.0, normY))
        let gx = Double(disp.originX) + (clampedX / 1000.0) * Double(max(1, disp.width - 1))
        let gy = Double(disp.originY) + (clampedY / 1000.0) * Double(max(1, disp.height - 1))
        return CGPoint(x: gx, y: gy)
    }

    private func resolveMousePoint(_ ev: [String: Any], displays: [DisplayInfo]) -> CGPoint {
        if let normX = (ev["normX"] as? NSNumber)?.doubleValue,
           let normY = (ev["normY"] as? NSNumber)?.doubleValue,
           let pt = resolvePointFromNorm(normX: normX, normY: normY, displayId: ev["displayId"] as? String, displays: displays) {
            return pt
        }
        if let gx = (ev["x"] as? NSNumber)?.doubleValue,
           let gy = (ev["y"] as? NSNumber)?.doubleValue {
            return CGPoint(x: gx, y: gy)
        }
        let cur = CGEvent(source: nil)?.location ?? .zero
        if ev["deltaX"] != nil || ev["deltaY"] != nil {
            let dx = (ev["deltaX"] as? NSNumber)?.doubleValue ?? 0.0
            let dy = (ev["deltaY"] as? NSNumber)?.doubleValue ?? 0.0
            var nx = Double(cur.x) + dx
            var ny = Double(cur.y) + dy
            if !displays.isEmpty {
                let minX = Double(displays.map(\.originX).min() ?? 0)
                let minY = Double(displays.map(\.originY).min() ?? 0)
                let maxX = Double(displays.map { $0.originX + $0.width - 1 }.max() ?? 1919)
                let maxY = Double(displays.map { $0.originY + $0.height - 1 }.max() ?? 1079)
                nx = max(minX, min(maxX, nx))
                ny = max(minY, min(maxY, ny))
            }
            return CGPoint(x: nx, y: ny)
        }
        return cur
    }

    private func buttonTypes(_ buttonName: String) -> (button: CGMouseButton, down: CGEventType, up: CGEventType, drag: CGEventType) {
        switch buttonName.lowercased() {
        case "right":
            return (.right, .rightMouseDown, .rightMouseUp, .rightMouseDragged)
        case "middle":
            return (.center, .otherMouseDown, .otherMouseUp, .otherMouseDragged)
        default:
            return (.left, .leftMouseDown, .leftMouseUp, .leftMouseDragged)
        }
    }

    /// Returns the topmost visible window (front-to-back across all layers >= 0, skipping our own overlay PID)
    /// containing `point` for Z-order `clickStack` occlusion checks & background PID resolution (`FreefallClient/Executor.swift`).
    private func resolveTopWindowAtPoint(_ point: CGPoint) -> (pid: pid_t, ownerName: String, windowId: Int)? {
        guard let infoList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }
        let ownPid = getpid()
        for entry in infoList {
            let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            guard layer >= 0 else { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            guard alpha > 0.01 else { continue }
            let ownerPid = pid_t((entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0)
            guard ownerPid > 0, ownerPid != ownPid else { continue }
            let ownerName = (entry[kCGWindowOwnerName as String] as? String) ?? ""
            if ownerName == "Window Server" && layer != 0 { continue }

            var rect = CGRect.zero
            if let bDict = entry[kCGWindowBounds as String] as? NSDictionary {
                CGRectMakeWithDictionaryRepresentation(bDict as CFDictionary, &rect)
            }
            guard rect.width >= 8, rect.height >= 8, rect.contains(point) else { continue }
            let winNum = (entry[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
            return (ownerPid, ownerName, winNum)
        }
        return nil
    }

    private func resolvePidForWindowId(_ windowId: String) -> pid_t? {
        guard let targetNum = Int(windowId), targetNum > 0,
              let infoList = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }
        for entry in infoList {
            let winNum = (entry[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
            if winNum == targetNum {
                let p = pid_t((entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0)
                return p > 0 ? p : nil
            }
        }
        return nil
    }

    private func tryBackgroundAxClickAtPoint(pid: pid_t, point: CGPoint) -> Bool {
        let appAx = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appAx, 0.06)
        var hitRef: AXUIElement?
        guard AXUIElementCopyElementAtPosition(appAx, Float(point.x), Float(point.y), &hitRef) == .success,
              let hit = hitRef else {
            return false
        }
        let role = axCopyString(hit, kAXRoleAttribute as String) ?? ""
        let pressRoles: Set<String> = [
            "AXButton", "AXCheckBox", "AXRadioButton", "AXMenuItem",
            "AXMenuButton", "AXPopUpButton", "AXLink", "AXDisclosureTriangle", "AXTab",
        ]
        if pressRoles.contains(role) {
            if AXUIElementPerformAction(hit, kAXPressAction as CFString) == .success {
                return true
            }
        }
        let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"]
        if textRoles.contains(role) {
            _ = AXUIElementSetAttributeValue(hit, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        }
        return false
    }

    private func postMouseEvent(
        source: CGEventSource?,
        type: CGEventType,
        point: CGPoint,
        button: CGMouseButton,
        clickState: Int64,
        flags: CGEventFlags,
        targetPid: pid_t? = nil
    ) {
        guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
            return
        }
        event.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
        if button == .center {
            event.setIntegerValueField(.mouseEventButtonNumber, value: 2)
        }
        event.flags = flags
        if clickState > 0 {
            event.setIntegerValueField(.mouseEventClickState, value: clickState)
        }
        if targetPid == nil {
            if let prev = lastPointerLocation {
                let dx = Int64((point.x - prev.x).rounded())
                let dy = Int64((point.y - prev.y).rounded())
                event.setIntegerValueField(.mouseEventDeltaX, value: dx)
                event.setIntegerValueField(.mouseEventDeltaY, value: dy)
            }
            lastPointerLocation = point
        }
        if let pid = targetPid, pid > 0 {
            event.postToPid(pid)
        } else {
            event.post(tap: .cghidEventTap)
        }
    }

    private func activeMoveEventSpec(
        held: Set<String>? = nil,
        fallbackButton: CGMouseButton
    ) -> (type: CGEventType, button: CGMouseButton, clickState: Int64) {
        let activeHeld = held ?? heldButtons
        if activeHeld.contains("left") {
            return (.leftMouseDragged, .left, 1)
        } else if activeHeld.contains("right") {
            return (.rightMouseDragged, .right, 1)
        } else if activeHeld.contains("middle") {
            return (.otherMouseDragged, .center, 1)
        }
        return (.mouseMoved, fallbackButton, 0)
    }

    private func postPreActionPointerMoveIfNeeded(
        source: CGEventSource?,
        point: CGPoint,
        flags: CGEventFlags,
        priorHeldButtons: Set<String>,
        warpStageCursor: Bool
    ) {
        if priorHeldButtons.isEmpty {
            if warpStageCursor {
                StageRuntime.shared.recordPhysicalCursorIfOnPhysicalDisplay()
                StageRuntime.shared.recordStageVirtualCursorWarp()
                CGWarpMouseCursorPosition(point)
                CGAssociateMouseAndMouseCursorPosition(1)
                lastPointerLocation = point
            }
            postMouseEvent(source: source, type: .mouseMoved, point: point, button: .left, clickState: 0, flags: flags)
            if warpStageCursor {
                usleep(4_000)
            }
            return
        }
        if let prev = lastPointerLocation, hypot(point.x - prev.x, point.y - prev.y) <= 0.5 {
            return
        }
        if warpStageCursor {
            StageRuntime.shared.recordStageVirtualCursorWarp()
        }
        let spec = activeMoveEventSpec(held: priorHeldButtons, fallbackButton: .left)
        postMouseEvent(
            source: source,
            type: spec.type,
            point: point,
            button: spec.button,
            clickState: spec.clickState,
            flags: flags
        )
    }

    private func applyMouse(_ ev: [String: Any], displays: [DisplayInfo], source: CGEventSource?) -> Result<Bool, HelperError> {
        guard let action = ev["action"] as? String else { return .success(false) }
        let btnName = (ev["button"] as? String) ?? "left"
        let btnKey = btnName.lowercased()
        let (btn, downType, upType, dragType) = buttonTypes(btnName)
        let hasExplicitModifiers = (ev["modifiers"] != nil)
        let explicitFlags = modifierFlags(from: ev["modifiers"])
        let isBackground = (ev["background"] as? Bool) ?? false
        let stageTarget: StageCaptureTarget? = {
            guard !isBackground,
                  let t = StageRuntime.shared.currentTarget(),
                  t.mode == "stage",
                  t.displayID != nil else {
                return nil
            }
            return t
        }()
        let pt: CGPoint = {
            if let stageTarget {
                return StageInput.shared.resolveStageMousePoint(ev, target: stageTarget)
            }
            return resolveMousePoint(ev, displays: displays)
        }()
        let checkOcclusion = (ev["checkOcclusion"] as? Bool) ?? false
        let explicitPid = (ev["targetPid"] as? NSNumber)?.int32Value ?? 0
        let explicitWinId = ((ev["windowId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        var bgPid: pid_t? = nil
        if isBackground {
            if explicitPid > 0 {
                bgPid = pid_t(explicitPid)
            } else if !explicitWinId.isEmpty, let byWin = resolvePidForWindowId(explicitWinId) {
                bgPid = byWin
            } else if let top = resolveTopWindowAtPoint(pt) {
                bgPid = top.pid
            } else if lastBackgroundPid > 0 {
                bgPid = lastBackgroundPid
            }
            guard let validPid = bgPid, validPid > 0 else {
                return .failure(HelperError(code: "window_not_found"))
            }
            lastBackgroundPid = validPid
        } else if checkOcclusion && (action == "click" || action == "double_click" || action == "down" || action == "drag") {
            let expectedPid: pid_t? = explicitPid > 0
                ? pid_t(explicitPid)
                : (!explicitWinId.isEmpty ? resolvePidForWindowId(explicitWinId) : nil)
            if let expPid = expectedPid, let top = resolveTopWindowAtPoint(pt), top.pid != expPid {
                let blocker = top.ownerName.isEmpty ? "PID \(top.pid)" : top.ownerName
                return .failure(HelperError(code: "off_target_window:\(blocker)"))
            }
        }

        if isBackground && action == "move" {
            // Background mode never moves the physical pointer; remember target PID only.
            return .success(true)
        }
        if isBackground, action == "click", let pid = bgPid {
            let preferAx = (ev["preferAx"] as? Bool) ?? true
            if preferAx && btnKey == "left" && explicitFlags.isEmpty && tryBackgroundAxClickAtPoint(pid: pid, point: pt) {
                return .success(true)
            }
        }

        let priorHeldButtons = isBackground ? Set<String>() : heldButtons
        let priorFlags = isBackground ? CGEventFlags() : activeModifierFlagsLocked()
        var upCarryFlags: CGEventFlags = []
        if !isBackground {
            switch action {
            case "down":
                heldButtons.insert(btnKey)
                if hasExplicitModifiers {
                    heldMouseModifiers = explicitFlags
                } else if priorHeldButtons.isEmpty {
                    heldMouseModifiers = []
                }
            case "move":
                if !heldButtons.isEmpty && hasExplicitModifiers {
                    heldMouseModifiers = explicitFlags
                }
            case "up":
                upCarryFlags = hasExplicitModifiers ? explicitFlags : heldMouseModifiers
                heldButtons.remove(btnKey)
                if heldButtons.isEmpty {
                    heldMouseModifiers = []
                } else if hasExplicitModifiers {
                    heldMouseModifiers = explicitFlags
                }
            case "click", "double_click", "drag":
                heldButtons.remove(btnKey)
                if heldButtons.isEmpty {
                    heldMouseModifiers = []
                }
            default:
                break
            }
        }
        let nextBaseFlags = isBackground ? CGEventFlags() : activeModifierFlagsLocked()
        let flags = (action == "up" && !isBackground)
            ? nextBaseFlags.union(upCarryFlags)
            : nextBaseFlags.union(explicitFlags)
        orbisPostModifierFlagsTransition(source: source, from: priorFlags, to: flags, targetPid: bgPid)
        defer {
            orbisPostModifierFlagsTransition(source: source, from: flags, to: nextBaseFlags, targetPid: bgPid)
        }

        if let stageTarget {
            StageRuntime.shared.recordRemotePointerActivity()
            // Stage virtual display foreground trust boundary:
            // never reject clicks on popups/dropdowns/sheets via occlusion or panelIDs;
            // on discrete pointer click/down/drag start (never scroll, which WindowServer delivers natively to the window under `pt`),
            // warp/move pointer onto `pt` inside the Stage virtual display FIRST so apps that inspect
            // `NSEvent.mouseLocation` inside `applicationDidBecomeActive:` (e.g. Gemini.app) stay on Stage,
            // then fast-activate target app if not frontmost.
            let isDiscretePointerStart = (action == "down" || action == "click" || action == "double_click" || action == "drag")
            if isDiscretePointerStart {
                postPreActionPointerMoveIfNeeded(
                    source: source,
                    point: pt,
                    flags: flags,
                    priorHeldButtons: priorHeldButtons,
                    warpStageCursor: true
                )
                StageInput.shared.ensureTargetActiveFastIfNeeded(target: stageTarget)
            }
        }

        if action != "scroll" && action != "move" {
            StageInput.shared.endActiveScroll(source: source, flags: flags)
        }

        switch action {
        case "move":
            let spec = activeMoveEventSpec(fallbackButton: btn)
            postMouseEvent(
                source: source,
                type: spec.type,
                point: pt,
                button: spec.button,
                clickState: spec.clickState,
                flags: flags
            )
            return .success(true)
        case "down":
            if !isBackground && stageTarget == nil {
                postPreActionPointerMoveIfNeeded(
                    source: source,
                    point: pt,
                    flags: flags,
                    priorHeldButtons: priorHeldButtons,
                    warpStageCursor: false
                )
            }
            postMouseEvent(source: source, type: downType, point: pt, button: btn, clickState: 1, flags: flags, targetPid: bgPid)
            return .success(true)
        case "up":
            postMouseEvent(source: source, type: upType, point: pt, button: btn, clickState: 1, flags: flags, targetPid: bgPid)
            return .success(true)
        case "click":
            if isBackground, let pid = bgPid {
                postMouseEvent(source: source, type: downType, point: pt, button: btn, clickState: 1, flags: flags, targetPid: pid)
                postMouseEvent(source: source, type: upType, point: pt, button: btn, clickState: 1, flags: flags, targetPid: pid)
                return .success(true)
            }
            if stageTarget == nil {
                postPreActionPointerMoveIfNeeded(
                    source: source,
                    point: pt,
                    flags: flags,
                    priorHeldButtons: priorHeldButtons,
                    warpStageCursor: false
                )
            }
            postMouseEvent(source: source, type: downType, point: pt, button: btn, clickState: 1, flags: flags)
            postMouseEvent(source: source, type: upType, point: pt, button: btn, clickState: 1, flags: flags)
            return .success(true)
        case "double_click":
            if !isBackground && stageTarget == nil {
                postPreActionPointerMoveIfNeeded(
                    source: source,
                    point: pt,
                    flags: flags,
                    priorHeldButtons: priorHeldButtons,
                    warpStageCursor: false
                )
            }
            postMouseEvent(source: source, type: downType, point: pt, button: btn, clickState: 1, flags: flags, targetPid: bgPid)
            postMouseEvent(source: source, type: upType, point: pt, button: btn, clickState: 1, flags: flags, targetPid: bgPid)
            postMouseEvent(source: source, type: downType, point: pt, button: btn, clickState: 2, flags: flags, targetPid: bgPid)
            postMouseEvent(source: source, type: upType, point: pt, button: btn, clickState: 2, flags: flags, targetPid: bgPid)
            return .success(true)
        case "drag":
            var endPt = pt
            if let endNormX = (ev["endNormX"] as? NSNumber)?.doubleValue,
               let endNormY = (ev["endNormY"] as? NSNumber)?.doubleValue {
                if let stageTarget {
                    endPt = stageTarget.mapNormalizedPoint(normX: endNormX, normY: endNormY)
                } else if let resolvedEnd = resolvePointFromNorm(
                    normX: endNormX,
                    normY: endNormY,
                    displayId: (ev["endDisplayId"] as? String) ?? (ev["displayId"] as? String),
                    displays: displays
                ) {
                    endPt = resolvedEnd
                }
            } else if let ex = (ev["endX"] as? NSNumber)?.doubleValue,
                      let ey = (ev["endY"] as? NSNumber)?.doubleValue {
                endPt = CGPoint(x: ex, y: ey)
            }
            let durationMs = max(24, min(5_000, (ev["durationMs"] as? NSNumber)?.intValue ?? 160))
            let steps = max(4, min(48, (ev["steps"] as? NSNumber)?.intValue ?? max(6, durationMs / 16)))
            let stepSleepUs = useconds_t(max(2_000, (durationMs * 1000) / steps))

            if !isBackground && stageTarget == nil {
                postPreActionPointerMoveIfNeeded(
                    source: source,
                    point: pt,
                    flags: flags,
                    priorHeldButtons: priorHeldButtons,
                    warpStageCursor: false
                )
            }
            postMouseEvent(source: source, type: downType, point: pt, button: btn, clickState: 1, flags: flags, targetPid: bgPid)
            usleep(12_000)
            for s in 1...steps {
                let t = CGFloat(s) / CGFloat(steps)
                let ix = pt.x + (endPt.x - pt.x) * t
                let iy = pt.y + (endPt.y - pt.y) * t
                postMouseEvent(source: source, type: dragType, point: CGPoint(x: ix, y: iy), button: btn, clickState: 1, flags: flags, targetPid: bgPid)
                if !isBackground {
                    lastInjectedAtMs = monotonicMillis()
                }
                if s < steps {
                    usleep(stepSleepUs)
                }
            }
            usleep(10_000)
            postMouseEvent(source: source, type: upType, point: endPt, button: btn, clickState: 1, flags: flags, targetPid: bgPid)
            return .success(true)
        case "scroll":
            let ok = StageInput.shared.postSmoothScroll(
                ev: ev,
                point: pt,
                flags: flags,
                source: source,
                isStageActive: stageTarget != nil,
                hasHeldMouseButtons: !priorHeldButtons.isEmpty,
                targetPid: bgPid
            )
            return .success(ok)
        default:
            return .success(false)
        }
    }

    private func applyKey(_ ev: [String: Any], source: CGEventSource?, targetPid: pid_t? = nil) -> Bool {
        guard let action = ev["action"] as? String,
              let key = ev["key"] as? String,
              !key.isEmpty else {
            return false
        }
        StageInput.shared.endActiveScroll(source: source)
        let explicitFlags = modifierFlags(from: ev["modifiers"])
        let priorFlags = (targetPid == nil) ? activeModifierFlagsLocked() : CGEventFlags()

        if let mapped = mapMacVirtualKey(key) {
            let selfMod = orbisModifierFlag(forKeyCode: mapped.code)
            let postKey = { (down: Bool, keyFlags: CGEventFlags) in
                guard let kev = CGEvent(keyboardEventSource: source, virtualKey: mapped.code, keyDown: down) else {
                    return
                }
                kev.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
                kev.flags = keyFlags
                if let pid = targetPid, pid > 0 {
                    kev.postToPid(pid)
                } else {
                    kev.post(tap: .cghidEventTap)
                }
            }
            switch action {
            case "down":
                if targetPid == nil {
                    heldKeys.insert(mapped.code)
                    var keyMods = explicitFlags
                    if mapped.needsShift {
                        keyMods.insert(.maskShift)
                    }
                    if let selfMod {
                        keyMods.subtract(selfMod)
                    }
                    if !keyMods.isEmpty {
                        heldKeyModifiers[mapped.code] = keyMods
                    } else {
                        heldKeyModifiers.removeValue(forKey: mapped.code)
                    }
                    let nextFlags = activeModifierFlagsLocked()
                    orbisPostModifierFlagsTransition(source: source, from: priorFlags, to: nextFlags)
                    if selfMod == nil {
                        postKey(true, nextFlags)
                    }
                } else {
                    var downFlags = explicitFlags
                    if let selfMod {
                        downFlags.formUnion(selfMod)
                    }
                    if mapped.needsShift {
                        downFlags.insert(.maskShift)
                    }
                    orbisPostModifierFlagsTransition(source: source, from: explicitFlags, to: downFlags, targetPid: targetPid)
                    if selfMod == nil {
                        postKey(true, downFlags)
                    }
                }
                return true
            case "up":
                if targetPid == nil {
                    let releasedKeyMods = heldKeyModifiers.removeValue(forKey: mapped.code) ?? []
                    heldKeys.remove(mapped.code)
                    let nextFlags = activeModifierFlagsLocked()
                    if selfMod == nil {
                        var upFlags = priorFlags.union(releasedKeyMods).union(explicitFlags)
                        if mapped.needsShift {
                            upFlags.insert(.maskShift)
                        }
                        orbisPostModifierFlagsTransition(source: source, from: priorFlags, to: upFlags)
                        postKey(false, upFlags)
                        orbisPostModifierFlagsTransition(source: source, from: upFlags, to: nextFlags)
                    } else {
                        let transientPeak = priorFlags.union(explicitFlags)
                        orbisPostModifierFlagsTransition(source: source, from: priorFlags, to: transientPeak)
                        orbisPostModifierFlagsTransition(source: source, from: transientPeak, to: nextFlags)
                    }
                } else {
                    var upFlags = explicitFlags
                    if mapped.needsShift {
                        upFlags.insert(.maskShift)
                    }
                    if let selfMod {
                        orbisPostModifierFlagsTransition(
                            source: source,
                            from: upFlags.union(selfMod),
                            to: upFlags,
                            targetPid: targetPid
                        )
                    } else {
                        orbisPostModifierFlagsTransition(source: source, from: [], to: upFlags, targetPid: targetPid)
                        postKey(false, upFlags)
                        orbisPostModifierFlagsTransition(source: source, from: upFlags, to: [], targetPid: targetPid)
                    }
                }
                return true
            case "press":
                var peakFlags = priorFlags.union(explicitFlags)
                if let selfMod {
                    peakFlags.formUnion(selfMod)
                }
                if mapped.needsShift {
                    peakFlags.insert(.maskShift)
                }
                orbisPostModifierFlagsTransition(source: source, from: priorFlags, to: peakFlags, targetPid: targetPid)
                if selfMod == nil {
                    postKey(true, peakFlags)
                    postKey(false, peakFlags)
                }
                orbisPostModifierFlagsTransition(source: source, from: peakFlags, to: priorFlags, targetPid: targetPid)
                return true
            default:
                return false
            }
        }
        if explicitFlags.isEmpty && action == "press" {
            applyUnicodeText(key, source: source, targetPid: targetPid)
            return true
        }
        return false
    }

    private func applyUnicodeText(_ text: String, source: CGEventSource?, targetPid: pid_t? = nil) {
        let utf16 = Array(text.utf16)
        guard !utf16.isEmpty else { return }
        StageInput.shared.endActiveScroll(source: source)
        let textFlags: CGEventFlags = (targetPid == nil) ? activeModifierFlagsLocked() : []
        var idx = 0
        while idx < utf16.count {
            var end = min(idx + 20, utf16.count)
            if end < utf16.count, utf16[end - 1] >= 0xD800 && utf16[end - 1] <= 0xDBFF {
                end -= 1
            }
            if end <= idx {
                end = min(idx + 2, utf16.count)
            }
            var chunk = Array(utf16[idx..<end])
            if let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
               let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) {
                down.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
                up.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
                down.flags = textFlags
                up.flags = textFlags
                down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
                up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
                if let pid = targetPid, pid > 0 {
                    down.postToPid(pid)
                    up.postToPid(pid)
                } else {
                    down.post(tap: .cghidEventTap)
                    up.post(tap: .cghidEventTap)
                }
            }
            idx = end
        }
    }

    func releaseHeldButtons() {
        lock.lock()
        defer { lock.unlock() }
        let source = CGEventSource(stateID: .hidSystemState)
        StageInput.shared.endActiveScroll(source: source)
        guard hasHeldInputLocked() else { return }
        let prevModifierFlags = activeModifierFlagsLocked()
        heldMouseModifiers = []
        heldKeyModifiers.removeAll()
        let pt = CGEvent(source: nil)?.location ?? .zero
        let buttons = heldButtons
        heldButtons.removeAll()
        for btnName in buttons {
            let (btn, _, upType, _) = buttonTypes(btnName)
            postMouseEvent(source: source, type: upType, point: pt, button: btn, clickState: 1, flags: [])
        }
        let keys = heldKeys
        heldKeys.removeAll()
        for code in keys where orbisModifierFlag(forKeyCode: code) == nil {
            if let kev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) {
                kev.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
                kev.flags = []
                kev.post(tap: .cghidEventTap)
            }
        }
        orbisPostModifierFlagsTransition(source: source, from: prevModifierFlags, to: [])
        lastInjectedAtMs = monotonicMillis()
    }
}

private func mapMacVirtualKey(_ rawKey: String) -> (code: CGKeyCode, needsShift: Bool)? {
    if rawKey == " " {
        return (49, false)
    }
    if rawKey.count == 1, let ch = rawKey.first {
        if ch >= "A" && ch <= "Z" {
            if let base = mapMacVirtualKey(rawKey.lowercased()) {
                return (base.code, true)
            }
        }
        switch ch {
        case "a": return (0, false)
        case "s": return (1, false)
        case "d": return (2, false)
        case "f": return (3, false)
        case "h": return (4, false)
        case "g": return (5, false)
        case "z": return (6, false)
        case "x": return (7, false)
        case "c": return (8, false)
        case "v": return (9, false)
        case "b": return (11, false)
        case "q": return (12, false)
        case "w": return (13, false)
        case "e": return (14, false)
        case "r": return (15, false)
        case "y": return (16, false)
        case "t": return (17, false)
        case "1": return (18, false)
        case "!": return (18, true)
        case "2": return (19, false)
        case "@": return (19, true)
        case "3": return (20, false)
        case "#": return (20, true)
        case "4": return (21, false)
        case "$": return (21, true)
        case "6": return (22, false)
        case "^": return (22, true)
        case "5": return (23, false)
        case "%": return (23, true)
        case "=": return (24, false)
        case "+": return (24, true)
        case "9": return (25, false)
        case "(": return (25, true)
        case "7": return (26, false)
        case "&": return (26, true)
        case "-": return (27, false)
        case "_": return (27, true)
        case "8": return (28, false)
        case "*": return (28, true)
        case "0": return (29, false)
        case ")": return (29, true)
        case "]": return (30, false)
        case "}": return (30, true)
        case "o": return (31, false)
        case "u": return (32, false)
        case "[": return (33, false)
        case "{": return (33, true)
        case "i": return (34, false)
        case "p": return (35, false)
        case "l": return (37, false)
        case "j": return (38, false)
        case "'": return (39, false)
        case "\"": return (39, true)
        case "k": return (40, false)
        case ";": return (41, false)
        case ":": return (41, true)
        case "\\": return (42, false)
        case "|": return (42, true)
        case ",": return (43, false)
        case "<": return (43, true)
        case "/": return (44, false)
        case "?": return (44, true)
        case "n": return (45, false)
        case "m": return (46, false)
        case ".": return (47, false)
        case ">": return (47, true)
        case "`": return (50, false)
        case "~": return (50, true)
        default: break
        }
    }

    switch rawKey.lowercased() {
    case "enter", "return": return (36, false)
    case "escape", "esc": return (53, false)
    case "tab": return (48, false)
    case "backspace": return (51, false)
    case "delete", "forwarddelete", "del": return (117, false)
    case "space", "spacebar": return (49, false)
    case "arrowup", "up": return (126, false)
    case "arrowdown", "down": return (125, false)
    case "arrowleft", "left": return (123, false)
    case "arrowright", "right": return (124, false)
    case "home": return (115, false)
    case "end": return (119, false)
    case "pageup", "pgup": return (116, false)
    case "pagedown", "pgdn": return (121, false)
    case "insert", "ins": return (114, false)
    case "capslock": return (57, false)
    case "shift", "shiftleft": return (56, false)
    case "shiftright": return (60, false)
    case "ctrl", "control", "controlleft": return (59, false)
    case "controlright": return (62, false)
    case "alt", "option", "altleft": return (58, false)
    case "altright": return (61, false)
    case "meta", "cmd", "command", "super", "win", "metaleft": return (55, false)
    case "metaright": return (54, false)
    case "f1": return (122, false)
    case "f2": return (120, false)
    case "f3": return (99, false)
    case "f4": return (118, false)
    case "f5": return (96, false)
    case "f6": return (97, false)
    case "f7": return (98, false)
    case "f8": return (100, false)
    case "f9": return (101, false)
    case "f10": return (109, false)
    case "f11": return (103, false)
    case "f12": return (111, false)
    case "f13", "printscreen", "prtsc": return (105, false)
    case "f14", "scrolllock": return (107, false)
    case "f15", "pause": return (113, false)
    case "f16": return (106, false)
    case "f17": return (64, false)
    case "f18": return (79, false)
    case "f19": return (80, false)
    case "f20": return (90, false)
    case "numpad0": return (82, false)
    case "numpad1": return (83, false)
    case "numpad2": return (84, false)
    case "numpad3": return (85, false)
    case "numpad4": return (86, false)
    case "numpad5": return (87, false)
    case "numpad6": return (88, false)
    case "numpad7": return (89, false)
    case "numpad8": return (91, false)
    case "numpad9": return (92, false)
    case "numpaddecimal", "decimal": return (65, false)
    case "numpadmultiply", "multiply": return (67, false)
    case "numpadadd", "add": return (69, false)
    case "numlock", "numpadclear": return (71, false)
    case "numpaddivide", "divide": return (75, false)
    case "numpadenter": return (76, false)
    case "numpadsubtract", "subtract": return (78, false)
    case "numpadequals": return (81, false)
    case "volumeup", "volume_up": return (72, false)
    case "volumedown", "volume_down": return (73, false)
    case "volumemute", "volume_mute", "mute": return (74, false)
    default: return nil
    }
}

// MARK: - Window Management, Accessibility Tree & Skydive Overlay Annotations

func axCopyString(_ elem: AXUIElement, _ attr: String) -> String? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(elem, attr as CFString, &ref) == .success, let val = ref else {
        return nil
    }
    if let s = val as? String { return s }
    if let n = val as? NSNumber { return n.stringValue }
    return nil
}

func axCopyBool(_ elem: AXUIElement, _ attr: String) -> Bool? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(elem, attr as CFString, &ref) == .success, let val = ref else {
        return nil
    }
    if let b = val as? Bool { return b }
    if let n = val as? NSNumber { return n.boolValue }
    return nil
}

func axCopyBounds(_ elem: AXUIElement) -> CGRect? {
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(elem, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(elem, kAXSizeAttribute as CFString, &sizeRef) == .success,
          let pVal = posRef,
          let sVal = sizeRef,
          CFGetTypeID(pVal) == AXValueGetTypeID(),
          CFGetTypeID(sVal) == AXValueGetTypeID() else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(pVal as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sVal as! AXValue, .cgSize, &sz) else {
        return nil
    }
    return CGRect(origin: pt, size: sz)
}

func axCopyChildren(_ elem: AXUIElement, _ attr: String = kAXChildrenAttribute as String) -> [AXUIElement] {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(elem, attr as CFString, &ref) == .success,
          let arr = ref as? [AXUIElement] else {
        return []
    }
    return arr
}

func findDisplayIdForBounds(_ rect: CGRect, displays: [DisplayInfo]) -> String? {
    let cx = rect.midX
    let cy = rect.midY
    for d in displays {
        let dr = CGRect(x: d.originX, y: d.originY, width: d.width, height: d.height)
        if dr.contains(CGPoint(x: cx, y: cy)) {
            return d.id
        }
    }
    return displays.first?.id
}

private func listMacWindows(includeMinimized: Bool) -> [[String: Any]] {
    let displays = enumerateDisplays()
    let appsMap: [pid_t: (name: String, bundleId: String, frontmost: Bool)] = runOnMainSync {
        let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
        var m: [pid_t: (String, String, Bool)] = [:]
        for app in NSWorkspace.shared.runningApplications {
            let name = app.localizedName ?? ""
            let bid = app.bundleIdentifier ?? ""
            m[app.processIdentifier] = (name, bid, app.processIdentifier == frontPid)
        }
        return m
    }

    let opts: CGWindowListOption = includeMinimized
        ? [.excludeDesktopElements]
        : [.optionOnScreenOnly, .excludeDesktopElements]
    guard let infoList = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
        return []
    }

    var out: [[String: Any]] = []
    var seenIds = Set<Int>()
    for entry in infoList {
        let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
        guard layer == 0 else { continue }
        let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
        guard alpha > 0.01 else { continue }
        let pid = pid_t((entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0)
        guard pid > 0, pid != getpid() else { continue }
        let winNum = (entry[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
        guard winNum > 0, !seenIds.contains(winNum) else { continue }

        var rect = CGRect.zero
        if let bDict = entry[kCGWindowBounds as String] as? NSDictionary {
            CGRectMakeWithDictionaryRepresentation(bDict as CFDictionary, &rect)
        }
        guard rect.width >= 32, rect.height >= 24 else { continue }

        seenIds.insert(winNum)
        let appMeta = appsMap[pid]
        let ownerName = (entry[kCGWindowOwnerName as String] as? String) ?? appMeta?.name ?? ""
        let rawTitle = (entry[kCGWindowName as String] as? String) ?? ""
        let isOnscreen = (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? true
        let isFocused = (appMeta?.frontmost ?? false) && !out.contains(where: { ($0["isFocused"] as? Bool) == true })
        var item: [String: Any] = [
            "windowId": String(winNum),
            "pid": Int(pid),
            "appName": ownerName,
            "title": rawTitle,
            "bounds": [
                "x": Int(rect.origin.x.rounded()),
                "y": Int(rect.origin.y.rounded()),
                "width": Int(rect.size.width.rounded()),
                "height": Int(rect.size.height.rounded()),
            ],
            "isFocused": isFocused,
            "isMinimized": !isOnscreen,
            "layer": layer,
        ]
        if let bid = appMeta?.bundleId, !bid.isEmpty {
            item["bundleId"] = bid
        }
        if let did = findDisplayIdForBounds(rect, displays: displays) {
            item["displayId"] = did
        }
        out.append(item)
        if out.count >= 128 { break }
    }
    return out
}

private func getFrontmostWindowSummary() -> [String: Any]? {
    let windows = listMacWindows(includeMinimized: false)
    guard var front = windows.first(where: { ($0["isFocused"] as? Bool) == true }) ?? windows.first else {
        return nil
    }
    front["isSecureFieldFocused"] = isFocusedElementSecurePasswordField()
    return front
}

private func matchTargetWindow(_ params: [String: Any], windows: [[String: Any]]) -> [String: Any]? {
    let reqWinId = (params["windowId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        ?? (params["windowId"] as? NSNumber)?.stringValue
    let reqPid = (params["pid"] as? NSNumber)?.intValue
    let reqApp = (params["appName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let reqTitle = (params["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

    if let wid = reqWinId, !wid.isEmpty,
       let exact = windows.first(where: { ($0["windowId"] as? String) == wid }) {
        return exact
    }
    for w in windows {
        if let pid = reqPid, pid > 0, (w["pid"] as? Int) != pid { continue }
        if let app = reqApp, !app.isEmpty {
            let name = ((w["appName"] as? String) ?? "").lowercased()
            let bid = ((w["bundleId"] as? String) ?? "").lowercased()
            if !name.contains(app) && !bid.contains(app) { continue }
        }
        if let title = reqTitle, !title.isEmpty {
            let wt = ((w["title"] as? String) ?? "").lowercased()
            let an = ((w["appName"] as? String) ?? "").lowercased()
            if !wt.contains(title) && !an.contains(title) { continue }
        }
        if (reqPid ?? 0) > 0 || !(reqApp ?? "").isEmpty || !(reqTitle ?? "").isEmpty {
            return w
        }
    }
    return nil
}

private func resolveAxWindowForTarget(_ targetWin: [String: Any]) -> AXUIElement? {
    guard AXIsProcessTrusted(), let pid = targetWin["pid"] as? Int, pid > 0 else {
        return nil
    }
    let appAx = AXUIElementCreateApplication(pid_t(pid))
    let axWindows = axCopyChildren(appAx, kAXWindowsAttribute as String)
    guard !axWindows.isEmpty else { return nil }

    let targetTitle = (targetWin["title"] as? String) ?? ""
    let b = targetWin["bounds"] as? [String: Any]
    let tx = Double((b?["x"] as? Int) ?? 0)
    let ty = Double((b?["y"] as? Int) ?? 0)

    if !targetTitle.isEmpty {
        if let byTitle = axWindows.first(where: { (axCopyString($0, kAXTitleAttribute as String) ?? "") == targetTitle }) {
            return byTitle
        }
    }
    var best: AXUIElement? = nil
    var bestDist = Double.greatestFiniteMagnitude
    for cand in axWindows {
        if let rect = axCopyBounds(cand) {
            let dist = abs(Double(rect.origin.x) - tx) + abs(Double(rect.origin.y) - ty)
            if dist < bestDist {
                bestDist = dist
                best = cand
            }
        }
    }
    return best ?? axWindows.first
}

private func handleMacWindowsCommand(params: [String: Any]) -> Result<[String: Any], HelperError> {
    let action = ((params["action"] as? String) ?? "list").lowercased()
    if action == "list" {
        let incMin = (params["includeMinimized"] as? Bool) ?? false
        return .success(["windows": listMacWindows(includeMinimized: incMin)])
    }
    if action == "open_url" {
        guard let rawUrl = (params["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              let url = URL(string: rawUrl),
              let scheme = url.scheme?.lowercased(),
              (scheme == "http" || scheme == "https") else {
            return .failure(HelperError(code: "invalid_http_url"))
        }
        let opened: Bool = runOnMainSync {
            NSWorkspace.shared.open(url)
        }
        guard opened else { return .failure(HelperError(code: "open_url_failed")) }
        return .success(["ok": true, "action": "open_url", "url": rawUrl])
    }
    if action == "launch_app" {
        guard let appSpec = (params["app"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !appSpec.isEmpty else {
            return .failure(HelperError(code: "invalid_app_target"))
        }
        let launchInBackground = (params["background"] as? Bool) ?? false
        var appUrl: URL? = nil
        if appSpec.hasPrefix("/") {
            appUrl = URL(fileURLWithPath: appSpec)
        } else if let byBundle = runOnMainSync({ NSWorkspace.shared.urlForApplication(withBundleIdentifier: appSpec) }) {
            appUrl = byBundle
        } else {
            let candidates = [
                "/Applications/\(appSpec).app",
                "/System/Applications/\(appSpec).app",
                "/System/Applications/Utilities/\(appSpec).app",
                "\(NSHomeDirectory())/Applications/\(appSpec).app",
            ]
            for c in candidates where FileManager.default.fileExists(atPath: c) {
                appUrl = URL(fileURLWithPath: c)
                break
            }
        }
        guard let targetUrl = appUrl else {
            return .failure(HelperError(code: "app_not_found"))
        }
        if launchInBackground {
            let cfg = NSWorkspace.OpenConfiguration()
            cfg.activates = false
            final class OpenBox: @unchecked Sendable {
                var ok = false
            }
            let box = OpenBox()
            let sem = DispatchSemaphore(value: 0)
            NSWorkspace.shared.openApplication(at: targetUrl, configuration: cfg) { app, err in
                box.ok = (err == nil && app != nil)
                sem.signal()
            }
            _ = sem.wait(timeout: .now() + 5.0)
            guard box.ok else {
                return .failure(HelperError(code: "launch_app_failed"))
            }
            return .success(["ok": true, "action": "launch_app", "app": targetUrl.path, "background": true])
        }
        let ok: Bool = runOnMainSync {
            NSWorkspace.shared.open(targetUrl)
        }
        guard ok else {
            return .failure(HelperError(code: "launch_app_failed"))
        }
        return .success(["ok": true, "action": "launch_app", "app": targetUrl.path])
    }

    let windows = listMacWindows(includeMinimized: true)
    guard let target = matchTargetWindow(params, windows: windows),
          let pid = target["pid"] as? Int else {
        return .failure(HelperError(code: "window_not_found"))
    }

    switch action {
    case "activate":
        _ = runOnMainSync {
            NSRunningApplication(processIdentifier: pid_t(pid))?.activate(options: [.activateIgnoringOtherApps])
        }
        if let axWin = resolveAxWindowForTarget(target) {
            if axCopyBool(axWin, kAXMinimizedAttribute as String) == true {
                AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
            }
            AXUIElementSetAttributeValue(axWin, kAXMainAttribute as CFString, kCFBooleanTrue)
            AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
        }
        return .success(["ok": true, "action": "activate", "window": target])
    case "minimize":
        guard let axWin = resolveAxWindowForTarget(target) else {
            return .failure(HelperError(code: "accessibility_denied"))
        }
        let err = AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
        guard err == .success else { return .failure(HelperError(code: "window_action_failed")) }
        return .success(["ok": true, "action": "minimize", "window": target])
    case "restore":
        guard let axWin = resolveAxWindowForTarget(target) else {
            return .failure(HelperError(code: "accessibility_denied"))
        }
        _ = AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        _ = runOnMainSync {
            NSRunningApplication(processIdentifier: pid_t(pid))?.activate(options: [.activateIgnoringOtherApps])
        }
        AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
        return .success(["ok": true, "action": "restore", "window": target])
    case "close":
        guard let axWin = resolveAxWindowForTarget(target) else {
            return .failure(HelperError(code: "accessibility_denied"))
        }
        var closeBtnRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(axWin, kAXCloseButtonAttribute as CFString, &closeBtnRef) == .success,
              let btnObj = closeBtnRef else {
            return .failure(HelperError(code: "close_button_unavailable"))
        }
        let btn = btnObj as! AXUIElement
        guard AXUIElementPerformAction(btn, kAXPressAction as CFString) == .success else {
            return .failure(HelperError(code: "window_action_failed"))
        }
        return .success(["ok": true, "action": "close", "window": target])
    case "move_resize":
        guard let axWin = resolveAxWindowForTarget(target),
              let b = params["bounds"] as? [String: Any] else {
            return .failure(HelperError(code: "invalid_bounds_or_accessibility_denied"))
        }
        let curBounds = axCopyBounds(axWin) ?? .zero
        var pt = CGPoint(
            x: (b["x"] as? NSNumber)?.doubleValue ?? Double(curBounds.origin.x),
            y: (b["y"] as? NSNumber)?.doubleValue ?? Double(curBounds.origin.y)
        )
        var sz = CGSize(
            width: max(64.0, (b["width"] as? NSNumber)?.doubleValue ?? Double(curBounds.size.width)),
            height: max(48.0, (b["height"] as? NSNumber)?.doubleValue ?? Double(curBounds.size.height))
        )
        if let posVal = AXValueCreate(.cgPoint, &pt) {
            AXUIElementSetAttributeValue(axWin, kAXPositionAttribute as CFString, posVal)
        }
        if let sizeVal = AXValueCreate(.cgSize, &sz) {
            AXUIElementSetAttributeValue(axWin, kAXSizeAttribute as CFString, sizeVal)
        }
        return .success([
            "ok": true,
            "action": "move_resize",
            "window": target,
            "appliedBounds": [
                "x": Int(pt.x.rounded()),
                "y": Int(pt.y.rounded()),
                "width": Int(sz.width.rounded()),
                "height": Int(sz.height.rounded()),
            ],
        ])
    default:
        return .failure(HelperError(code: "unsupported_window_action"))
    }
}

private func resolveAxElementByPath(root: AXUIElement, path: String) -> AXUIElement? {
    let parts = path.split(separator: ".").compactMap { Int($0) }
    var current = root
    for idx in parts {
        let children = axCopyChildren(current)
        guard idx >= 0, idx < children.count else { return nil }
        current = children[idx]
    }
    return current
}

private func handleMacInspectCommand(params: [String: Any]) -> Result<[String: Any], HelperError> {
    guard AXIsProcessTrusted() else {
        return .failure(HelperError(code: "accessibility_denied"))
    }
    let action = ((params["action"] as? String) ?? "tree").lowercased()
    let windows = listMacWindows(includeMinimized: true)
    let hasSelector = params["windowId"] != nil || params["pid"] != nil || params["appName"] != nil || params["title"] != nil
    guard let targetWin = hasSelector
        ? matchTargetWindow(params, windows: windows)
        : (windows.first(where: { ($0["isFocused"] as? Bool) == true }) ?? windows.first),
          let pid = targetWin["pid"] as? Int, pid > 0 else {
        return .failure(HelperError(code: "window_not_found"))
    }

    let appAx = AXUIElementCreateApplication(pid_t(pid))
    // Unlock Electron / Chromium accessibility trees on demand (munim-computer-use technique)
    AXUIElementSetAttributeValue(appAx, "AXManualAccessibility" as CFString, kCFBooleanTrue)

    let rootWindowAx = resolveAxWindowForTarget(targetWin) ?? appAx

    if action == "tree" {
        let maxDepth = max(1, min(16, (params["maxDepth"] as? NSNumber)?.intValue ?? 8))
        let maxNodes = max(1, min(250, (params["maxNodes"] as? NSNumber)?.intValue ?? 120))
        let query = ((params["query"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        // Dialog-first scoping: if a modal AXSheet or AXDialog is active, scope traversal to it
        let topChildren = axCopyChildren(rootWindowAx)
        var startRoot = rootWindowAx
        var startPathPrefix = ""
        var dialogScoped = false
        for (i, child) in topChildren.enumerated() {
            let role = axCopyString(child, kAXRoleAttribute as String) ?? ""
            let subrole = axCopyString(child, kAXSubroleAttribute as String) ?? ""
            if role == "AXSheet" || subrole == "AXDialog" || subrole == "AXSystemDialog" {
                startRoot = child
                startPathPrefix = String(i)
                dialogScoped = true
                break
            }
        }

        var nodes: [[String: Any]] = []
        var truncated = false

        func visit(_ elem: AXUIElement, path: String, depth: Int) {
            if nodes.count >= maxNodes {
                truncated = true
                return
            }
            let role = axCopyString(elem, kAXRoleAttribute as String) ?? "AXUnknown"
            let subrole = axCopyString(elem, kAXSubroleAttribute as String) ?? ""
            let secure = (role == "AXSecureTextField" || subrole == "AXSecureTextField")
            let title = axCopyString(elem, kAXTitleAttribute as String)
                ?? axCopyString(elem, kAXDescriptionAttribute as String)
                ?? ""
            let desc = axCopyString(elem, kAXHelpAttribute as String) ?? ""
            let rawVal = secure ? "[REDACTED_SECURE]" : (axCopyString(elem, kAXValueAttribute as String) ?? "")
            let val = rawVal.count > 240 ? String(rawVal.prefix(240)) + "…" : rawVal
            let enabled = axCopyBool(elem, kAXEnabledAttribute as String) ?? true
            let focused = axCopyBool(elem, kAXFocusedAttribute as String) ?? false
            let bounds = axCopyBounds(elem)

            var actionNamesRef: CFArray?
            var actions: [String] = []
            if AXUIElementCopyActionNames(elem, &actionNamesRef) == .success,
               let arr = actionNamesRef as? [String] {
                actions = arr
            }

            let isMeaningful = !title.isEmpty || !val.isEmpty || !actions.isEmpty || focused || secure
            let matchesQuery: Bool = {
                if query.isEmpty { return true }
                return role.lowercased().contains(query) ||
                    title.lowercased().contains(query) ||
                    val.lowercased().contains(query) ||
                    desc.lowercased().contains(query)
            }()

            if !path.isEmpty && isMeaningful && matchesQuery {
                var dict: [String: Any] = [
                    "path": path,
                    "depth": depth,
                    "role": role,
                    "title": title,
                    "enabled": enabled,
                    "focused": focused,
                ]
                if !subrole.isEmpty { dict["subrole"] = subrole }
                if !desc.isEmpty { dict["description"] = desc }
                if !val.isEmpty { dict["value"] = val }
                if secure { dict["isSecure"] = true }
                if !actions.isEmpty { dict["actions"] = Array(actions.prefix(8)) }
                if let r = bounds, r.width > 0, r.height > 0 {
                    dict["bounds"] = [
                        "x": Int(r.origin.x.rounded()),
                        "y": Int(r.origin.y.rounded()),
                        "width": Int(r.size.width.rounded()),
                        "height": Int(r.size.height.rounded()),
                    ]
                }
                nodes.append(dict)
            }

            guard depth < maxDepth else { return }
            let children = axCopyChildren(elem)
            for (idx, child) in children.prefix(96).enumerated() {
                if nodes.count >= maxNodes {
                    truncated = true
                    return
                }
                let childPath = path.isEmpty ? String(idx) : "\(path).\(idx)"
                visit(child, path: childPath, depth: depth + 1)
            }
        }

        visit(startRoot, path: startPathPrefix, depth: 0)
        return .success([
            "window": targetWin,
            "dialogScoped": dialogScoped,
            "truncated": truncated,
            "nodes": nodes,
        ])
    }

    guard let path = (params["elementPath"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          !path.isEmpty,
          let elem = resolveAxElementByPath(root: rootWindowAx, path: path) else {
        return .failure(HelperError(code: "element_not_found"))
    }

    let currentRole = axCopyString(elem, kAXRoleAttribute as String) ?? ""
    let currentTitle = axCopyString(elem, kAXTitleAttribute as String)
        ?? axCopyString(elem, kAXDescriptionAttribute as String)
        ?? ""
    if let expRole = params["expectedRole"] as? String, !expRole.isEmpty, expRole != currentRole {
        return .failure(HelperError(code: "element_stale_mismatch"))
    }
    if let expTitle = params["expectedTitle"] as? String, !expTitle.isEmpty, expTitle != currentTitle {
        return .failure(HelperError(code: "element_stale_mismatch"))
    }

    switch action {
    case "press":
        var err = AXUIElementPerformAction(elem, kAXPressAction as CFString)
        if err != .success {
            err = AXUIElementPerformAction(elem, kAXConfirmAction as CFString)
        }
        guard err == .success else { return .failure(HelperError(code: "element_action_failed")) }
        return .success(["ok": true, "action": "press", "path": path, "role": currentRole, "title": currentTitle])
    case "focus":
        let isBackground = (params["background"] as? Bool) ?? false
        if !isBackground {
            _ = runOnMainSync {
                NSRunningApplication(processIdentifier: pid_t(pid))?.activate(options: [.activateIgnoringOtherApps])
            }
        }
        let err = AXUIElementSetAttributeValue(elem, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        guard err == .success else { return .failure(HelperError(code: "element_action_failed")) }
        return .success(["ok": true, "action": "focus", "path": path, "role": currentRole, "title": currentTitle])
    case "set_value":
        if isAxElementSecure(elem) {
            return .failure(HelperError(code: "secure_field_refused"))
        }
        let val = (params["value"] as? String) ?? ""
        _ = AXUIElementSetAttributeValue(elem, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        let err = AXUIElementSetAttributeValue(elem, kAXValueAttribute as CFString, val as CFTypeRef)
        guard err == .success else { return .failure(HelperError(code: "element_action_failed")) }
        return .success(["ok": true, "action": "set_value", "path": path, "role": currentRole, "title": currentTitle])
    default:
        return .failure(HelperError(code: "unsupported_inspect_action"))
    }
}

private struct OverlayShapeItem {
    let kind: String // circle | box | arrow | label
    let x: CGFloat
    let y: CGFloat
    let width: CGFloat
    let height: CGFloat
    let radius: CGFloat
    let toX: CGFloat
    let toY: CGFloat
    let color: NSColor
    let label: String
}

private func parseOverlayColor(_ raw: String?) -> NSColor {
    switch (raw ?? "blue").lowercased() {
    case "red": return NSColor(calibratedRed: 0.94, green: 0.27, blue: 0.27, alpha: 1.0)
    case "green": return NSColor(calibratedRed: 0.13, green: 0.77, blue: 0.37, alpha: 1.0)
    case "amber", "yellow", "orange": return NSColor(calibratedRed: 0.96, green: 0.62, blue: 0.04, alpha: 1.0)
    case "purple", "violet": return NSColor(calibratedRed: 0.55, green: 0.36, blue: 0.96, alpha: 1.0)
    case "white": return NSColor(calibratedWhite: 0.98, alpha: 1.0)
    default: return NSColor(calibratedRed: 0.21, green: 0.45, blue: 0.96, alpha: 1.0)
    }
}

private final class SkydiveOverlayView: NSView {
    var shapes: [OverlayShapeItem] = []

    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        dirtyRect.fill()
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.saveGState()
        defer { ctx.restoreGState() }

        for s in shapes {
            let strokeColor = s.color
            let fillColor = s.color.withAlphaComponent(0.14)
            var badgeOrigin = CGPoint(x: s.x, y: s.y)

            switch s.kind {
            case "circle":
                let r = max(8.0, s.radius)
                let rect = CGRect(x: s.x - r, y: s.y - r, width: r * 2.0, height: r * 2.0)
                let path = NSBezierPath(ovalIn: rect)
                fillColor.setFill()
                path.fill()
                NSColor.white.withAlphaComponent(0.9).setStroke()
                path.lineWidth = 5.0
                path.stroke()
                strokeColor.setStroke()
                path.lineWidth = 3.0
                path.stroke()
                let dot = NSBezierPath(ovalIn: CGRect(x: s.x - 4.0, y: s.y - 4.0, width: 8.0, height: 8.0))
                strokeColor.setFill()
                dot.fill()
                badgeOrigin = CGPoint(x: s.x + r + 8.0, y: s.y - 12.0)
            case "box":
                let rect = CGRect(x: s.x, y: s.y, width: max(8.0, s.width), height: max(8.0, s.height))
                let path = NSBezierPath(roundedRect: rect, xRadius: 8.0, yRadius: 8.0)
                fillColor.setFill()
                path.fill()
                NSColor.white.withAlphaComponent(0.9).setStroke()
                path.lineWidth = 4.5
                path.stroke()
                strokeColor.setStroke()
                path.lineWidth = 2.75
                path.stroke()
                badgeOrigin = CGPoint(x: rect.minX, y: max(4.0, rect.minY - 28.0))
            case "arrow":
                let from = CGPoint(x: s.x, y: s.y)
                let to = CGPoint(x: s.toX, y: s.toY)
                let angle = atan2(to.y - from.y, to.x - from.x)
                let headLen: CGFloat = 16.0
                let headAngle: CGFloat = .pi / 6.0
                let p1 = CGPoint(x: to.x - headLen * cos(angle - headAngle), y: to.y - headLen * sin(angle - headAngle))
                let p2 = CGPoint(x: to.x - headLen * cos(angle + headAngle), y: to.y - headLen * sin(angle + headAngle))

                let line = NSBezierPath()
                line.lineCapStyle = .round
                line.lineJoinStyle = .round
                line.move(to: from)
                line.line(to: to)
                line.move(to: p1)
                line.line(to: to)
                line.line(to: p2)

                NSColor.white.withAlphaComponent(0.92).setStroke()
                line.lineWidth = 5.5
                line.stroke()
                strokeColor.setStroke()
                line.lineWidth = 3.25
                line.stroke()
                badgeOrigin = CGPoint(x: from.x + 8.0, y: max(4.0, from.y - 26.0))
            default: // label
                badgeOrigin = CGPoint(x: s.x, y: s.y)
            }

            if !s.label.isEmpty {
                let attrs: [NSAttributedString.Key: Any] = [
                    .font: NSFont.systemFont(ofSize: 13.0, weight: .semibold),
                    .foregroundColor: NSColor.white,
                ]
                let nsStr = s.label as NSString
                let textSize = nsStr.size(withAttributes: attrs)
                let padX: CGFloat = 9.0
                let padY: CGFloat = 4.0
                let pillW = textSize.width + padX * 2.0
                let pillH = textSize.height + padY * 2.0
                let clampedX = max(4.0, min(bounds.width - pillW - 4.0, badgeOrigin.x))
                let clampedY = max(4.0, min(bounds.height - pillH - 4.0, badgeOrigin.y))
                let pillRect = CGRect(x: clampedX, y: clampedY, width: pillW, height: pillH)
                let pill = NSBezierPath(roundedRect: pillRect, xRadius: 7.0, yRadius: 7.0)
                strokeColor.withAlphaComponent(0.94).setFill()
                pill.fill()
                NSColor.white.withAlphaComponent(0.85).setStroke()
                pill.lineWidth = 1.25
                pill.stroke()
                nsStr.draw(at: CGPoint(x: clampedX + padX, y: clampedY + padY), withAttributes: attrs)
            }
        }
    }
}

private final class MacOverlayAnnotationController: @unchecked Sendable {
    private var windowsByDisplayId: [String: (window: NSWindow, view: SkydiveOverlayView)] = [:]
    private var clearGeneration: UInt64 = 0

    func update(display: DisplayInfo, rawShapes: [[String: Any]], clear: Bool, ttlMs: Int) -> [String: Any] {
        return runOnMainSync {
            if clear || rawShapes.isEmpty {
                clearAllMainThread()
                return [
                    "ok": true,
                    "displayId": display.id,
                    "shapesCount": 0,
                    "cleared": true,
                    "ttlMs": 0,
                    "captureExcluded": true,
                ]
            }

            let primaryH = NSScreen.screens.first?.frame.height ?? CGFloat(display.height)
            // Convert CoreGraphics top-left display bounds to AppKit bottom-left screen coordinates
            let appKitOriginY = primaryH - CGFloat(display.originY + display.height)
            let winFrame = NSRect(
                x: CGFloat(display.originX),
                y: appKitOriginY,
                width: CGFloat(display.width),
                height: CGFloat(display.height)
            )

            let pair: (window: NSWindow, view: SkydiveOverlayView)
            if let existing = windowsByDisplayId[display.id] {
                existing.window.setFrame(winFrame, display: true)
                pair = existing
            } else {
                let win = NSWindow(
                    contentRect: winFrame,
                    styleMask: .borderless,
                    backing: .buffered,
                    defer: false
                )
                win.isOpaque = false
                win.backgroundColor = .clear
                win.hasShadow = false
                win.ignoresMouseEvents = true
                win.level = .screenSaver
                win.sharingType = .none // Exclude overlay from ScreenCaptureKit & CGDisplayCreateImage!
                win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
                let view = SkydiveOverlayView(frame: NSRect(x: 0, y: 0, width: winFrame.width, height: winFrame.height))
                view.autoresizingMask = [.width, .height]
                win.contentView = view
                pair = (win, view)
                windowsByDisplayId[display.id] = pair
            }

            var parsedShapes: [OverlayShapeItem] = []
            for item in rawShapes.prefix(24) {
                let kind = ((item["kind"] as? String) ?? "circle").lowercased()
                let x = CGFloat((item["x"] as? NSNumber)?.doubleValue ?? 0.0)
                let y = CGFloat((item["y"] as? NSNumber)?.doubleValue ?? 0.0)
                let w = CGFloat((item["width"] as? NSNumber)?.doubleValue ?? 80.0)
                let h = CGFloat((item["height"] as? NSNumber)?.doubleValue ?? 40.0)
                let r = CGFloat((item["radius"] as? NSNumber)?.doubleValue ?? 28.0)
                let toX = CGFloat((item["toX"] as? NSNumber)?.doubleValue ?? Double(x + 48.0))
                let toY = CGFloat((item["toY"] as? NSNumber)?.doubleValue ?? Double(y + 48.0))
                let color = parseOverlayColor(item["color"] as? String)
                let label = String(((item["label"] as? String) ?? "").prefix(120))
                parsedShapes.append(OverlayShapeItem(
                    kind: kind,
                    x: x,
                    y: y,
                    width: w,
                    height: h,
                    radius: r,
                    toX: toX,
                    toY: toY,
                    color: color,
                    label: label
                ))
            }

            pair.view.shapes = parsedShapes
            pair.view.needsDisplay = true
            pair.window.orderFrontRegardless()

            let clampedTtl = max(250, min(30_000, ttlMs))
            clearGeneration &+= 1
            let expectedGen = clearGeneration
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(clampedTtl)) { [weak self] in
                guard let self = self, self.clearGeneration == expectedGen else { return }
                self.clearAllMainThread()
            }

            return [
                "ok": true,
                "displayId": display.id,
                "shapesCount": parsedShapes.count,
                "cleared": false,
                "ttlMs": clampedTtl,
                "captureExcluded": true,
            ]
        }
    }

    func clearAll() {
        runOnMainSync {
            clearAllMainThread()
        }
    }

    private func clearAllMainThread() {
        clearGeneration &+= 1
        for (_, pair) in windowsByDisplayId {
            pair.view.shapes = []
            pair.view.needsDisplay = true
            pair.window.orderOut(nil)
        }
    }
}

// MARK: - Self-Test Hardware VideoToolbox Encode Mode (--self-test-encode)

private func synthesizeTestPixelBuffer(width: Int, height: Int, variant: Int) -> CVPixelBuffer? {
    guard let pb = createBgraPixelBuffer(width: width, height: height) else { return nil }
    CVPixelBufferLockBaseAddress(pb, [])
    defer { CVPixelBufferUnlockBaseAddress(pb, []) }
    guard let base = CVPixelBufferGetBaseAddress(pb) else { return nil }
    let bpr = CVPixelBufferGetBytesPerRow(pb)
    let ptr = base.assumingMemoryBound(to: UInt8.self)
    let boxX = 80 + variant * 140
    let boxY = 60 + variant * 70

    for y in 0..<height {
        let row = ptr.advanced(by: y * bpr)
        for x in 0..<width {
            let off = x * 4
            let inside = (x >= boxX && x < boxX + 160 && y >= boxY && y < boxY + 120)
            row[off + 0] = inside ? 0x20 : UInt8((x + variant * 37) & 0xFF) // B
            row[off + 1] = inside ? 0xE0 : UInt8((y + variant * 19) & 0xFF) // G
            row[off + 2] = inside ? 0xF0 : UInt8(((x ^ y) + variant * 53) & 0xFF) // R
            row[off + 3] = 0xFF // A
        }
    }
    return pb
}

private func runSelfTestEncode() -> Int32 {
    let w = 640
    let h = 360
    guard let pb0 = synthesizeTestPixelBuffer(width: w, height: h, variant: 0),
          let pb1 = synthesizeTestPixelBuffer(width: w, height: h, variant: 1) else {
        fputs("Failed to synthesize CVPixelBuffer\n", stderr)
        return 1
    }

    var emitted: [EncodedH264Frame] = []
    guard let encoder = H264AnnexBEncoder(width: w, height: h, bitrateKbps: 1200, maxFps: 24, onFrame: { frame in
        emitted.append(frame)
    }) else {
        fputs("Failed to initialize VideoToolbox H264AnnexBEncoder\n", stderr)
        return 2
    }

    guard encoder.encode(pixelBuffer: pb0, forceKeyframe: true, nowMs: 1_000) == .emitted,
          encoder.encode(pixelBuffer: pb1, forceKeyframe: false, nowMs: 1_042) == .emitted,
          encoder.encode(pixelBuffer: pb0, forceKeyframe: true, nowMs: 1_084) == .emitted else {
        fputs("VideoToolbox encode call failed\n", stderr)
        return 3
    }
    encoder.invalidate()

    guard emitted.count == 3 else {
        fputs("Expected 3 synchronously emitted zero-B-frame outputs, got \(emitted.count)\n", stderr)
        return 4
    }

    // Frame 0: IDR keyframe with SPS(7) + PPS(8) + IDR(5)
    guard emitted[0].keyframe,
          emitted[0].nalTypes.contains(7),
          emitted[0].nalTypes.contains(8),
          emitted[0].nalTypes.contains(5) else {
        fputs("Frame 0 missing SPS/PPS/IDR NALUs: \(emitted[0].nalTypes)\n", stderr)
        return 5
    }
    // Frame 1: Delta P-frame (non-keyframe)
    guard !emitted[1].keyframe,
          emitted[1].nalTypes.contains(1) else {
        fputs("Frame 1 expected delta P-frame, got keyframe=\(emitted[1].keyframe) nalTypes=\(emitted[1].nalTypes)\n", stderr)
        return 6
    }
    // Frame 2: Forced IDR keyframe with SPS(7) + PPS(8) + IDR(5)
    guard emitted[2].keyframe,
          emitted[2].nalTypes.contains(7),
          emitted[2].nalTypes.contains(8),
          emitted[2].nalTypes.contains(5) else {
        fputs("Frame 2 forced IDR missing SPS/PPS/IDR NALUs: \(emitted[2].nalTypes)\n", stderr)
        return 7
    }

    var summaries: [[String: Any]] = []
    for (idx, frame) in emitted.enumerated() {
        let seq = UInt32(idx)
        let ts = UInt32(1000 + idx * 41)
        guard let orbd = buildOrbdFrame(
            codec: kCodecH264,
            keyframe: frame.keyframe,
            width: w,
            height: h,
            scalePercent: 100,
            seq: seq,
            timestampMs: ts,
            encoded: frame.data
        ),
        let orh = buildOrhPacket(kind: kPacketKindMedia, payload: orbd) else {
            fputs("Failed to frame ORBD/ORH packet for frame \(idx)\n", stderr)
            return 8
        }

        let bytes = [UInt8](orh)
        guard bytes.count == 8 + 20 + frame.data.count,
              bytes[0] == 0x4F, bytes[1] == 0x52, bytes[2] == 0x48, bytes[3] == kPacketKindMedia,
              bytes[8] == 0x4F, bytes[9] == 0x52, bytes[10] == 0x42, bytes[11] == 0x44,
              bytes[12] == kCodecH264,
              bytes[13] == (frame.keyframe ? 1 : 0),
              bytes[28] == 0x00, bytes[29] == 0x00, bytes[30] == 0x00, bytes[31] == 0x01 else {
            fputs("ORH/ORBD/Annex-B header validation failed on frame \(idx)\n", stderr)
            return 9
        }
        summaries.append([
            "seq": idx,
            "keyframe": frame.keyframe,
            "annexBBytes": frame.data.count,
            "orbdBytes": orbd.count,
            "orhBytes": orh.count,
            "nalTypes": frame.nalTypes.map { Int($0) },
        ])
    }

    // Verify 20ms stereo IMA ADPCM + ORBA + ORH framing
    var testPcm = [Int16](repeating: 0, count: 480 * 2)
    for i in 0..<480 {
        let t = Double(i) / 24_000.0
        testPcm[i * 2] = Int16((sin(2.0 * .pi * 440.0 * t) * 14_000.0).rounded())
        testPcm[i * 2 + 1] = Int16((sin(2.0 * .pi * 660.0 * t) * 12_000.0).rounded())
    }
    let adpcm = ImaAdpcmStereoEncoder()
    guard let adpcmPayload = adpcm.encodeStereo(interleavedPcm16: testPcm, sampleFrames: 480),
          adpcmPayload.count == 8 + 480,
          let orba = buildOrbaPacket(
              codec: kAudioCodecImaAdpcm,
              channels: 2,
              sampleRateHz: 24_000,
              sampleFrames: 480,
              seq: 7,
              timestampMs: 2048,
              encoded: adpcmPayload
          ),
          orba.count == 16 + 8 + 480,
          let orhAudio = buildOrhPacket(kind: kPacketKindAudio, payload: orba),
          orhAudio.count == 8 + orba.count else {
        fputs("ORBA/ORH audio packet self-test failed\n", stderr)
        return 10
    }

    // Verify 4K high-refresh (3840x2160 @ 120fps requested) H.264 Level 5.2 clamping, VScaler IDR,
    // and ADR-0157 5-second idle bounded-PTS safety (< 960 KiB after long static pause).
    var uhdEmitted: [EncodedH264Frame] = []
    guard let uhdEncoder = H264AnnexBEncoder(width: 3840, height: 2160, bitrateKbps: 52_800, maxFps: 120, onFrame: { frame in
        uhdEmitted.append(frame)
    }),
    uhdEncoder.effectiveMaxFps <= 60,
    uhdEncoder.encode(pixelBuffer: pb0, forceKeyframe: true, nowMs: 1_000) == .emitted,
    uhdEncoder.encode(pixelBuffer: pb1, forceKeyframe: false, nowMs: 6_000) == .emitted else {
        fputs("4K@120 H.264 Level 5.2 self-test failed (err=-12902 regression)\n", stderr)
        return 11
    }
    uhdEncoder.invalidate()
    guard uhdEmitted.count == 2,
          uhdEmitted[0].keyframe,
          uhdEmitted[0].nalTypes.contains(5),
          !uhdEmitted[1].keyframe,
          uhdEmitted[1].data.count + kOrbdHeaderBytes <= kMaxMediaFrameBytes else {
        fputs("4K@120 emitted frame count/keyframe/960KiB check failed: \(uhdEmitted.count)\n", stderr)
        return 12
    }

    // ADR-0157: Verify Stage fast-scroll high-contrast text clarity & zero frame-drop after 5s reading idle
    let stageW = 960
    let stageH = 1600
    var scrollEmitted: [EncodedH264Frame] = []
    guard let stageEncoder = H264AnnexBEncoder(width: stageW, height: stageH, bitrateKbps: 52_800, maxFps: 120, onFrame: { frame in
        scrollEmitted.append(frame)
    }) else {
        fputs("Stage fast-scroll encoder init failed\n", stderr)
        return 13
    }
    let scrollTimesMs: [UInt64] = [1_000, 1_030, 6_030, 6_041, 6_052, 6_063, 6_074]
    var maxPostIdleBytes = 0
    for (idx, tMs) in scrollTimesMs.enumerated() {
        guard let scrollPb = synthesizeTestPixelBuffer(width: stageW, height: stageH, variant: idx * 37) else {
            stageEncoder.invalidate()
            return 14
        }
        guard stageEncoder.encode(pixelBuffer: scrollPb, forceKeyframe: idx == 0, nowMs: tMs) == .emitted else {
            fputs("Stage fast-scroll frame \(idx) dropped or failed\n", stderr)
            stageEncoder.invalidate()
            return 15
        }
    }
    stageEncoder.invalidate()
    guard scrollEmitted.count == scrollTimesMs.count else {
        fputs("Expected \(scrollTimesMs.count) Stage scroll frames, got \(scrollEmitted.count)\n", stderr)
        return 16
    }
    for f in scrollEmitted {
        if f.data.count > maxPostIdleBytes {
            maxPostIdleBytes = f.data.count
        }
        guard f.data.count + kOrbdHeaderBytes <= kMaxMediaFrameBytes else {
            fputs("Stage fast-scroll frame exceeded 960KiB protocol cap: \(f.data.count)\n", stderr)
            return 17
        }
    }

    // ADR-0157 §2.1 & §2.5: Verify WAN 16 Mbps @ 60fps dual-window DataRateLimits clamps short-term wire bursts
    var wanEmitted: [EncodedH264Frame] = []
    guard let wanEncoder = H264AnnexBEncoder(width: 860, height: 1864, bitrateKbps: 16_000, maxFps: 60, onFrame: { frame in
        wanEmitted.append(frame)
    }) else {
        fputs("WAN 60fps Stage encoder init failed\n", stderr)
        return 18
    }
    var wanScrollBytes = 0
    for idx in 0..<18 {
        let tMs: UInt64 = idx == 0 ? 1_000 : (idx == 1 ? 1_032 : UInt64(5_000 + (idx - 2) * 16))
        guard let wanPb = synthesizeTestPixelBuffer(width: 860, height: 1864, variant: idx * 29) else {
            wanEncoder.invalidate()
            return 19
        }
        guard wanEncoder.encode(pixelBuffer: wanPb, forceKeyframe: idx == 0, nowMs: tMs) == .emitted else {
            fputs("WAN 60fps Stage frame \(idx) dropped or failed\n", stderr)
            wanEncoder.invalidate()
            return 20
        }
        if idx >= 2 {
            wanScrollBytes += wanEmitted.last?.data.count ?? 0
        }
    }
    wanEncoder.invalidate()
    // 16 frames @ 60fps (~0.267s) at 16 Mbps target with 1.35x quarter-second dual-window limit (< 1.15 MiB)
    guard wanEmitted.count == 18, wanScrollBytes <= 1_150_000 else {
        fputs("WAN 60fps dual-window DataRateLimits burst check failed: bytes=\(wanScrollBytes)\n", stderr)
        return 21
    }

    // ADR-0157 §2.2 & §2.3: Verify hardware HEVC (`ORBD` codec=3, VPS=32/SPS=33/PPS=34 + IRAP 16..21)
    // and uniform-clock fast-scroll -> static convergence (`P_SKIP` collapse) when hardware HEVC is supported.
    var hevcConvergedBytes = 0
    if kHardwareHevcEncoderSupported {
        func synthesizeScrollingUiBuffer(width: Int, height: Int, scrollY: Int) -> CVPixelBuffer? {
            guard let pb = createBgraPixelBuffer(width: width, height: height) else { return nil }
            CVPixelBufferLockBaseAddress(pb, [])
            defer { CVPixelBufferUnlockBaseAddress(pb, []) }
            guard let base = CVPixelBufferGetBaseAddress(pb) else { return nil }
            let bpr = CVPixelBufferGetBytesPerRow(pb)
            let ptr = base.assumingMemoryBound(to: UInt8.self)
            for y in 0..<height {
                let row = ptr.advanced(by: y * bpr)
                let docY = y + scrollY
                let lineBand = (docY % 28)
                let isGlyphRow = lineBand >= 6 && lineBand < 19
                for x in 0..<width {
                    let off = x * 4
                    let inMargin = x < 48 || x >= width - 48
                    let glyphBit = isGlyphRow && !inMargin && (((x / 7 + docY / 28 * 13) % 5) != 0) && ((x % 7) < 5)
                    let luma: UInt8 = glyphBit ? 0x18 : (inMargin ? 0xF2 : 0xFC)
                    row[off + 0] = luma
                    row[off + 1] = luma
                    row[off + 2] = luma
                    row[off + 3] = 0xFF
                }
            }
            return pb
        }

        var hevcEmitted: [EncodedH264Frame] = []
        guard let hevcEncoder = H264AnnexBEncoder(codec: "hevc", width: 860, height: 1864, bitrateKbps: 16_000, maxFps: 60, onFrame: { frame in
            hevcEmitted.append(frame)
        }) else {
            fputs("Hardware HEVC encoder init failed despite kHardwareHevcEncoderSupported=true\n", stderr)
            return 22
        }
        var lastStaticPb: CVPixelBuffer? = nil
        for idx in 0..<10 {
            let pb: CVPixelBuffer
            if idx < 4 {
                guard let nextPb = synthesizeScrollingUiBuffer(width: 860, height: 1864, scrollY: idx * 64) else {
                    hevcEncoder.invalidate()
                    return 23
                }
                pb = nextPb
                lastStaticPb = nextPb
            } else if let sPb = lastStaticPb {
                pb = sPb
            } else {
                hevcEncoder.invalidate()
                return 23
            }
            guard hevcEncoder.encode(pixelBuffer: pb, forceKeyframe: idx == 0, nowMs: UInt64(1_000 + idx * 16)) == .emitted else {
                fputs("Hardware HEVC frame \(idx) failed or dropped\n", stderr)
                hevcEncoder.invalidate()
                return 24
            }
        }
        hevcEncoder.invalidate()
        guard hevcEmitted.count == 10,
              hevcEmitted[0].keyframe,
              hevcEmitted[0].nalTypes.contains(32),
              hevcEmitted[0].nalTypes.contains(33),
              hevcEmitted[0].nalTypes.contains(34),
              hevcEmitted[0].nalTypes.contains(where: { (16...21).contains($0) }),
              !hevcEmitted[1].keyframe else {
            fputs("Hardware HEVC VPS/SPS/PPS/IRAP check failed: \(hevcEmitted.first?.nalTypes ?? [])\n", stderr)
            return 25
        }
        guard let hevcOrbd = buildOrbdFrame(
            codec: kCodecHevc,
            keyframe: true,
            width: 860,
            height: 1864,
            scalePercent: 200,
            seq: 0,
            timestampMs: 1_000,
            encoded: hevcEmitted[0].data
        ),
        hevcOrbd[4] == kCodecHevc else {
            fputs("ORBD kCodecHevc header validation failed\n", stderr)
            return 26
        }
        hevcConvergedBytes = hevcEmitted.last?.data.count ?? 0
        guard hevcConvergedBytes > 0, hevcConvergedBytes <= 8_192 else {
            fputs("Hardware HEVC static convergence residual unexpectedly large: \(hevcConvergedBytes)\n", stderr)
            return 27
        }
    }

    // ADR-0157 §2.2: Verify Stage 1:1 viewport-cap hysteresis & SCStream capture-tier deduplication invariants:
    // - Narrowband Relay E2EE (`2.5 Mbps`) starts capped (`true`), upgrades to `1:1` (`false`) once UDP activates (`>= 6.5 Mbps`),
    //   stays strictly `false` (`1:1`) across 5G/Wi-Fi UDP BWE dips down to `5..10 Mbps`, and only re-enters cap at `<= 3.8 Mbps`.
    // - High-refresh `120 Hz` SCStream stays at `120` across `45..120 fps` ABR encoder pacing, dropping to `30` only on E2EE fallback.
    let initRelayCap = StreamController.resolveStageViewportCapActive(current: nil, bitrateKbps: 2_500)
    let afterUdpUpgradeCap = StreamController.resolveStageViewportCapActive(current: initRelayCap, bitrateKbps: 16_000)
    let during5gDipCap = StreamController.resolveStageViewportCapActive(current: afterUdpUpgradeCap, bitrateKbps: 8_000)
    let duringFluencyFloorCap = StreamController.resolveStageViewportCapActive(current: during5gDipCap, bitrateKbps: 5_000)
    let afterRelayFallbackCap = StreamController.resolveStageViewportCapActive(current: duringFluencyFloorCap, bitrateKbps: 2_500)
    guard initRelayCap == true,
          afterUdpUpgradeCap == false,
          during5gDipCap == false,
          duringFluencyFloorCap == false,
          afterRelayFallbackCap == true,
          StreamController.resolveSCStreamCaptureFps(effectiveEncoderFps: 30, previousCaptureFps: nil) == 30,
          StreamController.resolveSCStreamCaptureFps(effectiveEncoderFps: 60, previousCaptureFps: 30) == 60,
          StreamController.resolveSCStreamCaptureFps(effectiveEncoderFps: 120, previousCaptureFps: 30) == 120,
          StreamController.resolveSCStreamCaptureFps(effectiveEncoderFps: 60, previousCaptureFps: 120) == 120,
          StreamController.resolveSCStreamCaptureFps(effectiveEncoderFps: 48, previousCaptureFps: 120) == 120,
          StreamController.resolveSCStreamCaptureFps(effectiveEncoderFps: 30, previousCaptureFps: 120) == 30 else {
        fputs("Stage viewport-cap hysteresis or SCStream capture-tier invariant failed\n", stderr)
        return 28
    }

    let report: [String: Any] = [
        "ok": true,
        "platform": "darwin",
        "codec": "h264",
        "hevcSupported": kHardwareHevcEncoderSupported,
        "hevcConvergedBytes": hevcConvergedBytes,
        "uhdEffectiveMaxFps": uhdEncoder.effectiveMaxFps,
        "postIdlePeakBytes": maxPostIdleBytes,
        "wanQuarterSecScrollBytes": wanScrollBytes,
        "audioOrbaBytes": orba.count,
        "width": w,
        "height": h,
        "frames": summaries,
    ]
    if let json = try? JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]),
       let text = String(data: json, encoding: .utf8) {
        print(text)
    }
    return 0
}

// MARK: - Command Dispatcher

private final class HelperServer: @unchecked Sendable {
    private let writer: PacketWriter
    private let stream: StreamController
    private let stageQueue: DispatchQueue
    private let stageObserver: StageObserver
    private let inputInjector = InputInjector()
    private let overlayController = MacOverlayAnnotationController()
    private let inputQueue = DispatchQueue(label: "com.orbis.desktop.helper.input", qos: .userInteractive)
    private let micAudioQueue = DispatchQueue(label: "com.orbis.desktop.helper.mic", qos: .userInteractive)
    private let launcherQueue = DispatchQueue(label: "com.orbis.desktop.helper.launcher", qos: .utility)
    private let openAppQueue = DispatchQueue(label: "com.orbis.desktop.helper.openapp", qos: .userInitiated)
    private let coalescedMoveLock = NSLock()
    private var pendingCoalescedMove: [String: Any]? = nil
    private var moveDrainScheduled = false

    init(writer: PacketWriter, stageQueue: DispatchQueue) {
        self.writer = writer
        self.stageQueue = stageQueue
        self.stream = StreamController(writer: writer)
        self.stageObserver = StageObserver(writer: writer, stream: self.stream, stageQueue: stageQueue)
        let injector = self.inputInjector
        StageRuntime.shared.setPhysicalInputIdleProvider {
            UInt64(max(0, injector.physicalInputIdleMs()))
        }
    }

    func shutdown() {
        inputQueue.sync {
            self.coalescedMoveLock.lock()
            self.pendingCoalescedMove = nil
            self.moveDrainScheduled = false
            self.coalescedMoveLock.unlock()
            self.inputInjector.releaseHeldButtons()
        }
        overlayController.clearAll()
        StageNotifications.shared.teardown()
        StageVirtualMic.shared.teardown()
        StageVirtualCamera.shared.teardown()
        stream.stop()
        StageWindowManager.shared.exitStage(stream: stream, observer: stageObserver)
        StageAxSessionManager.shared.releaseAll()
    }

    /// Four-lane fast dispatcher invoked directly on `stdinQueue` (non-blocking):
    /// - ALL `"input"` (fire-and-forget AND with `id`) + `"stage.text.commit"` -> `inputQueue` (`userInteractive`)
    /// - `"stage.launcher.list"` -> `launcherQueue` (`utility`)
    /// - Everything else returns `false` so `stdinQueue` routes it to `stageQueue` (`userInitiated`).
    func tryHandleFastLine(_ line: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let data = trimmed.data(using: .utf8),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let cmd = obj["cmd"] as? String else {
            return false
        }
        let id = (obj["id"] as? String) ?? ""
        let params = (obj["params"] as? [String: Any]) ?? [:]

        switch cmd {
        case "input":
            handleInput(id: id, params: params)
            return true
        case "mic.audio":
            if let b64 = params["dataBase64"] as? String, !b64.isEmpty {
                micAudioQueue.async {
                    StageVirtualMic.shared.ingestOrbaBase64(b64)
                }
            }
            return true
        case "mic.configure":
            guard !id.isEmpty else { return true }
            let enabled = (params["enabled"] as? Bool) ?? false
            micAudioQueue.async { [weak self] in
                let res = StageVirtualMic.shared.configure(enabled: enabled)
                self?.writer.sendOk(id: id, result: res)
            }
            return true
        case "camera.frame":
            if let b64 = params["dataBase64"] as? String, !b64.isEmpty {
                let w = (params["width"] as? Int) ?? 640
                let h = (params["height"] as? Int) ?? 480
                let rot = (params["rotation"] as? Int) ?? 0
                let facing = params["facing"] as? String
                launcherQueue.async {
                    StageVirtualCamera.shared.ingestJpegBase64(b64, width: w, height: h, rotation: rot, facing: facing)
                }
            }
            return true
        case "camera.configure":
            guard !id.isEmpty else { return true }
            let enabled = (params["enabled"] as? Bool) ?? false
            let facing = params["facing"] as? String
            launcherQueue.async { [weak self] in
                let res = StageVirtualCamera.shared.configure(enabled: enabled, facing: facing)
                self?.writer.sendOk(id: id, result: res)
            }
            return true
        case "notifications.configure":
            guard !id.isEmpty else { return true }
            let enabled = (params["enabled"] as? Bool) ?? false
            launcherQueue.async { [weak self] in
                guard let self else { return }
                let res = StageNotifications.shared.configure(enabled: enabled, writer: self.writer)
                self.writer.sendOk(id: id, result: res)
            }
            return true
        case "stage.text.commit":
            guard !id.isEmpty else { return true }
            stageObserver.cancelPendingTapTextFocusCheck()
            inputQueue.async { [weak self] in
                guard let self else { return }
                self.flushPendingMoveOnInputQueue()
                switch StageInput.shared.handleTextCommit(params: params) {
                case .success(let res): self.writer.sendOk(id: id, result: res)
                case .failure(let err): self.writer.sendError(id: id, error: err.code)
                }
            }
            return true
        case "stage.launcher.list":
            guard !id.isEmpty else { return true }
            launcherQueue.async { [weak self] in
                guard let self else { return }
                let result = autoreleasepool { StageLauncher.shared.handleList(params: params) }
                self.writer.sendOk(id: id, result: result)
            }
            return true
        case "stage.menu.list":
            guard !id.isEmpty else { return true }
            launcherQueue.async { [weak self] in
                guard let self else { return }
                let result = autoreleasepool { StageMenuBar.shared.handleList(params: params) }
                self.writer.sendOk(id: id, result: result)
            }
            return true
        case "stage.menu.invoke":
            guard !id.isEmpty else { return true }
            launcherQueue.async { [weak self] in
                guard let self else { return }
                switch StageMenuBar.shared.handleInvoke(
                    params: params,
                    stageQueue: self.stageQueue,
                    stream: self.stream,
                    observer: self.stageObserver,
                    writer: self.writer
                ) {
                case .success(let res): self.writer.sendOk(id: id, result: res)
                case .failure(let err): self.writer.sendError(id: id, error: err.code)
                }
            }
            return true
        case "stage.configure":
            // Bump open-app generation on mode exit or explicit window target change so slow cold launches abort within <=40ms,
            // while allowing passive viewport/FPS/privacy updates to coexist with an in-flight `open_app`.
            let reqMode = ((params["stageMode"] as? String) ?? "desktop").lowercased()
            let hasExplicitTarget = (params["targetWindowId"] != nil)
            if reqMode != "stage" || hasExplicitTarget || !StageRuntime.shared.hasInFlightOpenApp() {
                _ = StageRuntime.shared.nextOpenAppGeneration()
            }
            return false
        case "stage.window.action":
            let act = ((params["action"] as? String) ?? "").lowercased()
            if act == "open_app" {
                guard !id.isEmpty else { return true }
                let gen = StageRuntime.shared.beginOpenAppGeneration()
                openAppQueue.async { [weak self] in
                    defer { StageRuntime.shared.finishOpenAppGeneration(gen) }
                    guard let self else { return }
                    let res = StageWindowManager.shared.handleActionOpenAppAsync(
                        params: params,
                        gen: gen,
                        stageQueue: self.stageQueue,
                        stream: self.stream,
                        observer: self.stageObserver,
                        writer: self.writer
                    )
                    switch res {
                    case .success(let payload): self.writer.sendOk(id: id, result: payload)
                    case .failure(let err): self.writer.sendError(id: id, error: err.code)
                    }
                }
                return true
            }
            if act == "focus" || act == "new_window" || act == "quit_app" {
                _ = StageRuntime.shared.nextOpenAppGeneration()
            }
            return false
        default:
            return false
        }
    }

    private func flushPendingMoveOnInputQueue() {
        coalescedMoveLock.lock()
        let flushedMove = pendingCoalescedMove
        pendingCoalescedMove = nil
        coalescedMoveLock.unlock()
        if let flushedMove {
            _ = inputInjector.apply(events: [flushedMove])
        }
    }

    func handleLine(_ line: String) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard let data = trimmed.data(using: .utf8),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return
        }
        let id = (obj["id"] as? String) ?? ""
        guard let cmd = obj["cmd"] as? String, (!id.isEmpty || cmd == "input" || cmd == "mic.audio") else {
            if !id.isEmpty {
                writer.sendError(id: id, error: "invalid_command")
            }
            return
        }
        let params = (obj["params"] as? [String: Any]) ?? [:]

        switch cmd {
        case "probe":
            handleProbe(id: id)
        case "screenshot":
            handleScreenshot(id: id, params: params)
        case "stream.start":
            switch stream.start(params: params) {
            case .success(let res): writer.sendOk(id: id, result: res)
            case .failure(let err): writer.sendError(id: id, error: err.code)
            }
        case "stream.configure":
            switch stream.configure(params: params) {
            case .success(let res): writer.sendOk(id: id, result: res)
            case .failure(let err): writer.sendError(id: id, error: err.code)
            }
        case "stream.stop":
            inputQueue.async { [weak self] in
                self?.inputInjector.releaseHeldButtons()
            }
            StagePrivacyCover.shared.teardown()
            StageCursor.shared.reset()
            stream.stop()
            writer.sendOk(id: id, result: ["stopped": true])
        case "stage.configure":
            let requestedStageMode = ((params["stageMode"] as? String) ?? "desktop").lowercased()
            if requestedStageMode != "stage" {
                inputQueue.async { [weak self] in
                    self?.inputInjector.releaseHeldButtons()
                }
            }
            switch StageWindowManager.shared.handleConfigure(
                params: params,
                stream: stream,
                observer: stageObserver,
                writer: writer,
                bumpGeneration: false
            ) {
            case .success(let res): writer.sendOk(id: id, result: res)
            case .failure(let err): writer.sendError(id: id, error: err.code)
            }
        case "stage.window.action":
            switch StageWindowManager.shared.handleWindowAction(params: params, stream: stream, observer: stageObserver, writer: writer) {
            case .success(let res): writer.sendOk(id: id, result: res)
            case .failure(let err): writer.sendError(id: id, error: err.code)
            }
        case "stage.launcher.list":
            launcherQueue.async { [weak self] in
                guard let self else { return }
                let result = autoreleasepool { StageLauncher.shared.handleList(params: params) }
                self.writer.sendOk(id: id, result: result)
            }
        case "stage.menu.list":
            launcherQueue.async { [weak self] in
                guard let self else { return }
                let result = autoreleasepool { StageMenuBar.shared.handleList(params: params) }
                self.writer.sendOk(id: id, result: result)
            }
        case "stage.menu.invoke":
            launcherQueue.async { [weak self] in
                guard let self else { return }
                switch StageMenuBar.shared.handleInvoke(
                    params: params,
                    stageQueue: self.stageQueue,
                    stream: self.stream,
                    observer: self.stageObserver,
                    writer: self.writer
                ) {
                case .success(let res): self.writer.sendOk(id: id, result: res)
                case .failure(let err): self.writer.sendError(id: id, error: err.code)
                }
            }
        case "stage.text.commit":
            inputQueue.async { [weak self] in
                guard let self else { return }
                self.flushPendingMoveOnInputQueue()
                switch StageInput.shared.handleTextCommit(params: params) {
                case .success(let res): self.writer.sendOk(id: id, result: res)
                case .failure(let err): self.writer.sendError(id: id, error: err.code)
                }
            }
        case "input":
            handleInput(id: id, params: params)
        case "input.release":
            handleInputRelease(id: id, params: params)
        case "clipboard":
            handleClipboard(id: id, params: params)
        case "windows":
            switch handleMacWindowsCommand(params: params) {
            case .success(let res): writer.sendOk(id: id, result: res)
            case .failure(let err): writer.sendError(id: id, error: err.code)
            }
        case "inspect":
            switch handleMacInspectCommand(params: params) {
            case .success(let res): writer.sendOk(id: id, result: res)
            case .failure(let err): writer.sendError(id: id, error: err.code)
            }
        case "annotate":
            handleAnnotate(id: id, params: params)
        case "mic.configure":
            let enabled = (params["enabled"] as? Bool) ?? false
            micAudioQueue.async { [weak self] in
                let res = StageVirtualMic.shared.configure(enabled: enabled)
                self?.writer.sendOk(id: id, result: res)
            }
        case "mic.audio":
            if let b64 = params["dataBase64"] as? String, !b64.isEmpty {
                micAudioQueue.async {
                    StageVirtualMic.shared.ingestOrbaBase64(b64)
                }
            }
        case "camera.configure":
            let enabled = (params["enabled"] as? Bool) ?? false
            let facing = params["facing"] as? String
            launcherQueue.async { [weak self] in
                let res = StageVirtualCamera.shared.configure(enabled: enabled, facing: facing)
                self?.writer.sendOk(id: id, result: res)
            }
        case "camera.frame":
            if let b64 = params["dataBase64"] as? String, !b64.isEmpty {
                let w = (params["width"] as? Int) ?? 640
                let h = (params["height"] as? Int) ?? 480
                let rot = (params["rotation"] as? Int) ?? 0
                let facing = params["facing"] as? String
                launcherQueue.async {
                    StageVirtualCamera.shared.ingestJpegBase64(b64, width: w, height: h, rotation: rot, facing: facing)
                }
            }
        case "notifications.configure":
            let enabled = (params["enabled"] as? Bool) ?? false
            launcherQueue.async { [weak self] in
                guard let self else { return }
                let res = StageNotifications.shared.configure(enabled: enabled, writer: self.writer)
                self.writer.sendOk(id: id, result: res)
            }
        default:
            writer.sendError(id: id, error: "unknown_command")
        }
    }

    private func handleProbe(id: String) {
        let screenGranted = CGPreflightScreenCaptureAccess()
        let axGranted = AXIsProcessTrusted()
        let displays = enumerateDisplays().map { $0.toDict() }
        let micCap = StageVirtualMic.shared.probeCapability()
        let camCap = StageVirtualCamera.shared.probeCapability()
        var caps: [String] = [
            "ocr",
            "windows",
            "inspect",
            "annotate",
            "release_inputs",
            "secure_field_guard",
            "secure_field_mask",
            "exclude_apps",
            "background_input",
            "occlusion_guard",
            "stage_core",
            "stage_menu",
            "stage_privacy_cover",
            "stage_cursor_shape",
            "desktop_notifications",
        ]
        if micCap.supported {
            caps.append("virtual_mic")
        }
        if camCap.supported {
            caps.append("virtual_camera")
        }
        var payload: [String: Any] = [
            "platform": "darwin",
            "permissions": [
                "screenRecording": screenGranted ? "granted" : "denied",
                "accessibility": axGranted ? "granted" : "denied",
            ],
            "supportedCodecs": kHardwareHevcEncoderSupported ? ["hevc", "h264", "jpeg"] : ["h264", "jpeg"],
            "displays": displays,
            "sessionLocked": isMacSessionLocked(),
            "lastPhysicalInputAgeMs": inputInjector.physicalInputIdleMs(),
            "capabilities": caps,
        ]
        if let micName = micCap.deviceName {
            payload["virtualMicDeviceName"] = micName
        }
        if let camName = camCap.deviceName {
            payload["virtualCameraDeviceName"] = camName
        }
        if let front = getFrontmostWindowSummary() {
            payload["frontmostWindow"] = front
        }
        writer.sendOk(id: id, result: payload)
    }

    private func handleScreenshot(id: String, params: [String: Any]) {
        guard CGPreflightScreenCaptureAccess() else {
            writer.sendError(id: id, error: "screen_recording_denied")
            return
        }
        let displays = enumerateDisplays()
        guard !displays.isEmpty else {
            writer.sendError(id: id, error: "no_displays")
            return
        }
        guard let target = resolveDisplay(displayId: params["displayId"] as? String, displays: displays) else {
            writer.sendError(id: id, error: "display_not_found")
            return
        }
        let maxDim = max(64, min(8192, (params["maxDimension"] as? NSNumber)?.intValue ?? 1568))
        let quality = max(15, min(100, (params["quality"] as? NSNumber)?.intValue ?? 80))
        let format = ((params["format"] as? String) ?? "jpeg").lowercased()
        let wantOcr = (params["ocr"] as? Bool) ?? false
        let showCursor = (params["showCursor"] as? Bool) ?? true
        let maskSecureFields = (params["maskSecureFields"] as? Bool) ?? true
        let excludeApps = (params["excludeApps"] as? [String]) ?? []
        guard format == "jpeg" || format == "png" else {
            writer.sendError(id: id, error: "unsupported_format")
            return
        }
        let localRect = normalizeRegion(params["region"] as? [String: Any], for: target)
        let rawCaptured: CGImage?
        if excludeApps.isEmpty,
           showCursor,
           let warm = stream.snapshotWarmCGImage(display: target, localRect: localRect, maxDimension: maxDim) {
            rawCaptured = warm
        } else {
            rawCaptured = captureScreenshotImage(
                display: target,
                localRect: localRect,
                maxDimension: maxDim,
                showCursor: showCursor,
                excludeApps: excludeApps
            )
        }
        guard let rawImage = rawCaptured else {
            writer.sendError(id: id, error: "screen_recording_denied")
            return
        }
        var image = rawImage
        var maskedSecureCount = 0
        if maskSecureFields {
            let secureRects = collectVisibleSecureFieldRects(for: target)
            if !secureRects.isEmpty {
                let redacted = redactSecureFieldRectsInCGImage(
                    image,
                    secureGlobalRects: secureRects,
                    display: target,
                    localRect: localRect
                )
                image = redacted.image
                maskedSecureCount = redacted.maskedCount
            }
        }
        let frameHash = computeCGImageHash(image)
        guard let (encoded, mimeType) = encodeCGImage(image, format: format, quality: quality, maxBytes: kMaxScreenshotBytes) else {
            writer.sendError(id: id, error: "encode_failed")
            return
        }
        var res: [String: Any] = [
            "mimeType": mimeType,
            "dataBase64": encoded.base64EncodedString(),
            "width": image.width,
            "height": image.height,
            "frameHash": frameHash,
            "display": target.toDict(),
        ]
        if maskedSecureCount > 0 {
            res["maskedSecureFields"] = maskedSecureCount
        }
        if wantOcr {
            res["ocrBlocks"] = recognizeOcrBlocks(in: image, display: target, localRect: localRect)
        }
        writer.sendOk(id: id, result: res)
    }

    private func handleInputRelease(id: String, params: [String: Any]) {
        let clearAnnotations = (params["clearAnnotations"] as? Bool) ?? true
        inputQueue.sync {
            self.coalescedMoveLock.lock()
            self.pendingCoalescedMove = nil
            self.moveDrainScheduled = false
            self.coalescedMoveLock.unlock()
            self.inputInjector.releaseHeldButtons()
        }
        if clearAnnotations {
            overlayController.clearAll()
        }
        writer.sendOk(id: id, result: [
            "released": true,
            "clearedAnnotations": clearAnnotations,
        ])
    }

    private func handleAnnotate(id: String, params: [String: Any]) {
        let clear = (params["clear"] as? Bool) ?? false
        let rawShapes = (params["shapes"] as? [[String: Any]]) ?? []
        if clear || rawShapes.isEmpty {
            overlayController.clearAll()
            writer.sendOk(id: id, result: [
                "ok": true,
                "displayId": (params["displayId"] as? String) ?? "primary",
                "shapesCount": 0,
                "cleared": true,
                "ttlMs": 0,
                "captureExcluded": true,
            ])
            return
        }
        let displays = enumerateDisplays()
        guard let target = resolveDisplay(displayId: params["displayId"] as? String, displays: displays) else {
            writer.sendError(id: id, error: "display_not_found")
            return
        }
        let ttlMs = (params["ttlMs"] as? NSNumber)?.intValue ?? 4_000
        let out = overlayController.update(display: target, rawShapes: rawShapes, clear: clear, ttlMs: ttlMs)
        writer.sendOk(id: id, result: out)
    }

    private func isSingleAbsMove(_ events: [[String: Any]]) -> [String: Any]? {
        guard events.count == 1 else { return nil }
        let ev = events[0]
        guard (ev["kind"] as? String) == "mouse",
              (ev["action"] as? String) == "move",
              ev["normX"] != nil,
              ev["normY"] != nil else {
            return nil
        }
        return ev
    }

    private func scheduleCursorSampleIfPointer(_ events: [[String: Any]]) {
        guard let lastMouse = events.last(where: { ev in
            guard (ev["kind"] as? String) == "mouse" else { return false }
            let act = ((ev["action"] as? String) ?? "").lowercased()
            return act != "scroll"
        }) else {
            return
        }
        let dispId = lastMouse["displayId"] as? String
        let nx = (lastMouse["normX"] as? NSNumber)?.doubleValue
        let ny = (lastMouse["normY"] as? NSNumber)?.doubleValue
        StageCursor.shared.scheduleSampleAfterPointerInput(
            writer: writer,
            fallbackDisplayId: dispId,
            normX: nx,
            normY: ny
        )
        let act = ((lastMouse["action"] as? String) ?? "").lowercased()
        if act == "move" {
            StageRuntime.shared.notifyRemotePointerHover()
        }
    }

    private func scheduleStagePostTapFocusIfCleanLeftClick(_ events: [[String: Any]]) {
        guard let target = StageRuntime.shared.currentTarget(),
              target.mode == "stage",
              target.displayID != nil else {
            return
        }
        if let tapEv = events.last(where: { ev in
            guard (ev["kind"] as? String) == "mouse" else { return false }
            let isBg = (ev["background"] as? Bool) ?? false
            if isBg { return false }
            let act = ((ev["action"] as? String) ?? "").lowercased()
            guard act == "click" || act == "double_click" else { return false }
            let btn = ((ev["button"] as? String) ?? "left").lowercased()
            return btn == "left"
        }) {
            let pt = StageInput.shared.resolveStageMousePoint(tapEv, target: target)
            stageObserver.schedulePostTapTextFocusCheck(clickGlobalPoint: pt)
            return
        }

        let cancelsPendingTap = events.contains { ev in
            let kind = (ev["kind"] as? String) ?? ""
            if kind == "key" || kind == "text" { return true }
            if kind == "mouse" {
                let act = ((ev["action"] as? String) ?? "").lowercased()
                return act == "scroll" || act == "wheel" || act == "drag" || act == "click" || act == "double_click"
            }
            return false
        }
        if cancelsPendingTap {
            stageObserver.cancelPendingTapTextFocusCheck()
        }
    }

    private func handleInput(id: String, params: [String: Any]) {
        guard let events = params["events"] as? [[String: Any]] else {
            if !id.isEmpty {
                writer.sendError(id: id, error: "invalid_events")
            }
            return
        }
        let hasDiscreteAction = events.contains { ev in
            let kind = (ev["kind"] as? String) ?? ""
            if kind == "key" || kind == "text" { return true }
            if kind == "mouse" {
                let act = ((ev["action"] as? String) ?? "").lowercased()
                return act == "click" || act == "double_click" || act == "down" || act == "up"
            }
            return false
        }
        if hasDiscreteAction {
            StageRuntime.shared.markRemoteInteraction()
        }
        if id.isEmpty {
            if let moveEv = isSingleAbsMove(events) {
                coalescedMoveLock.lock()
                pendingCoalescedMove = moveEv
                let shouldSchedule = !moveDrainScheduled
                if shouldSchedule {
                    moveDrainScheduled = true
                }
                coalescedMoveLock.unlock()
                if shouldSchedule {
                    inputQueue.async { [weak self] in
                        guard let self = self else { return }
                        self.coalescedMoveLock.lock()
                        let latest = self.pendingCoalescedMove
                        self.pendingCoalescedMove = nil
                        self.moveDrainScheduled = false
                        self.coalescedMoveLock.unlock()
                        if let latest {
                            _ = self.inputInjector.apply(events: [latest])
                            self.scheduleCursorSampleIfPointer([latest])
                        }
                    }
                }
            } else {
                inputQueue.async { [weak self] in
                    guard let self = self else { return }
                    self.flushPendingMoveOnInputQueue()
                    _ = self.inputInjector.apply(events: events)
                    self.scheduleCursorSampleIfPointer(events)
                    self.scheduleStagePostTapFocusIfCleanLeftClick(events)
                }
            }
            return
        }
        // Non-empty `id`: still dispatch asynchronously onto `inputQueue` so stdin never stalls
        // and input never queues behind `stageQueue`!
        inputQueue.async { [weak self] in
            guard let self = self else { return }
            self.flushPendingMoveOnInputQueue()
            switch self.inputInjector.apply(events: events) {
            case .success(let count):
                self.scheduleCursorSampleIfPointer(events)
                self.scheduleStagePostTapFocusIfCleanLeftClick(events)
                self.writer.sendOk(id: id, result: ["applied": count])
            case .failure(let err):
                self.writer.sendError(id: id, error: err.code)
            }
        }
    }

    private static func shellQuotePathIfNeeded(_ path: String) -> String {
        let unsafe = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\"'`$&|;<>()*?[]{}!#\\"))
        guard path.rangeOfCharacter(from: unsafe) != nil else { return path }
        return "'" + path.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    private enum MacPasteTarget {
        case finder
        case terminal
        case openPanel
        case richApp
    }

    private static func detectMacPasteTarget() -> MacPasteTarget {
        let frontApp = NSWorkspace.shared.frontmostApplication
        let bundle = frontApp?.bundleIdentifier?.lowercased() ?? ""
        if bundle == "com.apple.finder" {
            return .finder
        }
        if !bundle.isEmpty {
            if bundle == "com.apple.terminal" || bundle == "com.googlecode.iterm2" {
                return .terminal
            }
            for token in ["warp", "ghostty", "kitty", "alacritty", "wezterm", "hyper", "tabby"] {
                if bundle.contains(token) {
                    return .terminal
                }
            }
        }
        if AXIsProcessTrusted(), let pid = frontApp?.processIdentifier, pid > 0 {
            let appAx = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(appAx, 0.04)
            var focusedWinRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(appAx, kAXFocusedWindowAttribute as CFString, &focusedWinRef) == .success,
               let winObj = focusedWinRef {
                let winAx = winObj as! AXUIElement
                let winIdent = (axCopyString(winAx, kAXIdentifierAttribute as String) ?? "").lowercased()
                if winIdent == "open-panel" {
                    return .openPanel
                }
                for child in axCopyChildren(winAx) {
                    let role = axCopyString(child, kAXRoleAttribute as String) ?? ""
                    if role == "AXSheet" {
                        let sheetIdent = (axCopyString(child, kAXIdentifierAttribute as String) ?? "").lowercased()
                        if sheetIdent == "open-panel" {
                            return .openPanel
                        }
                    }
                }
            }
        }
        return .richApp
    }

    private static func decodeImagePasteboardData(from fileURL: URL) -> (png: Data, tiff: Data?)? {
        let ext = fileURL.pathExtension.lowercased()
        let imageExts: Set<String> = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff", "heic", "heif"]
        guard imageExts.contains(ext) else { return nil }
        guard let src = CGImageSourceCreateWithURL(fileURL as CFURL, nil) else { return nil }
        let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any]
        let orientation = (props?[kCGImagePropertyOrientation] as? Int) ?? 1
        var maxDim = max(
            (props?[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0,
            (props?[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
        )
        if maxDim <= 0, let rawCg = CGImageSourceCreateImageAtIndex(src, 0, nil) {
            maxDim = max(rawCg.width, rawCg.height)
        }
        var thumbOpts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        if maxDim > 0 {
            thumbOpts[kCGImageSourceThumbnailMaxPixelSize] = maxDim
        }
        let orientedCg = CGImageSourceCreateThumbnailAtIndex(src, 0, thumbOpts as CFDictionary)
            ?? CGImageSourceCreateImageAtIndex(src, 0, nil)
        guard let cgImage = orientedCg, cgImage.width > 0, cgImage.height > 0 else { return nil }

        var pngData: Data?
        if ext == "png" && orientation == 1 {
            pngData = try? Data(contentsOf: fileURL)
        }
        if pngData == nil {
            let mutable = NSMutableData()
            if let dest = CGImageDestinationCreateWithData(mutable, UTType.png.identifier as CFString, 1, nil) {
                CGImageDestinationAddImage(dest, cgImage, nil)
                if CGImageDestinationFinalize(dest) {
                    pngData = mutable as Data
                }
            }
        }
        guard let finalPng = pngData, !finalPng.isEmpty else { return nil }
        let tiffData: Data? = max(cgImage.width, cgImage.height) <= 4096
            ? NSBitmapImageRep(cgImage: cgImage).tiffRepresentation
            : nil
        return (png: finalPng, tiff: tiffData)
    }

    private func handleClipboard(id: String, params: [String: Any]) {
        guard let action = params["action"] as? String else {
            writer.sendError(id: id, error: "invalid_clipboard_action")
            return
        }
        switch action {
        case "read":
            let skipSensitive = (params["skipSensitive"] as? Bool) ?? false
            let text: String = runOnMainSync {
                let pb = NSPasteboard.general
                if skipSensitive {
                    let sensitiveTypes: Set<NSPasteboard.PasteboardType> = [
                        NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType"),
                        NSPasteboard.PasteboardType("org.nspasteboard.TransientType"),
                        NSPasteboard.PasteboardType("org.nspasteboard.AutoGeneratedType"),
                    ]
                    if let types = pb.types, !sensitiveTypes.isDisjoint(with: types) {
                        return ""
                    }
                }
                return pb.string(forType: .string) ?? ""
            }
            writer.sendOk(id: id, result: ["text": text])
        case "write":
            let text = (params["text"] as? String) ?? ""
            let ok: Bool = runOnMainSync {
                let pb = NSPasteboard.general
                pb.clearContents()
                return pb.setString(text, forType: .string)
            }
            if ok {
                writer.sendOk(id: id, result: ["text": text])
            } else {
                writer.sendError(id: id, error: "clipboard_write_failed")
            }
        case "write_files":
            guard let rawPaths = params["paths"] as? [String], !rawPaths.isEmpty else {
                writer.sendError(id: id, error: "invalid_clipboard_paths")
                return
            }
            var urls: [URL] = []
            for raw in rawPaths.prefix(16) {
                var isDir: ObjCBool = false
                if FileManager.default.fileExists(atPath: raw, isDirectory: &isDir), !isDir.boolValue {
                    urls.append(URL(fileURLWithPath: raw))
                }
            }
            guard !urls.isEmpty else {
                writer.sendError(id: id, error: "clipboard_file_not_found")
                return
            }
            let wantPaste = (params["paste"] as? Bool) ?? true
            let pasteMode = ((params["pasteMode"] as? String) ?? "auto").lowercased()
            let pasteTarget: MacPasteTarget = runOnMainSync {
                Self.detectMacPasteTarget()
            }

            let preDecodedImage: (png: Data, tiff: Data?)? =
                (pasteMode != "path_text" && urls.count == 1 && pasteTarget != .finder && pasteTarget != .openPanel)
                ? Self.decodeImagePasteboardData(from: urls[0])
                : nil

            let useOpenPanelGoToPath = (wantPaste && pasteMode == "auto" && pasteTarget == .openPanel)

            let wroteOk: Bool = runOnMainSync {
                let pb = NSPasteboard.general
                pb.clearContents()
                if useOpenPanelGoToPath {
                    // NSOpenPanel Cmd+Shift+G expects a raw POSIX path without shell single-quotes.
                    return pb.setString(urls[0].path, forType: .string)
                }
                if pasteMode == "path_text" {
                    let formatted = urls.map { Self.shellQuotePathIfNeeded($0.path) }.joined(separator: " ")
                    return pb.setString(formatted, forType: .string)
                }
                if pasteTarget == .terminal {
                    let formatted = urls.map { Self.shellQuotePathIfNeeded($0.path) }.joined(separator: " ")
                    let item = NSPasteboardItem()
                    item.setString(formatted, forType: .string)
                    if urls.count == 1 {
                        item.setString(urls[0].absoluteString, forType: .fileURL)
                        if let img = preDecodedImage {
                            item.setData(img.png, forType: .png)
                        }
                    }
                    return pb.writeObjects([item])
                }
                if let img = preDecodedImage, pasteTarget != .finder {
                    let item = NSPasteboardItem()
                    item.setData(img.png, forType: .png)
                    if let tiff = img.tiff {
                        item.setData(tiff, forType: .tiff)
                    }
                    item.setString(urls[0].absoluteString, forType: .fileURL)
                    return pb.writeObjects([item])
                }
                return pb.writeObjects(urls.map { $0 as NSURL })
            }
            guard wroteOk else {
                writer.sendError(id: id, error: "clipboard_write_failed")
                return
            }

            var didPaste = false
            if wantPaste && pasteMode != "clipboard_only" {
                StageRuntime.shared.markRemoteInteraction()
                Thread.sleep(forTimeInterval: 0.025)
                let pasteRes: Result<Int, HelperError> = inputQueue.sync {
                    self.coalescedMoveLock.lock()
                    let flushedMove = self.pendingCoalescedMove
                    self.pendingCoalescedMove = nil
                    self.coalescedMoveLock.unlock()
                    if let flushedMove {
                        _ = self.inputInjector.apply(events: [flushedMove])
                    }
                    if useOpenPanelGoToPath {
                        let openGoRes = self.inputInjector.apply(events: [
                            ["kind": "key", "action": "press", "key": "g", "modifiers": ["meta", "shift"]],
                        ])
                        if case .failure(let err) = openGoRes {
                            return .failure(err)
                        }
                        Thread.sleep(forTimeInterval: 0.12)
                        let pastePathRes = self.inputInjector.apply(events: [
                            ["kind": "key", "action": "press", "key": "v", "modifiers": ["meta"]],
                        ])
                        if case .failure(let err) = pastePathRes {
                            return .failure(err)
                        }
                        Thread.sleep(forTimeInterval: 0.06)
                        return self.inputInjector.apply(events: [
                            ["kind": "key", "action": "press", "key": "Enter"],
                        ])
                    }
                    return self.inputInjector.apply(events: [
                        ["kind": "key", "action": "press", "key": "v", "modifiers": ["meta"]],
                    ])
                }
                switch pasteRes {
                case .success:
                    didPaste = true
                case .failure(let err):
                    if err.code == "accessibility_denied" {
                        // Files are already staged on disk and written to NSPasteboard; succeed with pasted=false
                        // so the user can still press Cmd+V manually instead of losing the completed upload.
                        didPaste = false
                    } else {
                        writer.sendError(id: id, error: err.code)
                        return
                    }
                }
            }
            writer.sendOk(id: id, result: [
                "paths": urls.map(\.path),
                "pasted": didPaste,
            ])
        default:
            writer.sendError(id: id, error: "invalid_clipboard_action")
        }
    }
}

// MARK: - Headless PDF Render / OCR CLI (`--pdf-op`)

private func writePdfOpJson(_ payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []) else {
        return
    }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0A]))
}

/// Composites an image onto an opaque white 32-bit RGB surface so transparent PDF pages
/// never turn black when encoded as JPEG.
private func compositePdfOnWhite(_ image: CGImage, width: Int, height: Int) -> CGImage? {
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        return nil
    }
    ctx.interpolationQuality = .high
    ctx.setFillColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0))
    ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return ctx.makeImage()
}

private func renderPdfPageToCGImage(_ page: PDFPage, maxDimension: Int) -> CGImage? {
    let box: PDFDisplayBox = .mediaBox
    let bounds = page.bounds(for: box)
    guard bounds.width > 0.5, bounds.height > 0.5 else { return nil }
    let rotation = ((page.rotation % 360) + 360) % 360
    let isRotated = rotation == 90 || rotation == 270
    let displayWidth = isRotated ? bounds.height : bounds.width
    let displayHeight = isRotated ? bounds.width : bounds.height
    let maxDim = CGFloat(max(256, min(3072, maxDimension)))
    let scale = maxDim / max(displayWidth, displayHeight)
    let targetWidth = max(1, Int((displayWidth * scale).rounded()))
    let targetHeight = max(1, Int((displayHeight * scale).rounded()))

    let thumb = page.thumbnail(of: NSSize(width: targetWidth, height: targetHeight), for: box)
    var proposedRect = NSRect(x: 0, y: 0, width: targetWidth, height: targetHeight)
    guard let cgImage = thumb.cgImage(forProposedRect: &proposedRect, context: nil, hints: nil) else {
        return nil
    }
    return compositePdfOnWhite(cgImage, width: targetWidth, height: targetHeight)
}

private func recognizePdfOcrText(cgImage: CGImage) -> String {
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.usesLanguageCorrection = true
    if #available(macOS 13.0, *) {
        req.automaticallyDetectsLanguage = true
    } else {
        req.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US", "ja-JP", "ko-KR"]
    }
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([req])
    } catch {
        return ""
    }
    guard let observations = req.results else { return "" }

    struct OcrLine {
        let top: Double
        let left: Double
        let midY: Double
        let text: String
    }

    var lines: [OcrLine] = []
    lines.reserveCapacity(observations.count)
    for obs in observations {
        guard let candidate = obs.topCandidates(1).first else { continue }
        let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { continue }
        let bb = obs.boundingBox
        let top = 1.0 - Double(bb.origin.y + bb.size.height)
        let left = Double(bb.origin.x)
        let midY = 1.0 - Double(bb.midY)
        lines.append(OcrLine(top: top, left: left, midY: midY, text: text))
    }
    lines.sort { lhs, rhs in
        if abs(lhs.midY - rhs.midY) > 0.012 { return lhs.midY < rhs.midY }
        return lhs.left < rhs.left
    }
    // Group observations that share a visual baseline into one tab-separated row.
    var rows: [String] = []
    var currentRow: [OcrLine] = []
    var currentMidY: Double = .nan
    func flushRow() {
        guard !currentRow.isEmpty else { return }
        let sortedRow = currentRow.sorted { $0.left < $1.left }
        rows.append(sortedRow.map(\.text).joined(separator: "\t"))
        currentRow.removeAll(keepingCapacity: true)
    }
    for line in lines {
        if currentRow.isEmpty || abs(line.midY - currentMidY) <= 0.012 {
            if currentRow.isEmpty { currentMidY = line.midY }
            currentRow.append(line)
        } else {
            flushRow()
            currentMidY = line.midY
            currentRow.append(line)
        }
    }
    flushRow()
    return rows.joined(separator: "\n")
}

private func pdfStringAttribute(_ attrs: [AnyHashable: Any], _ key: PDFDocumentAttribute) -> String? {
    guard let raw = attrs[key] as? String else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
}

private func buildPdfOutlineItems(doc: PDFDocument) -> [[String: Any]] {
    guard let root = doc.outlineRoot else { return [] }
    var items: [[String: Any]] = []
    let maxItems = 500

    func pageNumber(for outline: PDFOutline) -> Int? {
        var dest: PDFDestination? = outline.destination
        if dest == nil, let goTo = outline.action as? PDFActionGoTo {
            dest = goTo.destination
        }
        guard let targetPage = dest?.page else { return nil }
        let idx = doc.index(for: targetPage)
        guard idx != NSNotFound, idx >= 0 else { return nil }
        return idx + 1
    }

    func walk(_ parent: PDFOutline, _ level: Int) {
        if level > 32 { return }
        let count = parent.numberOfChildren
        if count <= 0 { return }
        for i in 0..<count {
            if items.count >= maxItems { return }
            guard let child = parent.child(at: i) else { continue }
            let label = (child.label ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            var entry: [String: Any] = [
                "title": label.isEmpty ? "(untitled)" : label,
                "level": level,
            ]
            if let pageNum = pageNumber(for: child) {
                entry["page"] = pageNum
            }
            items.append(entry)
            walk(child, level + 1)
        }
    }

    walk(root, 1)
    return items
}

private func runPdfOpCli(requestPath: String) -> Int32 {
    let requestData: Data
    do {
        requestData = try Data(contentsOf: URL(fileURLWithPath: requestPath))
    } catch {
        writePdfOpJson(["ok": false, "error": "Failed to read PDF request JSON"])
        return 1
    }
    guard let request = (try? JSONSerialization.jsonObject(with: requestData)) as? [String: Any],
          let pdfPath = request["path"] as? String,
          !pdfPath.isEmpty else {
        writePdfOpJson(["ok": false, "error": "Invalid PDF request JSON"])
        return 1
    }

    let renderImages = (request["renderImages"] as? Bool) ?? false
    let autoVisualOnSparse = (request["autoVisualOnSparse"] as? Bool) ?? false
    let maxDimension = max(256, min(3072, (request["maxDimension"] as? Int) ?? 1568))
    let format = ((request["format"] as? String) ?? "jpeg").lowercased() == "png" ? "png" : "jpeg"
    let quality = max(1, min(100, (request["quality"] as? Int) ?? 82))
    let ocrMode = ((request["ocr"] as? String) ?? "auto").lowercased()

    let pagesProvided = request["pages"] != nil
    let requestedPages: [Int] = {
        if let raw = request["pages"] as? [Int] {
            return raw
        }
        if let raw = request["pages"] as? [NSNumber] {
            return raw.map { $0.intValue }
        }
        if let raw = request["pages"] as? [Any] {
            return raw.compactMap { ($0 as? NSNumber)?.intValue }
        }
        return []
    }()

    guard let doc = PDFDocument(url: URL(fileURLWithPath: pdfPath)) else {
        writePdfOpJson(["ok": false, "error": "Failed to open PDF document"])
        return 0
    }

    if doc.isLocked || (doc.isEncrypted && !doc.unlock(withPassword: "")) {
        writePdfOpJson([
            "ok": false,
            "encrypted": true,
            "error": "Document is password-protected / encrypted",
        ])
        return 0
    }

    let pageCount = doc.pageCount
    var output: [String: Any] = [
        "ok": true,
        "pageCount": pageCount,
        "outline": buildPdfOutlineItems(doc: doc),
    ]
    if let attrs = doc.documentAttributes {
        if let title = pdfStringAttribute(attrs, .titleAttribute) {
            output["title"] = title
        }
        if let author = pdfStringAttribute(attrs, .authorAttribute) {
            output["author"] = author
        }
        if let subject = pdfStringAttribute(attrs, .subjectAttribute) {
            output["subject"] = subject
        }
    }

    var pageResults: [[String: Any]] = []
    var seenPages = Set<Int>()
    let pagesToProcess: [Int]
    if !pagesProvided {
        if pageCount > 0 {
            pagesToProcess = Array(1...pageCount)
        } else {
            pagesToProcess = []
        }
    } else {
        pagesToProcess = requestedPages
    }

    for rawPage in pagesToProcess {
        guard pageCount > 0 else { continue }
        let pageNumber = max(1, min(pageCount, rawPage))
        if seenPages.contains(pageNumber) { continue }
        seenPages.insert(pageNumber)
        guard let page = doc.page(at: pageNumber - 1) else { continue }

        let selectableText = page.string ?? ""
        let sparse = selectableText.trimmingCharacters(in: .whitespacesAndNewlines).count < 20
        let shouldRender = renderImages || (autoVisualOnSparse && sparse)
        let shouldOcr = ocrMode == "always" || (ocrMode == "auto" && sparse)

        var pageEntry: [String: Any] = [
            "page": pageNumber,
            "text": selectableText,
            "sparse": sparse,
        ]

        if shouldRender {
            if let cgImage = renderPdfPageToCGImage(page, maxDimension: maxDimension) {
                pageEntry["width"] = cgImage.width
                pageEntry["height"] = cgImage.height
                if let encoded = encodeCGImage(cgImage, format: format, quality: quality, maxBytes: Int.max) {
                    pageEntry["imageBase64"] = encoded.data.base64EncodedString()
                    pageEntry["mimeType"] = encoded.mimeType
                }
                if shouldOcr {
                    let ocrText = recognizePdfOcrText(cgImage: cgImage)
                    pageEntry["ocrText"] = ocrText
                }
            } else if shouldOcr && sparse {
                pageEntry["ocrText"] = ""
            }
        }

        pageResults.append(pageEntry)
    }
    output["pages"] = pageResults

    writePdfOpJson(output)
    return 0
}

// MARK: - Entry Point

private func runSampleFootprintsCli() -> Int32 {
    let estimatedBytes = proc_listpids(UInt32(PROC_ALL_PIDS), 0, nil, 0)
    guard estimatedBytes > 0 else { return 1 }
    let capacity = Int(estimatedBytes) / MemoryLayout<pid_t>.stride + 128
    var pids = [pid_t](repeating: 0, count: capacity)
    let actualBytes = pids.withUnsafeMutableBytes { rawBuf -> Int32 in
        guard let base = rawBuf.baseAddress else { return -1 }
        return proc_listpids(UInt32(PROC_ALL_PIDS), 0, base, Int32(rawBuf.count))
    }
    guard actualBytes > 0 else { return 1 }
    let count = min(pids.count, Int(actualBytes) / MemoryLayout<pid_t>.stride)
    let callerUid = Darwin.getuid()
    var out = "PID MEM\n"
    out.reserveCapacity(count * 20)
    var emitted = 0
    for i in 0..<count {
        let pid = pids[i]
        if pid <= 0 { continue }
        var bsdInfo = proc_bsdinfo()
        let bsdSize = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsdInfo, Int32(MemoryLayout<proc_bsdinfo>.stride))
        if bsdSize == Int32(MemoryLayout<proc_bsdinfo>.stride), bsdInfo.pbi_uid != callerUid {
            continue
        }
        var usage = rusage_info_v2()
        let rc = withUnsafeMutablePointer(to: &usage) { ptr -> Int32 in
            ptr.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { rebound in
                // proc_pid_rusage takes `rusage_info_t *` (which is `void **`)
                return Darwin.proc_pid_rusage(pid, RUSAGE_INFO_V2, rebound)
            }
        }
        if rc == 0 {
            out.append("\(pid) \(usage.ri_phys_footprint)B\n")
            emitted += 1
        }
    }
    guard emitted > 0 else { return 1 }
    FileHandle.standardOutput.write(Data(out.utf8))
    return 0
}

@main
enum OrbisDesktopHelperMain {
    private static var signalSources: [DispatchSourceSignal] = []

    static func main() {
        if CommandLine.arguments.contains("--sample-footprints") {
            exit(runSampleFootprintsCli())
        }

        if CommandLine.arguments.contains("--self-test-encode") {
            exit(runSelfTestEncode())
        }

        if CommandLine.arguments.contains("--self-test-stage") {
            exit(runSelfTestStage())
        }

        if let pdfOpIndex = CommandLine.arguments.firstIndex(of: "--pdf-op"),
           pdfOpIndex + 1 < CommandLine.arguments.count {
            exit(runPdfOpCli(requestPath: CommandLine.arguments[pdfOpIndex + 1]))
        }

        Darwin.signal(SIGPIPE, SIG_IGN)
        fflush(stdout)
        let rawOutFd = Darwin.dup(STDOUT_FILENO)
        guard rawOutFd >= 0 else {
            fputs("Failed to duplicate stdout fd\n", stderr)
            exit(1)
        }
        _ = Darwin.dup2(STDERR_FILENO, STDOUT_FILENO)

        // Restore any `AXManualAccessibility` / `AXEnhancedUserInterface` flags left behind by a prior crashed run.
        StageAxSessionManager.shared.restoreAfterCrash()

        // Pre-warm VideoToolbox trust/CMIO anchors and ShareableContentCache asynchronously on boot so the
        // first stream.start never blocks 750-1100ms on cold SecTrustCopyAppleTrustAnchors / SCShareableContent IPC.
        DispatchQueue.global(qos: .utility).async {
            for warmCodec in [kCMVideoCodecType_H264, kCMVideoCodecType_HEVC] {
                var warmSession: VTCompressionSession?
                if VTCompressionSessionCreate(
                    allocator: kCFAllocatorDefault,
                    width: 128,
                    height: 128,
                    codecType: warmCodec,
                    encoderSpecification: nil,
                    imageBufferAttributes: nil,
                    compressedDataAllocator: nil,
                    outputCallback: nil,
                    refcon: nil,
                    compressionSessionOut: &warmSession
                ) == noErr, let s = warmSession {
                    VTCompressionSessionInvalidate(s)
                }
            }
            if #available(macOS 12.3, *), CGPreflightScreenCaptureAccess() {
                _ = ShareableContentCache.shared.fetch(forceRefresh: true)
            }
        }

        // Accessory policy avoids Dock icon / menu bar while pumping NSScreen & CGVirtualDisplay updates.
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.accessory)

        let stageQueue = DispatchQueue(label: "com.orbis.desktop.helper.stage", qos: .userInitiated)
        let packetWriter = PacketWriter(fd: rawOutFd)
        let server = HelperServer(writer: packetWriter, stageQueue: stageQueue)

        let terminateHelper = {
            server.shutdown()
            packetWriter.flushSync()
            Darwin.close(rawOutFd)
            exit(0)
        }

        signalSources = [SIGTERM, SIGINT].map { sig -> DispatchSourceSignal in
            Darwin.signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: stageQueue)
            source.setEventHandler { terminateHelper() }
            source.resume()
            return source
        }

        stageQueue.async {
            StageInput.shared.recoverStaleKeyboardSource()
            StageVirtualMic.shared.recoverStaleDefaultInput()
        }

        let stdinQueue = DispatchQueue(label: "com.orbis.desktop.helper.stdin", qos: .userInteractive)
        stdinQueue.async {
            var buffer = Data()
            var chunk = [UInt8](repeating: 0, count: 16_384)
            while true {
                let n = Darwin.read(STDIN_FILENO, &chunk, chunk.count)
                if n > 0 {
                    buffer.append(chunk, count: n)
                    while let nlIndex = buffer.firstIndex(of: 0x0A) {
                        let lineData = buffer.subdata(in: 0..<nlIndex)
                        buffer.removeSubrange(0...nlIndex)
                        if let line = String(data: lineData, encoding: .utf8) {
                            let handledFast = autoreleasepool { server.tryHandleFastLine(line) }
                            if !handledFast {
                                stageQueue.async { autoreleasepool { server.handleLine(line) } }
                            }
                        }
                    }
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    break
                }
            }
            if !buffer.isEmpty, let tail = String(data: buffer, encoding: .utf8) {
                let handledFast = autoreleasepool { server.tryHandleFastLine(tail) }
                if !handledFast {
                    stageQueue.async { autoreleasepool { server.handleLine(tail) } }
                }
            }
            stageQueue.sync { terminateHelper() }
        }

        // AppKit runloop pumps screen configuration events for CGVirtualDisplay as well as AXObserver & NSWorkspace.
        NSApp.run()
    }
}
