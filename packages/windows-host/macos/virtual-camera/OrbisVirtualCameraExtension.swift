// OrbisVirtualCameraExtension.swift
// macOS 12.3+ User-Space CoreMediaIO Camera Extension ("Orbis Camera")
// Reads lock-free double-buffered BGRA32 frames from POSIX shared memory `/orbis_virtual_camera_v1`
// written by `StageVirtualCamera.swift`.
//
// Build & Distribution Note:
//   Requires an Apple Developer ID + Camera Extension entitlement
//   (`com.apple.developer.system-extension.install` + `com.apple.security.app-sandbox`)
//   embedded as `Contents/Library/SystemExtensions/com.orbising.orbis.camera.systemextension`.

import CoreMedia
import CoreMediaIO
import CoreVideo
import Darwin
import Foundation

@_silgen_name("__shm_open")
private func darwinCamExtShmOpen(_ name: UnsafePointer<CChar>, _ oflag: Int32, _ mode: Int32) -> Int32

private let kOrbisCamExtShmName = "/orbis_virtual_camera_v1"
private let kOrbisCamExtMagic: UInt32 = 0x4F52_4243 // "ORBC"
private let kOrbisCamExtMaxWidth: Int = 1280
private let kOrbisCamExtMaxHeight: Int = 720
private let kOrbisCamExtSlotBytes: Int = kOrbisCamExtMaxWidth * kOrbisCamExtMaxHeight * 4
private let kOrbisCamExtHeaderBytes: Int = 64
private let kOrbisCamExtTotalBytes: Int = kOrbisCamExtHeaderBytes + kOrbisCamExtSlotBytes * 2

private struct OrbisCamExtHeader {
    var magic: UInt32
    var version: UInt32
    var active: UInt32
    var activeSlot: UInt32
    var width: UInt32
    var height: UInt32
    var strideBytes: UInt32
    var facing: UInt32
    var seq: UInt64
    var lastWriteNanos: UInt64
    var reserved0: UInt64
    var reserved1: UInt64
}

@available(macOS 12.3, *)
final class OrbisCameraStreamSource: NSObject, CMIOExtensionStreamSource {
    private(set) var stream: CMIOExtensionStream!
    let device: CMIOExtensionDevice
    private let streamFormat: CMIOExtensionStreamFormat
    private let timerQueue = DispatchQueue(label: "com.orbising.orbis.camera.stream", qos: .userInteractive)
    private var timer: DispatchSourceTimer?
    private var shmFd: Int32 = -1
    private var shmPtr: UnsafeMutableRawPointer?
    private var lastSeq: UInt64 = 0

    init(localizedName: String, streamID: UUID, device: CMIOExtensionDevice) {
        self.device = device
        var fmtDesc: CMFormatDescription?
        CMVideoFormatDescriptionCreate(
            allocator: kCFAllocatorDefault,
            codecType: kCVPixelFormatType_32BGRA,
            width: Int32(kOrbisCamExtMaxWidth),
            height: Int32(kOrbisCamExtMaxHeight),
            extensions: nil,
            formatDescriptionOut: &fmtDesc
        )
        self.streamFormat = CMIOExtensionStreamFormat(
            formatDescription: fmtDesc!,
            maxFrameDuration: CMTime(value: 1, timescale: 15),
            minFrameDuration: CMTime(value: 1, timescale: 30),
            validFrameDurations: nil
        )
        super.init()
        self.stream = CMIOExtensionStream(
            localizedName: localizedName,
            streamID: streamID,
            direction: .source,
            clockType: .hostTime,
            source: self
        )
    }

    var formats: [CMIOExtensionStreamFormat] { [streamFormat] }
    var availableProperties: Set<CMIOExtensionProperty> { [.streamActiveFormatIndex, .streamFrameDuration] }

    func streamProperties(forProperties properties: Set<CMIOExtensionProperty>) throws -> CMIOExtensionStreamProperties {
        let props = CMIOExtensionStreamProperties(dictionary: [:])
        if properties.contains(.streamActiveFormatIndex) { props.activeFormatIndex = 0 }
        if properties.contains(.streamFrameDuration) { props.frameDuration = CMTime(value: 1, timescale: 24) }
        return props
    }

    func setStreamProperties(_ streamProperties: CMIOExtensionStreamProperties) throws {}

    func authorizedToStartStream(for client: CMIOExtensionClient) -> Bool { true }

    func startStream() throws {
        let t = DispatchSource.makeTimerSource(queue: timerQueue)
        t.schedule(deadline: .now(), repeating: .milliseconds(33), leeway: .milliseconds(4))
        t.setEventHandler { [weak self] in self?.emitFrame() }
        timer = t
        t.resume()
    }

    func stopStream() throws {
        timer?.cancel()
        timer = nil
    }

    private func ensureShmMapped() {
        if shmPtr != nil { return }
        let fd = kOrbisCamExtShmName.withCString { darwinCamExtShmOpen($0, O_RDONLY, 0o666) }
        guard fd >= 0 else { return }
        let ptr = mmap(nil, kOrbisCamExtTotalBytes, PROT_READ, MAP_SHARED, fd, 0)
        if ptr == MAP_FAILED || ptr == nil {
            close(fd)
            return
        }
        shmFd = fd
        shmPtr = ptr
    }

    private func emitFrame() {
        ensureShmMapped()
        guard let basePtr = shmPtr else { return }
        let hdr = basePtr.load(as: OrbisCamExtHeader.self)
        guard hdr.magic == kOrbisCamExtMagic, hdr.active == 1, hdr.width > 0, hdr.height > 0 else { return }
        let w = min(Int(hdr.width), kOrbisCamExtMaxWidth)
        let h = min(Int(hdr.height), kOrbisCamExtMaxHeight)
        let slot = Int(hdr.activeSlot & 1)
        let srcPtr = basePtr.advanced(by: kOrbisCamExtHeaderBytes + slot * kOrbisCamExtSlotBytes)

        var pixelBuffer: CVPixelBuffer?
        guard CVPixelBufferCreate(
            kCFAllocatorDefault,
            w,
            h,
            kCVPixelFormatType_32BGRA,
            [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary,
            &pixelBuffer
        ) == kCVReturnSuccess, let pb = pixelBuffer else {
            return
        }

        CVPixelBufferLockBaseAddress(pb, [])
        if let dstBase = CVPixelBufferGetBaseAddress(pb) {
            let dstStride = CVPixelBufferGetBytesPerRow(pb)
            let srcStride = Int(hdr.strideBytes)
            let copyBytes = min(srcStride, dstStride)
            for row in 0..<h {
                memcpy(dstBase.advanced(by: row * dstStride), srcPtr.advanced(by: row * srcStride), copyBytes)
            }
        }
        CVPixelBufferUnlockBaseAddress(pb, [])

        var fmtDesc: CMVideoFormatDescription?
        guard CMVideoFormatDescriptionCreateForImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pb,
            formatDescriptionOut: &fmtDesc
        ) == noErr, let fd = fmtDesc else {
            return
        }

        let now = CMClockGetTime(CMClockGetHostTimeClock())
        var timing = CMSampleTimingInfo(duration: CMTime(value: 1, timescale: 24), presentationTimeStamp: now, decodeTimeStamp: .invalid)
        var sampleBuffer: CMSampleBuffer?
        if CMSampleBufferCreateForImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pb,
            dataReady: true,
            makeDataReadyCallback: nil,
            refcon: nil,
            formatDescription: fd,
            sampleTiming: &timing,
            sampleBufferOut: &sampleBuffer
        ) == noErr, let sb = sampleBuffer {
            stream.send(sb, discontinuity: [], hostTimeInNanoseconds: UInt64(now.seconds * 1_000_000_000))
            lastSeq = hdr.seq
        }
    }
}
