import AudioToolbox
import CoreAudio
import Darwin
import Foundation

// MARK: - POSIX Shared Memory Header (Shared with OrbisVirtualMic.driver)

@_silgen_name("__shm_open")
private func darwinShmOpen(_ name: UnsafePointer<CChar>, _ oflag: Int32, _ mode: Int32) -> Int32

private let kOrbisMicShmName = "/orbis_virtual_mic_v1"
private let kOrbisMicShmMagic: UInt32 = 0x4F52_424D // "ORBM"
private let kOrbisMicShmVersion: UInt32 = 1
private let kOrbisMicShmCapacityFrames: Int = 65_536 // Power of 2 (~1.36s @ 48kHz stereo)
private let kOrbisMicShmHeaderBytes: Int = 64
private let kOrbisMicShmTotalBytes: Int = kOrbisMicShmHeaderBytes + kOrbisMicShmCapacityFrames * 2 * MemoryLayout<Float>.size

private struct OrbisMicShmHeader {
    var magic: UInt32
    var version: UInt32
    var active: UInt32
    var sampleRate: UInt32
    var writeFrame: UInt64
    var lastWriteNanos: UInt64
    var reserved0: UInt64
    var reserved1: UInt64
    var reserved2: UInt64
    var reserved3: UInt64
}

// MARK: - Real-Time Preallocated Audio Ring Buffer (Zero Allocation in Render Callback)

private final class VirtualMicRingStorage {
    let capacityFrames: Int
    let samplesL: UnsafeMutablePointer<Float>
    let samplesR: UnsafeMutablePointer<Float>
    let unfairLock: UnsafeMutablePointer<os_unfair_lock_s>

    var readIndex: Int = 0
    var writeIndex: Int = 0
    var count: Int = 0
    var priming: Bool = true
    var lastSampleL: Float = 0
    var lastSampleR: Float = 0
    var fadeOutRemaining: Int = 0
    var fadeInRemaining: Int = 0
    var flushingSilenceFrames: Int = 0
    var totalPushedFrames: UInt64 = 0
    var totalRenderedActiveFrames: UInt64 = 0
    var renderedPeak: Float = 0

    // Jitter cushion parameters (in device frames, ~48kHz)
    let minStartFrames: Int = 1440    // 30ms startup cushion
    let maxBufferFrames: Int = 6720   // 140ms max latency cap before gentle catch-up
    let targetCatchupFrames: Int = 2400 // 50ms post-catch-up cushion

    init(capacityFrames: Int = 65_536) {
        self.capacityFrames = capacityFrames
        self.samplesL = UnsafeMutablePointer<Float>.allocate(capacity: capacityFrames)
        self.samplesR = UnsafeMutablePointer<Float>.allocate(capacity: capacityFrames)
        self.samplesL.initialize(repeating: 0, count: capacityFrames)
        self.samplesR.initialize(repeating: 0, count: capacityFrames)
        self.unfairLock = UnsafeMutablePointer<os_unfair_lock_s>.allocate(capacity: 1)
        self.unfairLock.initialize(to: os_unfair_lock_s())
    }

    deinit {
        unfairLock.deinitialize(count: 1)
        unfairLock.deallocate()
        samplesL.deinitialize(count: capacityFrames)
        samplesL.deallocate()
        samplesR.deinitialize(count: capacityFrames)
        samplesR.deallocate()
    }

    func reset() {
        os_unfair_lock_lock(unfairLock)
        readIndex = 0
        writeIndex = 0
        count = 0
        priming = true
        lastSampleL = 0
        lastSampleR = 0
        fadeOutRemaining = 0
        fadeInRemaining = 0
        flushingSilenceFrames = 0
        totalPushedFrames = 0
        totalRenderedActiveFrames = 0
        renderedPeak = 0
        os_unfair_lock_unlock(unfairLock)
    }

    func armSilenceFlush(frames: Int = 2400) {
        os_unfair_lock_lock(unfairLock)
        readIndex = 0
        writeIndex = 0
        count = 0
        priming = true
        flushingSilenceFrames = frames
        os_unfair_lock_unlock(unfairLock)
    }

    func pushStereo(left: UnsafeBufferPointer<Float>, right: UnsafeBufferPointer<Float>, frames: Int) {
        guard frames > 0 else { return }
        os_unfair_lock_lock(unfairLock)
        flushingSilenceFrames = 0

        // Latency cap: if network burst pushed buffered audio above 140ms, trim oldest frames down to 50ms
        if count + frames > maxBufferFrames {
            let desiredBeforePush = max(0, targetCatchupFrames - min(frames, targetCatchupFrames))
            if count > desiredBeforePush {
                let drop = count - desiredBeforePush
                readIndex = (readIndex + drop) % capacityFrames
                count -= drop
                fadeInRemaining = 96
            }
        }

        let writable = min(frames, capacityFrames - count)
        var w = writeIndex
        for i in 0..<writable {
            samplesL[w] = left[i]
            samplesR[w] = right[i]
            w += 1
            if w == capacityFrames { w = 0 }
        }
        writeIndex = w
        count += writable
        totalPushedFrames &+= UInt64(writable)

        if priming && count >= minStartFrames {
            priming = false
            fadeInRemaining = 160
        }
        os_unfair_lock_unlock(unfairLock)
    }
}

private func virtualMicHALRenderCallback(
    inRefCon: UnsafeMutableRawPointer,
    ioActionFlags: UnsafeMutablePointer<AudioUnitRenderActionFlags>,
    inTimeStamp: UnsafePointer<AudioTimeStamp>,
    inBusNumber: UInt32,
    inNumberFrames: UInt32,
    ioData: UnsafeMutablePointer<AudioBufferList>?
) -> OSStatus {
    guard let ioData else { return noErr }
    let storage = Unmanaged<VirtualMicRingStorage>.fromOpaque(inRefCon).takeUnretainedValue()
    let frames = Int(inNumberFrames)
    let abl = UnsafeMutableAudioBufferListPointer(ioData)

    os_unfair_lock_lock(storage.unfairLock)
    let available = storage.priming ? 0 : storage.count
    let take = min(frames, available)
    if take > 0 {
        storage.totalRenderedActiveFrames &+= UInt64(take)
    }

    if abl.count >= 2 {
        // Non-interleaved Float32 buffers (ch0 = Left, ch1 = Right, ch2+ = zero)
        let outL = abl[0].mData?.assumingMemoryBound(to: Float.self)
        let outR = abl[1].mData?.assumingMemoryBound(to: Float.self)
        var r = storage.readIndex
        let cap = storage.capacityFrames
        for i in 0..<take {
            var sL = storage.samplesL[r]
            var sR = storage.samplesR[r]
            r += 1
            if r == cap { r = 0 }
            if storage.fadeInRemaining > 0 {
                let gain = 1.0 - (Float(storage.fadeInRemaining) / 160.0)
                sL *= gain
                sR *= gain
                storage.fadeInRemaining -= 1
            }
            outL?[i] = sL
            outR?[i] = sR
            if abs(sL) > storage.renderedPeak { storage.renderedPeak = abs(sL) }
            storage.lastSampleL = sL
            storage.lastSampleR = sR
        }
        storage.readIndex = r
        storage.count -= take

        if take < frames {
            storage.priming = true
            var curL = storage.lastSampleL
            var curR = storage.lastSampleR
            for i in take..<frames {
                curL *= 0.88
                curR *= 0.88
                if abs(curL) < 1e-5 { curL = 0 }
                if abs(curR) < 1e-5 { curR = 0 }
                outL?[i] = curL
                outR?[i] = curR
            }
            storage.lastSampleL = curL
            storage.lastSampleR = curR
        }
        if abl.count > 2 {
            for b in 2..<abl.count {
                if let ptr = abl[b].mData {
                    memset(ptr, 0, Int(abl[b].mDataByteSize))
                }
            }
        }
    } else if abl.count == 1, let bufData = abl[0].mData?.assumingMemoryBound(to: Float.self) {
        // Interleaved Float32 buffer (1ch, 2ch, or Nch)
        let chs = max(1, Int(abl[0].mNumberChannels))
        var r = storage.readIndex
        let cap = storage.capacityFrames
        for i in 0..<take {
            var sL = storage.samplesL[r]
            var sR = storage.samplesR[r]
            r += 1
            if r == cap { r = 0 }
            if storage.fadeInRemaining > 0 {
                let gain = 1.0 - (Float(storage.fadeInRemaining) / 160.0)
                sL *= gain
                sR *= gain
                storage.fadeInRemaining -= 1
            }
            let base = i * chs
            bufData[base] = sL
            if abs(sL) > storage.renderedPeak { storage.renderedPeak = abs(sL) }
            if chs >= 2 { bufData[base + 1] = sR }
            if chs > 2 {
                for c in 2..<chs { bufData[base + c] = 0 }
            }
            storage.lastSampleL = sL
            storage.lastSampleR = sR
        }
        storage.readIndex = r
        storage.count -= take

        if take < frames {
            storage.priming = true
            var curL = storage.lastSampleL
            var curR = storage.lastSampleR
            for i in take..<frames {
                curL *= 0.88
                curR *= 0.88
                if abs(curL) < 1e-5 { curL = 0 }
                if abs(curR) < 1e-5 { curR = 0 }
                let base = i * chs
                bufData[base] = curL
                if chs >= 2 { bufData[base + 1] = curR }
                if chs > 2 {
                    for c in 2..<chs { bufData[base + c] = 0 }
                }
            }
            storage.lastSampleL = curL
            storage.lastSampleR = curR
        }
    }

    if storage.flushingSilenceFrames > 0 {
        storage.flushingSilenceFrames = max(0, storage.flushingSilenceFrames - frames)
    }
    if take == 0 && abs(storage.lastSampleL) < 1e-5 && abs(storage.lastSampleR) < 1e-5 {
        ioActionFlags.pointee.insert(.unitRenderAction_OutputIsSilence)
    }
    os_unfair_lock_unlock(storage.unfairLock)
    return noErr
}

// MARK: - StageVirtualMic Controller

final class StageVirtualMic {
    static let shared = StageVirtualMic()

    private enum BackendKind {
        case nativeShm
        case halOutputLoopback
    }

    private struct CandidateDevice {
        let id: AudioDeviceID
        let uid: String
        let name: String
        let inputChannels: Int
        let outputChannels: Int
        let nominalSampleRate: Double
        let backend: BackendKind
    }

    private static let imaIndexTable: [Int] = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8]
    private static let imaStepTable: [Int] = [
        7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
        50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
        253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
        1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
        3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
        11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
        32767,
    ]

    private let lock = NSLock()
    private let ringStorage = VirtualMicRingStorage(capacityFrames: 65_536)
    private var active: Bool = false
    private var activeDevice: CandidateDevice?
    private var audioUnit: AudioComponentInstance?
    private var targetSampleRate: Double = 48_000.0
    private var previousDefaultInputUid: String?

    // POSIX shared memory state (when OrbisVirtualMic.driver is installed)
    private var shmFd: Int32 = -1
    private var shmPtr: UnsafeMutableRawPointer?

    // Stateful linear resampler across packet boundaries
    private var resamplePhase: Double = 0.0
    private var hasPrevInputSample: Bool = false
    private var prevInputL: Float = 0.0
    private var prevInputR: Float = 0.0
    private var decodeScratchL = [Float]()
    private var decodeScratchR = [Float]()
    private var resampledScratchL = [Float]()
    private var resampledScratchR = [Float]()

    private var journalURL: URL {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return home.appendingPathComponent(".orbis/virtual-mic-journal.json")
    }

    private init() {}

    // MARK: - Crash-Safe Default Input Recovery

    func recoverStaleDefaultInput() {
        lock.lock()
        defer { lock.unlock() }
        guard let data = try? Data(contentsOf: journalURL),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return
        }
        let prevUid = (obj["previousInputUid"] as? String) ?? ""
        let virtualUid = (obj["virtualMicUid"] as? String) ?? ""
        if let curDefault = Self.getDefaultInputDevice(),
           let curUid = Self.copyDeviceString(curDefault, selector: kAudioDevicePropertyDeviceUID),
           curUid == virtualUid,
           !prevUid.isEmpty,
           let restoreId = Self.findInputDeviceByUid(prevUid) {
            _ = Self.setDefaultInputDevice(restoreId)
        }
        try? FileManager.default.removeItem(at: journalURL)
    }

    // MARK: - Probe & Configure

    private static func bundledOrbisDriverURL() -> URL? {
        let exePath = (CommandLine.arguments.first ?? Bundle.main.executablePath ?? "")
        guard !exePath.isEmpty else { return nil }
        let exeURL = URL(fileURLWithPath: exePath).resolvingSymlinksInPath()
        let macOSDir = exeURL.deletingLastPathComponent()
        let candidates = [
            macOSDir.deletingLastPathComponent().appendingPathComponent("Resources/drivers/OrbisVirtualMic.driver"),
            macOSDir.appendingPathComponent("drivers/OrbisVirtualMic.driver"),
        ]
        for url in candidates {
            let bin = url.appendingPathComponent("Contents/MacOS/OrbisVirtualMic").path
            if FileManager.default.isExecutableFile(atPath: bin) {
                return url
            }
        }
        return nil
    }

    private static func installBundledOrbisDriverIfNeeded() -> Bool {
        guard let srcURL = bundledOrbisDriverURL() else { return false }
        let dstPath = "/Library/Audio/Plug-Ins/HAL/OrbisVirtualMic.driver"
        let fm = FileManager.default

        // Fast non-interactive path if /Library/Audio/Plug-Ins/HAL is writable
        if fm.isWritableFile(atPath: "/Library/Audio/Plug-Ins/HAL") {
            try? fm.removeItem(atPath: dstPath)
            if (try? fm.copyItem(atPath: srcURL.path, toPath: dstPath)) != nil {
                let p = Process()
                p.executableURL = URL(fileURLWithPath: "/usr/bin/killall")
                p.arguments = ["coreaudiod"]
                try? p.run()
                p.waitUntilExit()
            }
        } else {
            // Standard macOS administrator prompt once on first activation (Touch ID / password)
            let escapedSrc = srcURL.path.replacingOccurrences(of: "'", with: "'\\''")
            let shellCmd = "/bin/rm -rf '/Library/Audio/Plug-Ins/HAL/OrbisVirtualMic.driver' && /usr/bin/ditto '\(escapedSrc)' '/Library/Audio/Plug-Ins/HAL/OrbisVirtualMic.driver' && /usr/sbin/chown -R root:wheel '/Library/Audio/Plug-Ins/HAL/OrbisVirtualMic.driver' && /bin/chmod -R 755 '/Library/Audio/Plug-Ins/HAL/OrbisVirtualMic.driver' && /usr/bin/killall coreaudiod"
            let escapedApple = shellCmd
                .replacingOccurrences(of: "\\", with: "\\\\")
                .replacingOccurrences(of: "\"", with: "\\\"")
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            proc.arguments = [
                "-e",
                "do shell script \"\(escapedApple)\" with prompt \"Orbis 需要一次性安装自研虚拟麦克风驱动（Orbis Virtual Microphone）以支持手机作为电脑麦克风。\" with administrator privileges",
            ]
            do {
                try proc.run()
                proc.waitUntilExit()
                if proc.terminationStatus != 0 {
                    return false
                }
            } catch {
                return false
            }
        }

        for _ in 0..<25 {
            if discoverBestVirtualMicDevice() != nil {
                return true
            }
            Thread.sleep(forTimeInterval: 0.1)
        }
        return discoverBestVirtualMicDevice() != nil
    }

    func probeCapability() -> (supported: Bool, deviceName: String?) {
        if let dev = Self.discoverBestVirtualMicDevice() {
            return (true, dev.name)
        }
        if Self.bundledOrbisDriverURL() != nil {
            return (true, "Orbis Virtual Microphone")
        }
        return (false, nil)
    }

    func configure(enabled: Bool) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }

        if !enabled {
            os_unfair_lock_lock(ringStorage.unfairLock)
            let pushed = ringStorage.totalPushedFrames
            let rendered = ringStorage.totalRenderedActiveFrames
            let peak = ringStorage.renderedPeak
            os_unfair_lock_unlock(ringStorage.unfairLock)
            stopLocked()
            return [
                "ok": true,
                "active": false,
                "pushedFrames": pushed,
                "renderedFrames": rendered,
                "renderedPeak": Double(peak),
            ]
        }

        if active, let dev = activeDevice {
            return [
                "ok": true,
                "active": true,
                "deviceName": dev.name,
            ]
        }

        var resolvedDev = Self.discoverBestVirtualMicDevice()
        if resolvedDev == nil, Self.bundledOrbisDriverURL() != nil {
            _ = Self.installBundledOrbisDriverIfNeeded()
            resolvedDev = Self.discoverBestVirtualMicDevice()
        }
        guard let dev = resolvedDev else {
            return [
                "ok": false,
                "active": false,
                "error": "virtual_mic_driver_not_found",
            ]
        }

        ringStorage.reset()
        resamplePhase = 0.0
        hasPrevInputSample = false
        prevInputL = 0.0
        prevInputR = 0.0
        targetSampleRate = dev.nominalSampleRate > 8_000 ? dev.nominalSampleRate : 48_000.0

        switch dev.backend {
        case .nativeShm:
            guard startNativeShmLocked(sampleRate: UInt32(targetSampleRate.rounded())) else {
                return [
                    "ok": false,
                    "active": false,
                    "error": "virtual_mic_shm_open_failed",
                ]
            }
        case .halOutputLoopback:
            if let err = startHalOutputLoopbackLocked(device: dev) {
                return [
                    "ok": false,
                    "active": false,
                    "error": err,
                ]
            }
        }

        // Record previous system default input device (if any) and switch default input to our virtual mic!
        if let curDefault = Self.getDefaultInputDevice(),
           curDefault != kAudioObjectUnknown,
           let curUid = Self.copyDeviceString(curDefault, selector: kAudioDevicePropertyDeviceUID),
           curUid != dev.uid {
            previousDefaultInputUid = curUid
            persistJournal(previousUid: curUid, virtualUid: dev.uid)
        }
        _ = Self.setDefaultInputDevice(dev.id)

        active = true
        activeDevice = dev
        return [
            "ok": true,
            "active": true,
            "deviceName": dev.name,
        ]
    }

    func teardown() {
        lock.lock()
        defer { lock.unlock() }
        stopLocked()
    }

    // MARK: - Fast Packet Ingestion ("ORBA" 16B header + IMA ADPCM / PCM16LE)

    func ingestOrbaBase64(_ base64: String) {
        guard let data = Data(base64Encoded: base64, options: .ignoreUnknownCharacters) else {
            return
        }
        ingestOrbaPacket(data)
    }

    func ingestOrbaPacket(_ data: Data) {
        guard data.count > 16, data.count <= 16_384 else { return }
        lock.lock()
        defer { lock.unlock() }
        guard active, let dev = activeDevice else { return }

        let parsed: (sr: Int, frames: Int)? = data.withUnsafeBytes { rawBuf -> (Int, Int)? in
            guard let ptr = rawBuf.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return nil }
            guard ptr[0] == 0x4F, ptr[1] == 0x52, ptr[2] == 0x42, ptr[3] == 0x41 else { return nil } // "ORBA"
            let codec = ptr[4]
            let channels = Int(ptr[5])
            guard (codec == 1 || codec == 2), (channels == 1 || channels == 2) else { return nil }
            let srDiv100 = (Int(ptr[6]) << 8) | Int(ptr[7])
            let sampleFrames = (Int(ptr[8]) << 8) | Int(ptr[9])
            guard srDiv100 >= 80, srDiv100 <= 1920, sampleFrames >= 1, sampleFrames <= 8192 else { return nil }
            let payloadLen = data.count - 16
            let payload = ptr.advanced(by: 16)

            if decodeScratchL.count < sampleFrames {
                decodeScratchL = [Float](repeating: 0, count: sampleFrames)
                decodeScratchR = [Float](repeating: 0, count: sampleFrames)
            }

            let inv32768: Float = 1.0 / 32768.0
            if codec == 1 {
                if channels == 1 {
                    let needed = 4 + (sampleFrames + 1) / 2
                    guard payloadLen >= needed else { return nil }
                    var pred = Int(Int16(bitPattern: UInt16(payload[0]) | (UInt16(payload[1]) << 8)))
                    var idx = min(88, max(0, Int(payload[2])))
                    for i in 0..<sampleFrames {
                        let b = Int(payload[4 + (i >> 1)])
                        let nib = (i & 1) == 0 ? (b & 0x0F) : ((b >> 4) & 0x0F)
                        let s = Float(Self.decodeImaNibble(nib, predictor: &pred, stepIndex: &idx)) * inv32768
                        decodeScratchL[i] = s
                        decodeScratchR[i] = s
                    }
                } else {
                    let needed = 8 + sampleFrames
                    guard payloadLen >= needed else { return nil }
                    var predL = Int(Int16(bitPattern: UInt16(payload[0]) | (UInt16(payload[1]) << 8)))
                    var idxL = min(88, max(0, Int(payload[2])))
                    var predR = Int(Int16(bitPattern: UInt16(payload[4]) | (UInt16(payload[5]) << 8)))
                    var idxR = min(88, max(0, Int(payload[6])))
                    for i in 0..<sampleFrames {
                        let b = Int(payload[8 + i])
                        decodeScratchL[i] = Float(Self.decodeImaNibble(b & 0x0F, predictor: &predL, stepIndex: &idxL)) * inv32768
                        decodeScratchR[i] = Float(Self.decodeImaNibble((b >> 4) & 0x0F, predictor: &predR, stepIndex: &idxR)) * inv32768
                    }
                }
            } else {
                let needed = sampleFrames * channels * 2
                guard payloadLen >= needed else { return nil }
                if channels == 1 {
                    for i in 0..<sampleFrames {
                        let lo = UInt16(payload[i * 2])
                        let hi = UInt16(payload[i * 2 + 1]) << 8
                        let s = Float(Int16(bitPattern: lo | hi)) * inv32768
                        decodeScratchL[i] = s
                        decodeScratchR[i] = s
                    }
                } else {
                    for i in 0..<sampleFrames {
                        let base = i * 4
                        let sL = Float(Int16(bitPattern: UInt16(payload[base]) | (UInt16(payload[base + 1]) << 8))) * inv32768
                        let sR = Float(Int16(bitPattern: UInt16(payload[base + 2]) | (UInt16(payload[base + 3]) << 8))) * inv32768
                        decodeScratchL[i] = sL
                        decodeScratchR[i] = sR
                    }
                }
            }
            return (srDiv100 * 100, sampleFrames)
        }

        guard let (inRate, inFrames) = parsed else { return }

        let outFrames: Int
        if abs(Double(inRate) - targetSampleRate) < 1.0 {
            outFrames = inFrames
            if resampledScratchL.count < outFrames {
                resampledScratchL = [Float](repeating: 0, count: outFrames)
                resampledScratchR = [Float](repeating: 0, count: outFrames)
            }
            for i in 0..<outFrames {
                resampledScratchL[i] = decodeScratchL[i]
                resampledScratchR[i] = decodeScratchR[i]
            }
            prevInputL = decodeScratchL[inFrames - 1]
            prevInputR = decodeScratchR[inFrames - 1]
            hasPrevInputSample = true
        } else {
            outFrames = resampleLinearLocked(inRate: Double(inRate), inFrames: inFrames, outRate: targetSampleRate)
        }
        guard outFrames > 0 else { return }

        switch dev.backend {
        case .nativeShm:
            writeFramesToShmLocked(outFrames: outFrames)
        case .halOutputLoopback:
            resampledScratchL.withUnsafeBufferPointer { bufL in
                resampledScratchR.withUnsafeBufferPointer { bufR in
                    ringStorage.pushStereo(left: bufL, right: bufR, frames: outFrames)
                }
            }
        }
    }

    // MARK: - Resampler & IMA ADPCM Helpers

    private static func decodeImaNibble(_ code: Int, predictor: inout Int, stepIndex: inout Int) -> Int {
        let step = imaStepTable[stepIndex]
        var vpdiff = step >> 3
        if (code & 4) != 0 { vpdiff += step }
        if (code & 2) != 0 { vpdiff += step >> 1 }
        if (code & 1) != 0 { vpdiff += step >> 2 }
        var pred = (code & 8) != 0 ? (predictor - vpdiff) : (predictor + vpdiff)
        if pred > 32767 { pred = 32767 }
        else if pred < -32768 { pred = -32768 }
        predictor = pred
        var nextIdx = stepIndex + imaIndexTable[code & 0x0F]
        if nextIdx < 0 { nextIdx = 0 }
        else if nextIdx > 88 { nextIdx = 88 }
        stepIndex = nextIdx
        return pred
    }

    private func resampleLinearLocked(inRate: Double, inFrames: Int, outRate: Double) -> Int {
        guard inFrames > 0, inRate > 0, outRate > 0 else { return 0 }
        if !hasPrevInputSample {
            prevInputL = decodeScratchL[0]
            prevInputR = decodeScratchR[0]
            hasPrevInputSample = true
            resamplePhase = 0.0
        }
        let step = inRate / outRate
        let maxEst = Int(ceil(Double(inFrames + 2) * (outRate / inRate))) + 4
        if resampledScratchL.count < maxEst {
            resampledScratchL = [Float](repeating: 0, count: maxEst)
            resampledScratchR = [Float](repeating: 0, count: maxEst)
        }
        var pos = resamplePhase
        var outIdx = 0
        let limit = Double(inFrames)
        while pos < limit && outIdx < maxEst {
            let i0 = Int(floor(pos))
            let frac = Float(pos - floor(pos))
            let s0L: Float
            let s0R: Float
            let s1L: Float
            let s1R: Float
            if i0 < 0 {
                s0L = prevInputL
                s0R = prevInputR
                s1L = decodeScratchL[0]
                s1R = decodeScratchR[0]
            } else if i0 + 1 < inFrames {
                s0L = decodeScratchL[i0]
                s0R = decodeScratchR[i0]
                s1L = decodeScratchL[i0 + 1]
                s1R = decodeScratchR[i0 + 1]
            } else {
                s0L = decodeScratchL[inFrames - 1]
                s0R = decodeScratchR[inFrames - 1]
                s1L = s0L
                s1R = s0R
            }
            resampledScratchL[outIdx] = s0L + (s1L - s0L) * frac
            resampledScratchR[outIdx] = s0R + (s1R - s0R) * frac
            outIdx += 1
            pos += step
        }
        resamplePhase = pos - limit
        prevInputL = decodeScratchL[inFrames - 1]
        prevInputR = decodeScratchR[inFrames - 1]
        return outIdx
    }

    // MARK: - Native POSIX Shared Memory Backend (`OrbisVirtualMic.driver`)

    private static func monotonicNanos() -> UInt64 {
        var info = mach_timebase_info_data_t()
        mach_timebase_info(&info)
        let ticks = mach_absolute_time()
        return (ticks / UInt64(max(1, info.denom))) * UInt64(info.numer) +
            ((ticks % UInt64(max(1, info.denom))) * UInt64(info.numer)) / UInt64(max(1, info.denom))
    }

    private func startNativeShmLocked(sampleRate: UInt32) -> Bool {
        closeShmLocked()
        let fd = kOrbisMicShmName.withCString { cName -> Int32 in
            return darwinShmOpen(cName, O_CREAT | O_RDWR, Int32(0o666))
        }
        guard fd >= 0 else { return false }
        _ = fchmod(fd, mode_t(0o666))
        if ftruncate(fd, off_t(kOrbisMicShmTotalBytes)) != 0 {
            // If already created and sized by coreaudiod, ignore ftruncate EACCES/EINVAL if stat size >= totalBytes
            var st = stat()
            if fstat(fd, &st) != 0 || Int(st.st_size) < kOrbisMicShmTotalBytes {
                Darwin.close(fd)
                return false
            }
        }
        guard let mapped = mmap(nil, kOrbisMicShmTotalBytes, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0),
              mapped != MAP_FAILED else {
            Darwin.close(fd)
            return false
        }
        memset(mapped, 0, kOrbisMicShmTotalBytes)
        let hdr = mapped.assumingMemoryBound(to: OrbisMicShmHeader.self)
        hdr.pointee.magic = kOrbisMicShmMagic
        hdr.pointee.version = kOrbisMicShmVersion
        hdr.pointee.sampleRate = sampleRate
        hdr.pointee.writeFrame = 0
        hdr.pointee.lastWriteNanos = Self.monotonicNanos()
        OSMemoryBarrier()
        hdr.pointee.active = 1
        shmFd = fd
        shmPtr = mapped
        return true
    }

    private func writeFramesToShmLocked(outFrames: Int) {
        guard let mapped = shmPtr, outFrames > 0 else { return }
        let hdr = mapped.assumingMemoryBound(to: OrbisMicShmHeader.self)
        let dataPtr = mapped.advanced(by: kOrbisMicShmHeaderBytes).assumingMemoryBound(to: Float.self)
        var wf = hdr.pointee.writeFrame
        let mask = UInt64(kOrbisMicShmCapacityFrames - 1)
        for i in 0..<outFrames {
            let slot = Int(wf & mask) * 2
            dataPtr[slot] = resampledScratchL[i]
            dataPtr[slot + 1] = resampledScratchR[i]
            wf &+= 1
        }
        OSMemoryBarrier()
        hdr.pointee.writeFrame = wf
        hdr.pointee.lastWriteNanos = Self.monotonicNanos()
        hdr.pointee.active = 1
    }

    private func closeShmLocked() {
        if let mapped = shmPtr {
            let hdr = mapped.assumingMemoryBound(to: OrbisMicShmHeader.self)
            hdr.pointee.active = 0
            hdr.pointee.lastWriteNanos = 0
            OSMemoryBarrier()
            munmap(mapped, kOrbisMicShmTotalBytes)
            shmPtr = nil
        }
        if shmFd >= 0 {
            Darwin.close(shmFd)
            shmFd = -1
        }
    }

    // MARK: - HALOutput AudioUnit Backend (`BlackHole 2ch` / Virtual Loopback)

    private func startHalOutputLoopbackLocked(device: CandidateDevice) -> String? {
        stopAudioUnitLocked()

        var desc = AudioComponentDescription(
            componentType: kAudioUnitType_Output,
            componentSubType: kAudioUnitSubType_HALOutput,
            componentManufacturer: kAudioUnitManufacturer_Apple,
            componentFlags: 0,
            componentFlagsMask: 0
        )
        guard let comp = AudioComponentFindNext(nil, &desc) else {
            return "hal_output_component_missing"
        }
        var unit: AudioComponentInstance?
        guard AudioComponentInstanceNew(comp, &unit) == noErr, let au = unit else {
            return "hal_output_instance_failed"
        }

        var disableIO: UInt32 = 0
        var enableIO: UInt32 = 1
        _ = AudioUnitSetProperty(
            au,
            kAudioOutputUnitProperty_EnableIO,
            kAudioUnitScope_Input,
            1,
            &disableIO,
            UInt32(MemoryLayout<UInt32>.size)
        )
        _ = AudioUnitSetProperty(
            au,
            kAudioOutputUnitProperty_EnableIO,
            kAudioUnitScope_Output,
            0,
            &enableIO,
            UInt32(MemoryLayout<UInt32>.size)
        )

        var devId = device.id
        let setDevStatus = AudioUnitSetProperty(
            au,
            kAudioOutputUnitProperty_CurrentDevice,
            kAudioUnitScope_Global,
            0,
            &devId,
            UInt32(MemoryLayout<AudioDeviceID>.size)
        )
        if setDevStatus != noErr {
            AudioComponentInstanceDispose(au)
            return "hal_bind_device_failed_\(setDevStatus)"
        }

        // Ensure virtual loopback device input & output master channels are unmuted and at unity gain (1.0)
        for scope in [kAudioDevicePropertyScopeOutput, kAudioDevicePropertyScopeInput] {
            for el: UInt32 in [0, 1, 2] {
                var muteAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyMute, mScope: scope, mElement: el)
                if AudioObjectHasProperty(devId, &muteAddr) {
                    var unmute: UInt32 = 0
                    _ = AudioObjectSetPropertyData(devId, &muteAddr, 0, nil, UInt32(MemoryLayout<UInt32>.size), &unmute)
                }
                var volAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyVolumeScalar, mScope: scope, mElement: el)
                if AudioObjectHasProperty(devId, &volAddr) {
                    var unity: Float32 = 1.0
                    _ = AudioObjectSetPropertyData(devId, &volAddr, 0, nil, UInt32(MemoryLayout<Float32>.size), &unity)
                }
            }
        }

        // Request 256-frame (~5.3ms @ 48kHz) low-latency buffer on the virtual loopback device
        var preferredFrames: UInt32 = 256
        var pfAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyBufferFrameSize,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        _ = AudioObjectSetPropertyData(devId, &pfAddr, 0, nil, UInt32(MemoryLayout<UInt32>.size), &preferredFrames)

        let sr = device.nominalSampleRate > 8_000 ? device.nominalSampleRate : 48_000.0
        targetSampleRate = sr
        var asbd = AudioStreamBasicDescription(
            mSampleRate: sr,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked | kAudioFormatFlagIsNonInterleaved,
            mBytesPerPacket: 4,
            mFramesPerPacket: 1,
            mBytesPerFrame: 4,
            mChannelsPerFrame: 2,
            mBitsPerChannel: 32,
            mReserved: 0
        )
        let fmtStatus = AudioUnitSetProperty(
            au,
            kAudioUnitProperty_StreamFormat,
            kAudioUnitScope_Input,
            0,
            &asbd,
            UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        )
        if fmtStatus != noErr {
            // Fallback to interleaved 2-channel Float32
            asbd.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked
            asbd.mBytesPerPacket = 8
            asbd.mBytesPerFrame = 8
            let altStatus = AudioUnitSetProperty(
                au,
                kAudioUnitProperty_StreamFormat,
                kAudioUnitScope_Input,
                0,
                &asbd,
                UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
            )
            if altStatus != noErr {
                AudioComponentInstanceDispose(au)
                return "hal_stream_format_failed_\(altStatus)"
            }
        }

        var cbStruct = AURenderCallbackStruct(
            inputProc: virtualMicHALRenderCallback,
            inputProcRefCon: Unmanaged.passUnretained(ringStorage).toOpaque()
        )
        let cbStatus = AudioUnitSetProperty(
            au,
            kAudioUnitProperty_SetRenderCallback,
            kAudioUnitScope_Input,
            0,
            &cbStruct,
            UInt32(MemoryLayout<AURenderCallbackStruct>.size)
        )
        if cbStatus != noErr {
            AudioComponentInstanceDispose(au)
            return "hal_render_callback_failed_\(cbStatus)"
        }

        let initStatus = AudioUnitInitialize(au)
        if initStatus != noErr {
            AudioComponentInstanceDispose(au)
            return "hal_initialize_failed_\(initStatus)"
        }

        let startStatus = AudioOutputUnitStart(au)
        if startStatus != noErr {
            AudioUnitUninitialize(au)
            AudioComponentInstanceDispose(au)
            return "hal_start_failed_\(startStatus)"
        }

        audioUnit = au
        return nil
    }

    private func stopAudioUnitLocked() {
        guard let au = audioUnit else { return }
        // Flush ~30ms of silence through BlackHole's ring buffer before stopping so no non-zero sample sticks!
        ringStorage.armSilenceFlush(frames: 1536)
        Thread.sleep(forTimeInterval: 0.035)
        _ = AudioOutputUnitStop(au)
        _ = AudioUnitUninitialize(au)
        _ = AudioComponentInstanceDispose(au)
        audioUnit = nil
        ringStorage.reset()
    }

    private func stopLocked() {
        stopAudioUnitLocked()
        closeShmLocked()

        if let prevUid = previousDefaultInputUid,
           let curActive = activeDevice {
            if let curDefault = Self.getDefaultInputDevice(),
               let curUid = Self.copyDeviceString(curDefault, selector: kAudioDevicePropertyDeviceUID),
               curUid == curActive.uid,
               let restoreId = Self.findInputDeviceByUid(prevUid) {
                _ = Self.setDefaultInputDevice(restoreId)
            }
        }
        previousDefaultInputUid = nil
        activeDevice = nil
        active = false
        try? FileManager.default.removeItem(at: journalURL)
    }

    private func persistJournal(previousUid: String, virtualUid: String) {
        let dir = journalURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let dict: [String: Any] = [
            "previousInputUid": previousUid,
            "virtualMicUid": virtualUid,
            "updatedAtMs": Int64(Date().timeIntervalSince1970 * 1000),
        ]
        if let json = try? JSONSerialization.data(withJSONObject: dict, options: [.prettyPrinted]) {
            try? json.write(to: journalURL, options: .atomic)
        }
    }

    // MARK: - CoreAudio Hardware Enumeration & Default Input Switching

    private static func enumerateAllAudioDevices() -> [AudioDeviceID] {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr,
              size >= UInt32(MemoryLayout<AudioDeviceID>.size) else {
            return []
        }
        let count = Int(size) / MemoryLayout<AudioDeviceID>.size
        var ids = [AudioDeviceID](repeating: 0, count: count)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else {
            return []
        }
        return ids
    }

    private static func copyDeviceString(_ id: AudioDeviceID, selector: AudioObjectPropertySelector) -> String? {
        var addr = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        guard AudioObjectHasProperty(id, &addr) else { return nil }
        var unmanaged: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let status = withUnsafeMutablePointer(to: &unmanaged) { ptr in
            AudioObjectGetPropertyData(id, &addr, 0, nil, &size, ptr)
        }
        guard status == noErr, let cf = unmanaged?.takeRetainedValue() else { return nil }
        return cf as String
    }

    private static func countDeviceChannels(_ id: AudioDeviceID, scope: AudioObjectPropertyScope) -> Int {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreamConfiguration,
            mScope: scope,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(id, &addr, 0, nil, &size) == noErr,
              size >= UInt32(MemoryLayout<AudioBufferList>.size) else {
            return 0
        }
        let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { raw.deallocate() }
        let ablPtr = raw.assumingMemoryBound(to: AudioBufferList.self)
        guard AudioObjectGetPropertyData(id, &addr, 0, nil, &size, ablPtr) == noErr else {
            return 0
        }
        let abl = UnsafeMutableAudioBufferListPointer(ablPtr)
        var total = 0
        for buf in abl {
            total += Int(buf.mNumberChannels)
        }
        return total
    }

    private static func getNominalSampleRate(_ id: AudioDeviceID) -> Double {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyNominalSampleRate,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var rate: Float64 = 48_000.0
        var size = UInt32(MemoryLayout<Float64>.size)
        if AudioObjectGetPropertyData(id, &addr, 0, nil, &size, &rate) == noErr, rate > 8_000 {
            return rate
        }
        return 48_000.0
    }

    private static func discoverBestVirtualMicDevice() -> CandidateDevice? {
        let ids = enumerateAllAudioDevices()
        var candidates: [(rank: Int, dev: CandidateDevice)] = []

        for id in ids {
            let inCh = countDeviceChannels(id, scope: kAudioDevicePropertyScopeInput)
            guard inCh >= 1 else { continue }
            let outCh = countDeviceChannels(id, scope: kAudioDevicePropertyScopeOutput)
            let uid = copyDeviceString(id, selector: kAudioDevicePropertyDeviceUID) ?? ""
            let name = copyDeviceString(id, selector: kAudioObjectPropertyName) ?? uid
            let uidLower = uid.lowercased()
            let nameLower = name.lowercased()
            let rate = getNominalSampleRate(id)

            if uid == "OrbisVirtualMic_UID" || uidLower.contains("orbisvirtualmic") {
                candidates.append((
                    0,
                    CandidateDevice(
                        id: id,
                        uid: uid,
                        name: name,
                        inputChannels: inCh,
                        outputChannels: outCh,
                        nominalSampleRate: rate,
                        backend: .nativeShm
                    )
                ))
                continue
            }

            // Loopback virtual audio cable devices require both output (to feed from helper) and input (for apps)
            guard outCh >= 1 else { continue }
            let rank: Int?
            if uidLower.contains("blackhole2ch") || nameLower == "blackhole 2ch" {
                rank = 1
            } else if uidLower.contains("blackhole") || nameLower.contains("blackhole") {
                rank = 2
            } else if uidLower.contains("soundflower") || nameLower.contains("soundflower") {
                rank = 3
            } else if uidLower.contains("vb-cable") || nameLower.contains("vb-cable") {
                rank = 4
            } else {
                rank = nil
            }
            if let r = rank {
                candidates.append((
                    r,
                    CandidateDevice(
                        id: id,
                        uid: uid,
                        name: name,
                        inputChannels: inCh,
                        outputChannels: outCh,
                        nominalSampleRate: rate,
                        backend: .halOutputLoopback
                    )
                ))
            }
        }
        return candidates.min(by: { $0.rank < $1.rank })?.dev
    }

    private static func getDefaultInputDevice() -> AudioDeviceID? {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var devId: AudioDeviceID = kAudioObjectUnknown
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &devId) == noErr,
              devId != kAudioObjectUnknown else {
            return nil
        }
        return devId
    }

    private static func setDefaultInputDevice(_ id: AudioDeviceID) -> Bool {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var devId = id
        let size = UInt32(MemoryLayout<AudioDeviceID>.size)
        return AudioObjectSetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, size, &devId) == noErr
    }

    private static func findInputDeviceByUid(_ targetUid: String) -> AudioDeviceID? {
        for id in enumerateAllAudioDevices() {
            guard countDeviceChannels(id, scope: kAudioDevicePropertyScopeInput) >= 1 else { continue }
            if copyDeviceString(id, selector: kAudioDevicePropertyDeviceUID) == targetUid {
                return id
            }
        }
        return nil
    }
}
