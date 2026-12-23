import Foundation
import CryptoKit
import CoreGraphics
import ImageIO
import CoreMedia
import CoreVideo
import VideoToolbox
import UniformTypeIdentifiers
import Testing
@testable import OrbisCore

@Suite("Remote Desktop protocol, media codec, UDP crypto, decoder and store routing (ADR-0120)")
@MainActor
struct RemoteDesktopTests {
    private final class Storage: SecureStorage {
        var hosts = [HostPairing(
            hostId: "host-1",
            hostName: "Workstation",
            hostPub: "test-public-key",
            pskRoot: Base64URL.encode(Data(repeating: 7, count: 32)),
            relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: "test-device", credential: "test-only"),
            lan: []
        )]
        func deviceIdentity() throws -> DeviceIdentity { .generate() }
        func savePairings(_ pairings: [HostPairing]) throws { hosts = pairings }
        func pairings() -> [HostPairing] { hosts }
    }

    @MainActor
    private final class Transport: OrbisTransport {
        var sent: [[String: Any]] = []
        var drain: (() async -> Void)?
        var receive: (([String: Any], String?) -> Void)?
        var state: ((ConnectionState, String?) -> Void)?
        func pair(qr: PairingQR, deviceName: String, identity: DeviceIdentity, completion: @escaping (Result<HostPairing, Error>) -> Void) {
            completion(.failure(PairingError.invalidQR))
        }
        func connect(pairing: HostPairing, identity: DeviceIdentity, receive: @escaping ([String: Any], String?) -> Void, state: @escaping (ConnectionState, String?) -> Void) {
            self.receive = receive
            self.state = state
            state(.connecting, nil)
        }
        func disconnect() {}
        func send(_ object: [String: Any]) -> Bool {
            sent.append(object)
            return true
        }
        func emit(_ object: [String: Any], channel: String = "ctl") async {
            receive?(object, channel)
            await drain?()
        }
    }

    private nonisolated static func makeTestJPEG(width: Int = 32, height: Int = 24) throws -> Data {
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        for idx in stride(from: 0, to: pixels.count, by: 4) {
            pixels[idx] = 47
            pixels[idx + 1] = 82
            pixels[idx + 2] = 135
            pixels[idx + 3] = 255
        }
        let ctx = try #require(CGContext(
            data: &pixels,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ))
        let cgImage = try #require(ctx.makeImage())
        let mutableData = NSMutableData()
        let dest = try #require(CGImageDestinationCreateWithData(
            mutableData,
            UTType.jpeg.identifier as CFString,
            1,
            nil
        ))
        CGImageDestinationAddImage(dest, cgImage, nil)
        #expect(CGImageDestinationFinalize(dest))
        return mutableData as Data
    }

    /// Encodes real Annex-B H.264 frames (Frame 0: SPS+PPS+IDR, Frame 1: P-frame) via VideoToolbox.
    private nonisolated static func encodeRealAnnexBH264Frames(width: Int = 64, height: Int = 64) throws -> [Data] {
        var sessionOut: VTCompressionSession?
        let createStatus = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            width: Int32(width),
            height: Int32(height),
            codecType: kCMVideoCodecType_H264,
            encoderSpecification: nil,
            imageBufferAttributes: nil,
            compressedDataAllocator: nil,
            outputCallback: nil,
            refcon: nil,
            compressionSessionOut: &sessionOut
        )
        let session = try #require(createStatus == noErr ? sessionOut : nil)
        defer { VTCompressionSessionInvalidate(session) }

        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTCompressionSessionPrepareToEncodeFrames(session)

        var annexBFrames: [Data] = []
        for frameIdx in 0..<2 {
            var pbOut: CVPixelBuffer?
            let pbStatus = CVPixelBufferCreate(
                kCFAllocatorDefault,
                width,
                height,
                kCVPixelFormatType_32BGRA,
                nil,
                &pbOut
            )
            let pb = try #require(pbStatus == kCVReturnSuccess ? pbOut : nil)
            CVPixelBufferLockBaseAddress(pb, [])
            if let base = CVPixelBufferGetBaseAddress(pb) {
                memset(base, Int32(40 + frameIdx * 80), CVPixelBufferGetDataSize(pb))
            }
            CVPixelBufferUnlockBaseAddress(pb, [])

            let frameProps: [CFString: Any]? = frameIdx == 0
                ? [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue as Any]
                : nil

            final class SampleBox: @unchecked Sendable {
                var value: CMSampleBuffer?
            }
            let sampleBox = SampleBox()
            var flagsOut = VTEncodeInfoFlags()
            let encStatus = VTCompressionSessionEncodeFrame(
                session,
                imageBuffer: pb,
                presentationTimeStamp: CMTime(value: Int64(frameIdx * 40), timescale: 1000),
                duration: CMTime(value: 40, timescale: 1000),
                frameProperties: frameProps as CFDictionary?,
                infoFlagsOut: &flagsOut
            ) { status, _, sampleBuffer in
                if status == noErr {
                    sampleBox.value = sampleBuffer
                }
            }
            #expect(encStatus == noErr)
            VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)

            let sb = try #require(sampleBox.value)
            let fmt = try #require(CMSampleBufferGetFormatDescription(sb))
            var annexB = Data()

            if frameIdx == 0 {
                var spsPtr: UnsafePointer<UInt8>?
                var spsLen = 0
                var count = 0
                var nalHeaderLen: Int32 = 4
                if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: 0, parameterSetPointerOut: &spsPtr, parameterSetSizeOut: &spsLen, parameterSetCountOut: &count, nalUnitHeaderLengthOut: &nalHeaderLen) == noErr,
                   let spsPtr {
                    annexB.append(contentsOf: [0, 0, 0, 1])
                    annexB.append(spsPtr, count: spsLen)
                }
                var ppsPtr: UnsafePointer<UInt8>?
                var ppsLen = 0
                if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: 1, parameterSetPointerOut: &ppsPtr, parameterSetSizeOut: &ppsLen, parameterSetCountOut: &count, nalUnitHeaderLengthOut: &nalHeaderLen) == noErr,
                   let ppsPtr {
                    annexB.append(contentsOf: [0, 0, 0, 1])
                    annexB.append(ppsPtr, count: ppsLen)
                }
            }

            let dataBuf = try #require(CMSampleBufferGetDataBuffer(sb))
            var totalLen = 0
            var rawPtr: UnsafeMutablePointer<CChar>?
            #expect(CMBlockBufferGetDataPointer(dataBuf, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &totalLen, dataPointerOut: &rawPtr) == kCMBlockBufferNoErr)
            let bytes = try #require(rawPtr).withMemoryRebound(to: UInt8.self, capacity: totalLen) { $0 }
            var offset = 0
            while offset + 4 <= totalLen {
                let naluLen = (Int(bytes[offset]) << 24)
                    | (Int(bytes[offset + 1]) << 16)
                    | (Int(bytes[offset + 2]) << 8)
                    | Int(bytes[offset + 3])
                offset += 4
                guard naluLen > 0, offset + naluLen <= totalLen else { break }
                annexB.append(contentsOf: [0, 0, 0, 1])
                annexB.append(bytes.advanced(by: offset), count: naluLen)
                offset += naluLen
            }
            annexBFrames.append(annexB)
        }
        return annexBFrames
    }

    @Test("Negotiates host.desktop.v1 and falls back cleanly on older Hosts")
    func featureNegotiationAndLegacyFallback() async throws {
        #expect(hostRemoteDesktopFeature == "host.desktop.v1")
        #expect(isRemoteDesktopTransferId("orbis-desktop:550e8400-e29b-41d4-a716-446655440000"))
        #expect(!isRemoteDesktopTransferId("download-transfer-1"))

        let unconfirmedReady: [String: Any] = [
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "hostFeatures": ["device.features", "host.desktop.v1"],
            "deviceFeatures": [],
            "dshDesktop": NSNull(),
        ]
        #expect(!readyAdmitsRemoteDesktop(unconfirmedReady))
        #expect(deviceAgentFeatures(unconfirmedReady).contains("host.desktop.v1"))

        let confirmedReady: [String: Any] = [
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "hostFeatures": ["device.features", "host.desktop.v1"],
            "deviceFeatures": ["host.desktop.v1"],
            "dshDesktop": NSNull(),
        ]
        #expect(readyAdmitsRemoteDesktop(confirmedReady))

        let legacyOffer: [String: Any] = [
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "hostFeatures": ["device.features", "host.resources.v1"],
            "deviceFeatures": ["host.resources.v1"],
            "dshDesktop": NSNull(),
        ]
        #expect(!readyAdmitsRemoteDesktop(legacyOffer))
        #expect(!deviceAgentFeatures(legacyOffer).contains("host.desktop.v1"))

        // Verify store handshake with old Host suppresses remote desktop requests
        let legacyTransport = Transport()
        let legacyStore = OrbisStore(secure: Storage(), transport: legacyTransport, preferences: nil)
        legacyTransport.drain = { [weak legacyStore] in await legacyStore?.waitForPendingEvents() }
        await legacyTransport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-old",
            "runtimes": [],
            "hostFeatures": ["device.features"],
            "deviceFeatures": [],
            "dshDesktop": NSNull(),
        ])
        #expect(legacyStore.connection == .secured)
        #expect(!legacyStore.supportsRemoteDesktop)
        #expect(!legacyStore.remoteDesktop.startSession())
        #expect(!legacyTransport.sent.contains { ($0["type"] as? String)?.hasPrefix("host.desktop.") == true })

        // Verify store filtered ready triggers device.features with host.desktop.v1 and unlocks remote desktop
        let modernTransport = Transport()
        let modernStore = OrbisStore(secure: Storage(), transport: modernTransport, preferences: nil)
        modernTransport.drain = { [weak modernStore] in await modernStore?.waitForPendingEvents() }
        await modernTransport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-new",
            "runtimes": [],
            "hostFeatures": ["device.features", "host.desktop.v1"],
            "deviceFeatures": [],
            "dshDesktop": NSNull(),
        ])
        let featureMsg = try #require(modernTransport.sent.last { $0["type"] as? String == "device.features" })
        let declared = featureMsg["features"] as? [String] ?? []
        #expect(declared.contains("host.desktop.v1"))

        await modernTransport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-new",
            "runtimes": [],
            "hostFeatures": ["device.features", "host.desktop.v1"],
            "deviceFeatures": ["host.desktop.v1"],
            "dshDesktop": NSNull(),
        ])
        #expect(modernStore.supportsRemoteDesktop)
        #expect(formatRemoteDesktopTransportBadge(activePath: "lan", transportMode: .e2ee, udpDirectActive: false, codec: .h264) == "LAN · H.264")
        #expect(formatRemoteDesktopTransportBadge(activePath: "lan", transportMode: .udpP2P, udpDirectActive: true, codec: .h264, udpPeerIsLan: true) == "LAN · H.264")
        #expect(formatRemoteDesktopTransportBadge(activePath: "relay", transportMode: .udpP2P, udpDirectActive: true, codec: .h264, udpPeerIsLan: false) == "P2P · H.264")
        #expect(formatRemoteDesktopTransportBadge(activePath: "relay", transportMode: nil, udpDirectActive: false, codec: nil) == "Relay")
        #expect(isPhysicalLanUdpPeer(address: "192.168.1.111") == true)
        #expect(isPhysicalLanUdpPeer(address: "100.86.157.85") == false)
        #expect(isPhysicalLanUdpPeer(address: "171.213.183.8") == false)
    }

    @Test("Encodes and decodes 20-byte ORBD binary media frames and routes ArtifactChunk without polluting FileTransfers")
    func orbdMediaFrameAndArtifactChunkRouting() async throws {
        let jpegPayload = try Self.makeTestJPEG(width: 40, height: 30)
        let original = RemoteDesktopMediaFrame(
            codec: .jpeg,
            keyframe: true,
            width: 1440,
            height: 900,
            scalePercent: 200,
            seq: 17,
            timestampMs: 98_765,
            data: jpegPayload
        )
        let encoded = try original.encode()
        #expect(encoded.count == 20 + jpegPayload.count)

        // Verify sliced Data (non-zero startIndex, as produced by ArtifactChunk.decode) decodes cleanly
        let prefixPadded = Data([0xAA, 0xBB, 0xCC]) + encoded
        let sliced = prefixPadded.dropFirst(3)
        let decoded = try RemoteDesktopMediaFrame.decode(sliced)
        #expect(decoded == original)

        // Reject malformed headers
        var badMagic = encoded
        badMagic[0] = 0x00
        #expect(throws: RemoteDesktopProtocolError.invalidMediaFrame) {
            try RemoteDesktopMediaFrame.decode(badMagic)
        }
        #expect(throws: RemoteDesktopProtocolError.invalidMediaFrame) {
            try RemoteDesktopMediaFrame.decode(Data(encoded.prefix(20)))
        }

        // Route via OrbisStore _artifact.chunk and verify off-main-thread decode + ack + zero FileTransfers tasks
        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-1",
            "runtimes": [],
            "hostFeatures": ["device.features", "host.desktop.v1"],
            "deviceFeatures": ["host.desktop.v1"],
            "dshDesktop": NSNull(),
        ])

        #expect(store.remoteDesktop.startSession())
        #expect(store.remoteDesktop.controlEnabled) // Defaults to Control-First Priority
        let startMsg = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.start" })
        let sessionId = try #require(startMsg["sessionId"] as? String)
        #expect(isRemoteDesktopTransferId(sessionId))
        #expect(startMsg["controlEnabled"] as? Bool == true)

        let artifactFrame = try ArtifactChunk(
            runtimeId: remoteDesktopBinaryRuntimeId,
            transferId: sessionId,
            offset: 17,
            bytes: encoded
        ).encoded()

        await transport.emit(["type": "_artifact.chunk", "data": artifactFrame], channel: "bulk")

        // Wait briefly for the off-main-thread decode queue to finish and dispatch ack back to MainActor
        for _ in 0..<40 where store.remoteDesktop.decodedFrameCount == 0 {
            try await Task.sleep(for: .milliseconds(15))
        }

        #expect(store.transfers.currentTasks.isEmpty)
        #expect(store.remoteDesktop.decodedFrameCount == 1)
        #expect(store.remoteDesktop.hasReceivedFrame)
        #expect(store.remoteDesktop.latestFrameImage?.width == 40)
        #expect(store.remoteDesktop.latestFrameImage?.height == 30)
        #expect(store.remoteDesktop.frameSize == CGSize(width: 1440, height: 900))

        let ackMsg = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.frame.ack" })
        #expect(ackMsg["sessionId"] as? String == sessionId)
        #expect(ackMsg["lastSeq"] as? Int == 17)
        #expect(ackMsg["requestKeyframe"] == nil)
    }

    @Test("Decodes hardware H.264 Annex-B stream via VideoToolbox and requests IDR on sequence gap")
    func h264AnnexBHardwareDecodeAndGapKeyframeRecovery() async throws {
        let h264Frames = try Self.encodeRealAnnexBH264Frames(width: 64, height: 64)
        #expect(h264Frames.count == 2)

        let au0 = RemoteDesktopVideoDecoder.extractH264AccessUnit(h264Frames[0])
        #expect(au0.sps != nil)
        #expect(au0.pps != nil)
        #expect(au0.hasIDR)
        #expect(!au0.avccData.isEmpty)

        let decoder = RemoteDesktopVideoDecoder()
        final class DecodeCollector: @unchecked Sendable {
            private let lock = NSLock()
            private var acks: [(seq: Int, requestKeyframe: Bool)] = []
            private var images: [CGImage?] = []
            private var sampleBufferCount: Int = 0

            func recordFrame(_ frame: RemoteDesktopVideoDecoder.DecodedDesktopFrame) {
                lock.withLock {
                    images.append(frame.cgImage)
                    if frame.displaySampleBuffer != nil {
                        sampleBufferCount += 1
                    }
                }
            }
            func recordAck(seq: Int, requestKeyframe: Bool) {
                lock.withLock { acks.append((seq, requestKeyframe)) }
            }
            var ackCount: Int {
                lock.withLock { acks.count }
            }
            func snapshot() -> (acks: [(seq: Int, requestKeyframe: Bool)], images: [CGImage?], sampleBufferCount: Int) {
                lock.withLock { (acks: acks, images: images, sampleBufferCount: sampleBufferCount) }
            }
        }
        let collector = DecodeCollector()

        decoder.onDecodedFrame = { frame in
            collector.recordFrame(frame)
        }
        decoder.onFrameAck = { _, lastSeq, _, reqKf in
            collector.recordAck(seq: lastSeq, requestKeyframe: reqKf)
        }

        let sid = "orbis-desktop:test-h264-session"

        // 1. Delta P-frame arriving before any IDR keyframe must immediately request a keyframe
        decoder.enqueue(RemoteDesktopMediaFrame(
            codec: .h264,
            keyframe: false,
            width: 64,
            height: 64,
            scalePercent: 100,
            seq: 1,
            timestampMs: 40,
            data: h264Frames[1]
        ), sessionId: sid)

        // 2. IDR keyframe decodes cleanly
        decoder.enqueue(RemoteDesktopMediaFrame(
            codec: .h264,
            keyframe: true,
            width: 64,
            height: 64,
            scalePercent: 100,
            seq: 2,
            timestampMs: 80,
            data: h264Frames[0]
        ), sessionId: sid)

        // 3. Consecutive P-frame (seq 3) decodes cleanly
        decoder.enqueue(RemoteDesktopMediaFrame(
            codec: .h264,
            keyframe: false,
            width: 64,
            height: 64,
            scalePercent: 100,
            seq: 3,
            timestampMs: 120,
            data: h264Frames[1]
        ), sessionId: sid)

        // 4. Sequence gap before IDR (seq jumps from 3 -> 6 on a non-IDR P-frame) must request keyframe
        decoder.enqueue(RemoteDesktopMediaFrame(
            codec: .h264,
            keyframe: false,
            width: 64,
            height: 64,
            scalePercent: 100,
            seq: 6,
            timestampMs: 240,
            data: h264Frames[1]
        ), sessionId: sid)

        for _ in 0..<60 {
            if collector.ackCount >= 4 { break }
            try await Task.sleep(for: .milliseconds(20))
        }

        let (finalAcks, finalImages, sampleBufferCount) = collector.snapshot()
        #expect(sampleBufferCount == finalImages.count)
        #expect(finalImages.allSatisfy { $0 == nil })

        #expect(finalAcks.count == 4)
        #expect(finalAcks[0].seq == 1 && finalAcks[0].requestKeyframe == true)
        #expect(finalAcks[1].seq == 2 && finalAcks[1].requestKeyframe == false)
        #expect(finalAcks[2].seq == 3 && finalAcks[2].requestKeyframe == false)
        #expect(finalAcks[3].seq == 6 && finalAcks[3].requestKeyframe == true)
        #expect(finalImages.count == 2)
        #expect(sampleBufferCount == 2)
    }

    @Test("Normalizes coordinates, clamps trackpad deltas, applies sticky modifiers and chunks Unicode text")
    func inputGeometryModifiersAndUnicodeTextPayloads() async throws {
        // Aspect-fit letterboxed rect (16:9 inside 400x400 container -> 400x225 at y = 87.5)
        let rect = RemoteDesktopInputGeometry.fittedVideoRect(
            containerSize: CGSize(width: 400, height: 400),
            videoSize: CGSize(width: 1920, height: 1080)
        )
        #expect(abs(rect.width - 400) < 0.001)
        #expect(abs(rect.height - 225) < 0.001)
        #expect(abs(rect.minY - 87.5) < 0.001)

        let centerNorm = try #require(RemoteDesktopInputGeometry.normalizePoint(CGPoint(x: 200, y: 200), in: rect))
        #expect(abs(centerNorm.normX - 500) < 0.01)
        #expect(abs(centerNorm.normY - 500) < 0.01)

        let clampedNorm = try #require(RemoteDesktopInputGeometry.normalizePoint(CGPoint(x: -50, y: 999), in: rect))
        #expect(clampedNorm.normX == 0)
        #expect(clampedNorm.normY == 1000)

        // Trackpad relative movement clamping
        #expect(RemoteDesktopInputGeometry.clampDelta(99_999) == 16_384)
        #expect(RemoteDesktopInputGeometry.clampDelta(-99_999) == -16_384)
        #expect(RemoteDesktopInputGeometry.clampDelta(.nan) == 0)

        let moved = RemoteDesktopInputGeometry.advanceTrackpadCursor(
            normX: 980,
            normY: 20,
            viewDelta: CGSize(width: 100, height: -100),
            videoRectSize: CGSize(width: 400, height: 225),
            displaySize: CGSize(width: 1440, height: 900)
        )
        #expect(moved.nextNormX == 1000)
        #expect(moved.nextNormY == 0)
        #expect(moved.logicalDeltaX > 0 && moved.logicalDeltaY < 0)

        // Sticky modifiers arming, toggling, canonical ordering and one-shot consumption
        var sticky = RemoteDesktopStickyModifiers()
        sticky.toggle(.meta)
        sticky.toggle(.shift)
        #expect(sticky.isArmed(.meta) && sticky.isArmed(.shift))
        #expect(sticky.orderedList == [.shift, .meta])
        sticky.toggle(.shift)
        #expect(!sticky.isArmed(.shift))
        sticky.toggle(.ctrl)
        let consumed = sticky.consume()
        #expect(consumed == [.ctrl, .meta])
        #expect(sticky.isEmpty)

        let keyWire = RemoteDesktopInputEvent.key(action: "press", key: "Enter", modifiers: [.meta, .shift]).toWireObject()
        #expect(keyWire["kind"] as? String == "key")
        #expect(keyWire["key"] as? String == "Enter")
        #expect(keyWire["modifiers"] as? [String] == ["shift", "meta"])

        // Unicode text payload preservation & UTF-16 safe chunking for surrogate-pair emoji
        let phrase = "你好 Orbis 远程桌面 🚀👨‍👩‍👧‍👦 English 123"
        let singleEvents = buildRemoteDesktopTextEvents(phrase)
        #expect(singleEvents == [.text(phrase)])

        let longEmojiText = String(repeating: "🚀中", count: 1600) // 1600 * (2 + 1) = 4800 UTF-16 units
        let chunked = buildRemoteDesktopTextEvents(longEmojiText)
        #expect(chunked.count == 2)
        var reconstructed = ""
        for ev in chunked {
            guard case let .text(piece) = ev else { Issue.record("Expected text event"); continue }
            #expect(piece.utf16.count <= 4096)
            reconstructed += piece
        }
        #expect(reconstructed == longEmojiText)

        // Controller integration: control latch, shortcuts, cursor sync & clipboard read/write
        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        var localPasteboard = "本地剪贴板内容"
        store.remoteDesktop.readSystemClipboard = { localPasteboard }
        store.remoteDesktop.writeSystemClipboard = { localPasteboard = $0 }

        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-input",
            "runtimes": [],
            "hostFeatures": ["device.features", "host.desktop.v1"],
            "deviceFeatures": ["host.desktop.v1"],
            "dshDesktop": NSNull(),
        ])
        #expect(store.remoteDesktop.startSession())
        let startReq = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.start" })
        let sid = try #require(startReq["sessionId"] as? String)

        await transport.emit([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "platform": "darwin",
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [
                ["id": "main", "name": "Retina", "width": 1440, "height": 900, "physicalWidth": 2880, "physicalHeight": 1800, "scaleFactor": 2.0, "originX": 0, "originY": 0, "isPrimary": true]
            ],
            "supportedCodecs": ["h264", "jpeg"],
            "activeSessionId": sid,
            "activeDisplayId": "main",
            "activeCodec": "h264",
        ])

        // Defaults to Control-First Priority; deliberately toggling enters View-Only and blocks input dispatch
        #expect(store.remoteDesktop.controlEnabled)
        store.remoteDesktop.toggleControlMode()
        #expect(!store.remoteDesktop.controlEnabled)
        #expect(store.remoteDesktop.userRequestedViewOnly)
        let lockMsg = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.configure" })
        #expect(lockMsg["controlEnabled"] as? Bool == false)

        let sentBefore = transport.sent.count
        store.remoteDesktop.sendText("不应发送")
        #expect(transport.sent.count == sentBefore)

        // Unlock control mode -> sends host.desktop.configure(controlEnabled: true)
        store.remoteDesktop.toggleControlMode()
        #expect(store.remoteDesktop.controlEnabled)
        #expect(!store.remoteDesktop.userRequestedViewOnly)
        let cfgMsg = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.configure" })
        #expect(cfgMsg["controlEnabled"] as? Bool == true)

        // Sticky modifier + key press
        store.remoteDesktop.toggleModifier(.meta)
        store.remoteDesktop.toggleModifier(.shift)
        store.remoteDesktop.sendKeyPress("p")
        #expect(store.remoteDesktop.stickyModifiers.isEmpty)
        let keyMsg = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.input" })
        let keyEv = try #require((keyMsg["events"] as? [[String: Any]])?.first)
        #expect(keyEv["key"] as? String == "p")
        #expect(keyEv["modifiers"] as? [String] == ["shift", "meta"])

        // Unicode phrase send
        store.remoteDesktop.sendText(phrase)
        let textMsg = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.input" })
        let textEv = try #require((textMsg["events"] as? [[String: Any]])?.first)
        #expect(textEv["kind"] as? String == "text")
        #expect(textEv["text"] as? String == phrase)

        // Direct keyboard sticky shortcut (Ctrl + C -> key press "c") and multiline Enter streaming
        store.remoteDesktop.toggleModifier(.ctrl)
        store.remoteDesktop.sendText("C")
        #expect(store.remoteDesktop.stickyModifiers.isEmpty)
        let ctrlCMsg = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.input" })
        let ctrlCEv = try #require((ctrlCMsg["events"] as? [[String: Any]])?.first)
        #expect(ctrlCEv["kind"] as? String == "key")
        #expect(ctrlCEv["key"] as? String == "c")
        #expect(ctrlCEv["modifiers"] as? [String] == ["ctrl"])

        let beforeMultilineCount = transport.sent.count
        store.remoteDesktop.sendText("你好\n世界")
        let multilineInputs = transport.sent.dropFirst(beforeMultilineCount).filter { $0["type"] as? String == "host.desktop.input" }
        #expect(multilineInputs.count == 3)
        let firstSeg = try #require((multilineInputs[0]["events"] as? [[String: Any]])?.first)
        let enterSeg = try #require((multilineInputs[1]["events"] as? [[String: Any]])?.first)
        let secondSeg = try #require((multilineInputs[2]["events"] as? [[String: Any]])?.first)
        #expect(firstSeg["text"] as? String == "你好")
        #expect(enterSeg["kind"] as? String == "key" && enterSeg["key"] as? String == "Enter")
        #expect(secondSeg["text"] as? String == "世界")

        // Drag Lock toggle (left mouse down -> left mouse up) & auto-release on control disable
        #expect(!store.remoteDesktop.dragLocked)
        store.remoteDesktop.toggleDragLock()
        #expect(store.remoteDesktop.dragLocked)
        let dragDownMsg = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.input" })
        let dragDownEv = try #require((dragDownMsg["events"] as? [[String: Any]])?.first)
        #expect(dragDownEv["action"] as? String == "down" && dragDownEv["button"] as? String == "left")

        store.remoteDesktop.toggleDragLock()
        #expect(!store.remoteDesktop.dragLocked)
        let dragUpMsg = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.input" })
        let dragUpEv = try #require((dragUpMsg["events"] as? [[String: Any]])?.first)
        #expect(dragUpEv["action"] as? String == "up" && dragUpEv["button"] as? String == "left")

        // Clipboard read & write sync
        #expect(store.remoteDesktop.writeHostClipboardFromSystem())
        let writeClip = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.clipboard" })
        #expect(writeClip["action"] as? String == "write")
        #expect(writeClip["text"] as? String == "本地剪贴板内容")

        #expect(store.remoteDesktop.readHostClipboard())
        let readClip = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.clipboard" })
        let readReqId = try #require(readClip["requestId"] as? String)
        await transport.emit([
            "type": "host.desktop.clipboard.result",
            "protocolVersion": orbisProtocolVersion,
            "requestId": readReqId,
            "sessionId": sid,
            "ok": true,
            "text": "来自电脑的剪贴板 ✨",
        ])
        #expect(localPasteboard == "来自电脑的剪贴板 ✨")

        // Reconnect, stopSession, consumeEnded, and handleDisconnect ALL preserve Control-First Priority
        store.remoteDesktop.stopSession()
        #expect(store.remoteDesktop.controlEnabled)
        #expect(store.remoteDesktop.startSession())
        let reconnectStart = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.start" })
        let sid2 = try #require(reconnectStart["sessionId"] as? String)
        #expect(reconnectStart["controlEnabled"] as? Bool == true)

        await transport.emit([
            "type": "host.desktop.ended",
            "protocolVersion": orbisProtocolVersion,
            "sessionId": sid2,
            "reason": "replaced",
        ])
        #expect(store.remoteDesktop.controlEnabled)

        // Deliberate View-Only opt-in stays View-Only during active visit reconnect, then resets to Control on exitScreen()
        store.remoteDesktop.setControlEnabled(false)
        #expect(!store.remoteDesktop.controlEnabled)
        #expect(store.remoteDesktop.userRequestedViewOnly)
        #expect(store.remoteDesktop.startSession())
        let viewOnlyReconnect = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.start" })
        #expect(viewOnlyReconnect["controlEnabled"] as? Bool == false)

        store.remoteDesktop.exitScreen()
        #expect(store.remoteDesktop.controlEnabled)
        #expect(!store.remoteDesktop.userRequestedViewOnly)
    }

    @Test("Encrypts, authenticates, and reassembles ORBU UDP AES-GCM packets")
    func orbuUdpCryptoAndChunkReassembly() throws {
        let rawKey = Data((0..<32).map { UInt8($0 + 1) })
        let keyBase64 = Base64URL.encode(rawKey)
        let key = try RemoteDesktopUdpPacket.symmetricKey(fromBase64URL: keyBase64)
        let token = "udp-session-token-123456"

        // Handshake ping round-trip and header AAD authentication check
        let ping = try RemoteDesktopUdpPacket.encodePing(token: token, key: key)
        #expect(Array(ping.prefix(5)) == [0x4f, 0x52, 0x42, 0x55, 0x01])
        #expect(try RemoteDesktopUdpPacket.decodeHandshake(ping, expectedType: 0x01, key: key) == token)

        var tamperedPing = ping
        tamperedPing[5] = 0x01 // Tamper reserved byte in authenticated 8-byte header
        #expect(throws: (any Error).self) {
            try RemoteDesktopUdpPacket.decodeHandshake(tamperedPing, expectedType: 0x01, key: key)
        }

        // Multi-chunk ORBD media frame encryption, out-of-order reassembly & AAD check
        let payload = Data((0..<2500).map { UInt8($0 & 0xff) })
        let orbd = try RemoteDesktopMediaFrame(
            codec: .h264,
            keyframe: true,
            width: 1920,
            height: 1080,
            scalePercent: 200,
            seq: 88,
            timestampMs: 4096,
            data: payload
        ).encode()

        let part0 = orbd.subdata(in: 0..<900)
        let part1 = orbd.subdata(in: 900..<1800)
        let part2 = orbd.subdata(in: 1800..<orbd.count)

        let pkt0 = try RemoteDesktopUdpPacket.encodeMediaChunk(frameSeq: 88, chunkIndex: 0, chunkCount: 3, payload: part0, key: key)
        let pkt1 = try RemoteDesktopUdpPacket.encodeMediaChunk(frameSeq: 88, chunkIndex: 1, chunkCount: 3, payload: part1, key: key)
        let pkt2 = try RemoteDesktopUdpPacket.encodeMediaChunk(frameSeq: 88, chunkIndex: 2, chunkCount: 3, payload: part2, key: key)

        // Tampering frameSeq in the 12-byte header must fail AES-GCM authentication
        var tamperedMedia = pkt1
        tamperedMedia[11] ^= 0x01
        #expect(throws: (any Error).self) {
            try RemoteDesktopUdpPacket.decodeMediaChunk(tamperedMedia, key: key)
        }

        let reassembler = RemoteDesktopUdpReassembler()
        let c2 = try RemoteDesktopUdpPacket.decodeMediaChunk(pkt2, key: key)
        let c0 = try RemoteDesktopUdpPacket.decodeMediaChunk(pkt0, key: key)
        let c1 = try RemoteDesktopUdpPacket.decodeMediaChunk(pkt1, key: key)

        // Out-of-order + duplicate delivery
        #expect(reassembler.ingest(c2, nowNs: 1_000) == nil)
        #expect(reassembler.ingest(c0, nowNs: 1_100) == nil)
        #expect(reassembler.ingest(c0, nowNs: 1_150) == nil) // duplicate chunk ignored
        let completed = try #require(reassembler.ingest(c1, nowNs: 1_200))
        #expect(completed.frameSeq == 88)
        #expect(completed.data == orbd)

        // Late duplicate after frame completion is dropped
        #expect(reassembler.ingest(c2, nowNs: 1_300) == nil)

        let decodedFrame = try RemoteDesktopMediaFrame.decode(completed.data)
        #expect(decodedFrame.seq == 88)
        #expect(decodedFrame.data == payload)
    }

    @Test("Zoomed viewport follows cursor movement and DirectTouch edge drag without black-bar drift")
    func zoomedViewportCursorFollowAndDirectEdgeAutoPan() {
        let container = CGSize(width: 1000, height: 562.5)
        let fitted = RemoteDesktopInputGeometry.fittedVideoRect(containerSize: container, videoSize: CGSize(width: 1920, height: 1080))
        #expect(abs(fitted.width - 1000) < 0.01)
        #expect(abs(fitted.height - 562.5) < 0.01)

        let scale: CGFloat = 2.5
        let margin: CGFloat = 50

        // 1. Inside central safe zone: zero camera wobble
        let steady = RemoteDesktopInputGeometry.followViewportTranslationToCursor(
            normX: 550,
            normY: 460,
            translation: .zero,
            containerSize: container,
            videoRect: fitted,
            scale: scale,
            edgeMargin: margin
        )
        #expect(abs(steady.x) < 0.01)
        #expect(abs(steady.y) < 0.01)

        // 2. Pushing cursor toward bottom-right pans viewport so cursor stays visible at margin
        let pushed = RemoteDesktopInputGeometry.followViewportTranslationToCursor(
            normX: 820,
            normY: 820,
            translation: .zero,
            containerSize: container,
            videoRect: fitted,
            scale: scale,
            edgeMargin: margin
        )
        #expect(pushed.x < -100)
        #expect(pushed.y < -50)
        let visPt = RemoteDesktopInputGeometry.mapNormalizedToViewPoint(
            normX: 820,
            normY: 820,
            containerSize: container,
            videoRect: fitted,
            scale: scale,
            translation: pushed
        )
        #expect(abs(visPt.x - (container.width - margin)) < 0.5)
        #expect(abs(visPt.y - (container.height - margin)) < 0.5)

        // 3. Reaching physical corner (1000, 1000) clamps at monitor edge so cursor reaches (width, height)
        let cornerPan = RemoteDesktopInputGeometry.followViewportTranslationToCursor(
            normX: 1000,
            normY: 1000,
            translation: pushed,
            containerSize: container,
            videoRect: fitted,
            scale: scale,
            edgeMargin: margin
        )
        let cornerPt = RemoteDesktopInputGeometry.mapNormalizedToViewPoint(
            normX: 1000,
            normY: 1000,
            containerSize: container,
            videoRect: fitted,
            scale: scale,
            translation: cornerPan
        )
        #expect(abs(cornerPt.x - container.width) < 0.5)
        #expect(abs(cornerPt.y - container.height) < 0.5)

        // 4. DirectTouch edge drag auto-pan
        let edgeStep = RemoteDesktopInputGeometry.stepDirectTouchEdgeAutoPan(
            touchPoint: CGPoint(x: container.width - 8, y: container.height * 0.5),
            translation: .zero,
            containerSize: container,
            videoRect: fitted,
            scale: scale,
            edgeZone: 42,
            maxStep: 12
        )
        #expect(edgeStep.moved)
        #expect(edgeStep.translation.x < 0)
        #expect(edgeStep.normX > 650)
    }

    @Test("Locked & sticky multi-modifiers, PC virtual keyboard layout, and Windows/macOS combo shortcuts")
    func lockedModifiersPcKeyboardAndPlatformShortcuts() {
        var sent: [[String: Any]] = []
        let desktop = RemoteDesktopController()
        desktop.send = { msg in
            if msg["type"] as? String == "host.desktop.input" {
                sent.append(msg)
            }
            return true
        }
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "platform": "win32",
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [[
                "id": "disp-1",
                "name": "MCC",
                "width": 2560,
                "height": 1600,
                "physicalWidth": 2560,
                "physicalHeight": 1600,
                "scaleFactor": 1.5,
                "originX": 0,
                "originY": 0,
                "isPrimary": true,
            ]],
            "supportedCodecs": ["h264", "jpeg"],
        ])
        #expect(desktop.startSession())
        desktop.setControlEnabled(true)

        // Lock Ctrl + arm one-shot Shift -> press 'p' -> sends Ctrl+Shift+P, clears Shift, keeps Ctrl locked
        desktop.toggleLockModifier(.ctrl)
        desktop.toggleModifier(.shift)
        #expect(desktop.stickyModifiers.badgeText(platform: "win32") == "Ctrl• + Shift")

        desktop.sendKeyPress("p")
        let ev1 = (sent.last?["events"] as? [[String: Any]])?.first
        #expect(ev1?["key"] as? String == "p")
        #expect(ev1?["modifiers"] as? [String] == ["shift", "ctrl"])
        #expect(desktop.stickyModifiers.isLocked(.ctrl))
        #expect(!desktop.stickyModifiers.isArmed(.shift))

        // Subsequent 's' keeps locked Ctrl -> Ctrl+S
        desktop.sendKeyPress("s")
        let ev2 = (sent.last?["events"] as? [[String: Any]])?.first
        #expect(ev2?["key"] as? String == "s")
        #expect(ev2?["modifiers"] as? [String] == ["ctrl"])

        // Tapping locked Ctrl disarms & unlocks
        desktop.toggleModifier(.ctrl)
        #expect(desktop.stickyModifiers.isEmpty)

        // Platform shortcuts & PC keyboard specs
        let winShortcuts = remoteDesktopShortcuts(isMacHost: false)
        let macShortcuts = remoteDesktopShortcuts(isMacHost: true)
        let winTaskMgr = winShortcuts.first { $0.id == "task_manager" }
        #expect(winTaskMgr?.key == "Escape")
        #expect(winTaskMgr?.modifiers == [.ctrl, .shift])
        if let winTaskMgr {
            desktop.sendShortcut(winTaskMgr)
        }
        let taskEv = (sent.last?["events"] as? [[String: Any]])?.first
        #expect(taskEv?["key"] as? String == "Escape")
        #expect(taskEv?["modifiers"] as? [String] == ["shift", "ctrl"])

        let macForceQuit = macShortcuts.first { $0.id == "force_quit" }
        #expect(macForceQuit?.modifiers == [.meta, .alt])
        let macSigint = macShortcuts.first { $0.id == "terminal_sigint" }
        #expect(macSigint?.modifiers == [.ctrl])

        #expect(remoteDesktopPcFunctionStripKeys(isMacHost: false).contains { $0.id == "f12" })
        #expect(remoteDesktopPcMainRows(isMacHost: false, symbolLayer: false).count == 5)
        #expect(remoteDesktopPcMainRows(isMacHost: true, symbolLayer: true).count == 5)
    }

    @Test("Filters Fake-IP TUN UDP candidates (198.18.0.0/15) and coalesces 60fps ACKs without delaying first ACK or PLI")
    func filtersFakeIpTunCandidatesAndCoalescesAcks() async throws {
        let candidates = [
            RemoteDesktopUdpCandidate(address: "198.18.0.1", port: 54321, family: "ipv4"),
            RemoteDesktopUdpCandidate(address: "198.19.0.2", port: 54321, family: "ipv4"),
            RemoteDesktopUdpCandidate(address: "169.254.1.2", port: 54321, family: "ipv4"),
            RemoteDesktopUdpCandidate(address: "2001:db8::9", port: 54321, family: "ipv6"),
            RemoteDesktopUdpCandidate(address: "100.90.24.47", port: 54321, family: "ipv4"),
            RemoteDesktopUdpCandidate(address: "192.168.1.103", port: 54321, family: "ipv4"),
        ]
        let ranked = rankRemoteDesktopUdpCandidates(candidates, allowLoopback: false)
        #expect(ranked.map(\.address) == ["192.168.1.103", "100.90.24.47", "2001:db8::9"])

        var clockMs: Int64 = 1_000
        var emitted: [(seq: Int, decodeMs: Double, kf: Bool)] = []
        let coalescer = RemoteDesktopAckCoalescer(nowMs: { clockMs }) { _, seq, dec, kf in
            emitted.append((seq, dec, kf))
        }
        defer { coalescer.reset() }

        let sid = "orbis-desktop:ios-coalesce"
        coalescer.onFrameDecoded(sessionId: sid, seq: 1, decodeMs: 2.0, requestKeyframe: false)
        #expect(emitted.count == 1 && emitted.last?.seq == 1)

        clockMs += 10
        coalescer.onFrameDecoded(sessionId: sid, seq: 2, decodeMs: 3.1, requestKeyframe: false)
        clockMs += 10
        coalescer.onFrameDecoded(sessionId: sid, seq: 3, decodeMs: 11.5, requestKeyframe: false)
        clockMs += 10
        coalescer.onFrameDecoded(sessionId: sid, seq: 4, decodeMs: 2.4, requestKeyframe: false)
        #expect(emitted.count == 1)

        clockMs += 10
        coalescer.onFrameDecoded(sessionId: sid, seq: 5, decodeMs: 2.9, requestKeyframe: false)
        #expect(emitted.count == 2)
        #expect(emitted.last?.seq == 5)
        #expect(abs((emitted.last?.decodeMs ?? 0) - 11.5) < 0.01)

        clockMs += 12
        coalescer.onFrameDecoded(sessionId: sid, seq: 6, decodeMs: 1.8, requestKeyframe: false)
        coalescer.flushPending()
        #expect(emitted.count == 3 && emitted.last?.seq == 6)

        clockMs += 10
        coalescer.onFrameDecoded(sessionId: sid, seq: 8, decodeMs: 0, requestKeyframe: true)
        #expect(emitted.count == 4 && emitted.last?.kf == true)
        clockMs += 30
        coalescer.onFrameDecoded(sessionId: sid, seq: 9, decodeMs: 0, requestKeyframe: true)
        #expect(emitted.count == 4) // PLI storm suppressed within 180ms
        clockMs += RemoteDesktopAckCoalescer.pliMinIntervalMs
        coalescer.onFrameDecoded(sessionId: sid, seq: 10, decodeMs: 0, requestKeyframe: true)
        #expect(emitted.count == 5 && emitted.last?.seq == 10 && emitted.last?.kf == true)
    }

    @Test
    func statsTrackerAndTelemetryLabel() throws {
        let tracker = RemoteDesktopStatsTracker()
        #expect(tracker.recordFrame(atMs: 1_000) == nil)
        #expect(tracker.recordFrame(atMs: 1_500) == 4)

        tracker.reset()
        #expect(tracker.recordFrame(atMs: 2_000) == nil)
        for i in 1...60 {
            _ = tracker.recordFrame(atMs: 2_000 + Int64(i * 16))
        }
        let flushed = try #require(tracker.recordFrame(atMs: 3_000))
        #expect((58...64).contains(flushed))

        #expect(tracker.sampleIdleFps(atMs: 4_500) == nil)
        #expect(tracker.sampleIdleFps(atMs: 5_100) == 0)

        #expect(tracker.recordRttMs(12) == 12)
        #expect(tracker.recordRttMs(20) == 14)
        #expect(tracker.recordRttMs(90) == 90)
        #expect(tracker.recordRttMs(50_000) == 9_999)
        #expect(tracker.recordRttMs(-5) == 0)

        #expect(formatRemoteDesktopTelemetryLabel(width: 2560, height: 1600, fps: 60, rttMs: 12) == "2560×1600 · 60 fps · 12 ms")
        #expect(formatRemoteDesktopTelemetryLabel(width: 1920, height: 1080, fps: 30, rttMs: nil) == "1920×1080 · 30 fps")
        #expect(formatRemoteDesktopTelemetryLabel(width: 1440, height: 900, fps: nil, rttMs: nil) == "1440×900")
        #expect(formatRemoteDesktopTelemetryLabel(width: 0, height: 0, fps: nil, rttMs: nil) == nil)
        // Option 2 Dual-FPS + Path HUD format
        #expect(formatRemoteDesktopTelemetryLabel(width: 1600, height: 1000, fps: 30, rttMs: 24, targetFps: 30, routeLabel: "中继") == "中继 · 1600×1000 · 30/30 fps · 24 ms")
        #expect(formatRemoteDesktopTelemetryLabel(width: 2560, height: 1600, fps: 60, rttMs: 8, targetFps: 60, routeLabel: "直连") == "直连 · 2560×1600 · 60/60 fps · 8 ms")
        #expect(formatRemoteDesktopTelemetryLabel(width: 1600, height: 1000, fps: nil, rttMs: nil, targetFps: 30, routeLabel: "中继") == "中继 · 1600×1000 · --/30 fps")

        // Verify ORBA 16-byte audio framing, IMA ADPCM decoding, and ORBU kind=4 UDP audio datagram
        var adpcmBytes = Data(repeating: 0, count: 8 + 480)
        // Seed predictor L = 1200, stepIndex = 12; predictor R = -900, stepIndex = 10
        let predL = Int16(1200)
        let predR = Int16(-900)
        adpcmBytes[0] = UInt8(truncatingIfNeeded: predL)
        adpcmBytes[1] = UInt8(truncatingIfNeeded: predL >> 8)
        adpcmBytes[2] = 12
        adpcmBytes[4] = UInt8(truncatingIfNeeded: predR)
        adpcmBytes[5] = UInt8(truncatingIfNeeded: predR >> 8)
        adpcmBytes[6] = 10
        for i in 0..<480 {
            adpcmBytes[8 + i] = UInt8((i * 13) & 0xff)
        }
        let audioPkt = RemoteDesktopAudioPacket(
            codec: .adpcmIma,
            channels: 2,
            sampleRate: 24_000,
            sampleFrames: 480,
            seq: 42,
            timestampMs: 12_345,
            data: adpcmBytes
        )
        let rawOrba = try audioPkt.encode()
        #expect(RemoteDesktopAudioPacket.isAudioPacket(rawOrba))
        let decodedAudio = try RemoteDesktopAudioPacket.decode(rawOrba)
        #expect(decodedAudio == audioPkt)
        let pcm16 = try decodedAudio.decodeInterleavedPcm16()
        #expect(pcm16.count == 480 * 2)

        let audioKey = SymmetricKey(data: Data(repeating: 0x37, count: 32))
        let udpAudio = try RemoteDesktopUdpPacket.encodeAudioDatagram(orbaPayload: rawOrba, key: audioKey)
        let openedOrba = try RemoteDesktopUdpPacket.decodeAudioDatagram(udpAudio, key: audioKey)
        #expect(openedOrba == rawOrba)

        // Verify ORBU ping/pong echoes 4-byte uint32 clientSeq for RTT measurement.
        let key = SymmetricKey(data: Data(repeating: 0x42, count: 32))
        let packet = try RemoteDesktopUdpPacket.encodePing(
            token: "tok-1234567890ab",
            key: key,
            clientSeq: 0x01020304,
            packetType: RemoteDesktopUdpPacket.pongType
        )
        let decoded = try RemoteDesktopUdpPacket.decodeHandshakeWithSeq(
            packet,
            expectedType: RemoteDesktopUdpPacket.pongType,
            key: key,
            expectedToken: "tok-1234567890ab"
        )
        #expect(decoded.token == "tok-1234567890ab")
        #expect(decoded.clientSeq == 0x01020304)

        // Verify ORBU kind=6 direct control & kind=7 control ACK round-trip
        let ctrlJson = try JSONSerialization.data(withJSONObject: [
            "type": "host.desktop.input",
            "sessionId": "orbis-desktop:test-direct-ctrl",
            "events": [["kind": "mouse", "action": "click", "normX": 500, "normY": 500]],
        ])
        let ctrlPkt = try RemoteDesktopUdpPacket.encodeDirectControl(
            token: "tok-1234567890ab",
            controlSeq: 77,
            jsonData: ctrlJson,
            requiresAck: true,
            key: key
        )
        #expect(ctrlPkt[4] == RemoteDesktopUdpPacket.controlType)
        #expect(ctrlPkt[5] == RemoteDesktopUdpPacket.controlFlagRequiresAck)
        let ctrlAckPkt = try RemoteDesktopUdpPacket.encodePing(
            token: "tok-1234567890ab",
            key: key,
            clientSeq: 77,
            packetType: RemoteDesktopUdpPacket.controlAckType
        )
        let decodedCtrlAck = try RemoteDesktopUdpPacket.decodeHandshakeWithSeq(
            ctrlAckPkt,
            expectedType: RemoteDesktopUdpPacket.controlAckType,
            key: key,
            expectedToken: "tok-1234567890ab"
        )
        #expect(decodedCtrlAck.clientSeq == 77)

        // Verify ORBU kind=5 selective chunk NACK round-trip and reassembler gap detection
        let nackRefs = [
            RemoteDesktopUdpPacket.ChunkRef(frameSeq: 301, chunkIndex: 1),
            RemoteDesktopUdpPacket.ChunkRef(frameSeq: 301, chunkIndex: 3),
        ]
        let nackPkt = try RemoteDesktopUdpPacket.encodeNack(
            token: "tok-1234567890ab",
            key: key,
            missing: nackRefs
        )
        let decodedNack = try RemoteDesktopUdpPacket.decodeNack(
            nackPkt,
            key: key,
            expectedToken: "tok-1234567890ab"
        )
        #expect(decodedNack == nackRefs)

        let reassembler = RemoteDesktopUdpReassembler()
        #expect(reassembler.ingest(.init(frameSeq: 500, chunkIndex: 0, chunkCount: 4, payload: Data([1])), nowNs: 1_000_000) == nil)
        #expect(reassembler.ingest(.init(frameSeq: 500, chunkIndex: 2, chunkCount: 4, payload: Data([3])), nowNs: 1_000_000) == nil)
        // Gap at chunkIndex 1 detected immediately when chunkIndex 2 arrives!
        let missing1 = reassembler.drainPendingNacks(nowNs: 1_000_000)
        #expect(missing1 == [.init(frameSeq: 500, chunkIndex: 1)])
        // Throttled within 25ms retry gap
        #expect(reassembler.drainPendingNacks(nowNs: 5_000_000).isEmpty)
        #expect(reassembler.hasOlderInFlightFrame(before: 501))
        // Arrival of frame 501 reveals tail chunk 3 of frame 500 is also missing
        #expect(reassembler.ingest(.init(frameSeq: 501, chunkIndex: 0, chunkCount: 1, payload: Data([9])), nowNs: 2_000_000)?.frameSeq == 501)
        let missingTail = reassembler.drainPendingNacks(nowNs: 2_000_000)
        #expect(missingTail == [.init(frameSeq: 500, chunkIndex: 3)])
        // Retransmitted chunks 1 & 3 complete frame 500 cleanly!
        #expect(reassembler.ingest(.init(frameSeq: 500, chunkIndex: 1, chunkCount: 4, payload: Data([2])), nowNs: 3_000_000) == nil)
        let completed500 = try #require(reassembler.ingest(.init(frameSeq: 500, chunkIndex: 3, chunkCount: 4, payload: Data([4])), nowNs: 3_000_000))
        #expect(completed500.data == Data([1, 2, 3, 4]))
        #expect(!reassembler.hasOlderInFlightFrame(before: 501))
    }

    @Test("Campus P2P: unconnected POSIX UDP client punches Easy-Symmetric predicted port, accepts prflx replies, and classifies STUN samples")
    func campusSymmetricNatPrflxAndBoundedPortPrediction() async throws {
        // 1. Verify STUN sample classification (Cone, Easy-Symmetric <= 16, Multi-WAN Hard-Symmetric)
        let cone = RemoteDesktopStunCodec.classifySamples([("202.112.10.5", 41200), ("202.112.10.5", 41200)])
        #expect(cone.natKind == "cone" && cone.portDelta == nil)
        let easySym = RemoteDesktopStunCodec.classifySamples([("114.247.50.8", 30010), ("114.247.50.8", 30012)])
        #expect(easySym.natKind == "easy_sym" && easySym.portDelta == 2)
        let multiWanHard = RemoteDesktopStunCodec.classifySamples([("202.112.10.11", 30010), ("202.112.10.12", 30010)])
        #expect(multiWanHard.natKind == "hard_sym" && multiWanHard.portDelta == nil)

        // 2. Verify IPv6 ULA & Teredo filtering while keeping CERNET2 (2001:da8::) & Tailscale (fd7a:115c:a1e0::)
        let v6Ranked = rankRemoteDesktopUdpCandidates([
            RemoteDesktopUdpCandidate(address: "fd12:3456:789a::1", port: 50000, family: "ipv6"),
            RemoteDesktopUdpCandidate(address: "2001:0:4136:e378::1", port: 50000, family: "ipv6"),
            RemoteDesktopUdpCandidate(address: "2001:da8:201:1208::88", port: 50000, family: "ipv6"),
            RemoteDesktopUdpCandidate(address: "fd7a:115c:a1e0::42", port: 50000, family: "ipv6"),
        ], allowLoopback: false)
        #expect(v6Ranked.map(\.address) == ["fd7a:115c:a1e0::42", "2001:da8:201:1208::88"])

        // 3. Simulate Campus/ISP Easy-Symmetric NAT (+2 port delta):
        // Host's STUN sample saw port P, so the next pinhole allocated for the mobile peer is P + 4 (k = 2 * delta(+2)).
        // Bind a real POSIX UDP socket representing the shifted Symmetric NAT pinhole!
        let hostSock = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        #expect(hostSock >= 0)
        defer { Darwin.close(hostSock) }

        var hostSin = sockaddr_in()
        hostSin.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        hostSin.sin_family = sa_family_t(AF_INET)
        hostSin.sin_port = 0
        _ = "127.0.0.1".withCString { inet_pton(AF_INET, $0, &hostSin.sin_addr) }
        let bindRc = withUnsafePointer(to: &hostSin) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(hostSock, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        #expect(bindRc == 0)
        var actualSin = sockaddr_in()
        var actualLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &actualSin) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.getsockname(hostSock, $0, &actualLen)
            }
        }
        let shiftedNatPort = Int(UInt16(bigEndian: actualSin.sin_port))
        #expect(shiftedNatPort > 1030)
        // Advertise base STUN port = shiftedNatPort - 4 with natKind = "easy_sym", portDelta = +2 (so k=2 hits shiftedNatPort!)
        let advertisedStunPort = shiftedNatPort - 4

        var tv = timeval(tv_sec: 2, tv_usec: 0)
        _ = setsockopt(hostSock, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        let rawKey = Data((0..<32).map { UInt8(($0 * 7 + 3) & 0xff) })
        let keyB64 = Base64URL.encode(rawKey)
        let key = try RemoteDesktopUdpPacket.symmetricKey(fromBase64URL: keyB64)
        let token = "campus_sym_token_202612"

        final class FrameBox: @unchecked Sendable {
            private let lock = NSLock()
            var active = false
            var rtt: Int?
            var frame: RemoteDesktopMediaFrame?
            func setActive(_ v: Bool) { lock.withLock { if v { active = true } } }
            func setRtt(_ v: Int) { lock.withLock { rtt = v } }
            func setFrame(_ f: RemoteDesktopMediaFrame) { lock.withLock { frame = f } }
            func snapshot() -> (Bool, Int?, RemoteDesktopMediaFrame?) { lock.withLock { (active, rtt, frame) } }
        }
        let box = FrameBox()
        let client = RemoteDesktopUdpClient()
        defer { client.stop() }
        client.onActiveChanged = { box.setActive($0) }
        client.onRttMs = { box.setRtt($0) }
        client.onMediaFrame = { box.setFrame($0) }

        client.connect(offer: RemoteDesktopUdpOffer(
            sessionKey: keyB64,
            token: token,
            candidates: [RemoteDesktopUdpCandidate(address: "127.0.0.1", port: advertisedStunPort, family: "ipv4")],
            natKind: "easy_sym",
            portDelta: 2
        ))

        let expectedFrame = RemoteDesktopMediaFrame(
            codec: .jpeg,
            keyframe: true,
            width: 1600,
            height: 1000,
            scalePercent: 150,
            seq: 77,
            timestampMs: 4321,
            data: Data((0..<1500).map { UInt8($0 & 0xff) })
        )
        let orbd = try expectedFrame.encode()
        let chunk0 = try RemoteDesktopUdpPacket.encodeMediaChunk(frameSeq: 77, chunkIndex: 0, chunkCount: 2, payload: orbd.subdata(in: 0..<800), key: key)
        let chunk1 = try RemoteDesktopUdpPacket.encodeMediaChunk(frameSeq: 77, chunkIndex: 1, chunkCount: 2, payload: orbd.subdata(in: 800..<orbd.count), key: key)

        // Receive predicted probe on shiftedNatPort (NOT advertisedStunPort!) and reply from shiftedNatPort (prflx!)
        let hostTask = Task.detached { () -> Bool in
            var buf = [UInt8](repeating: 0, count: 1024)
            var peerStorage = sockaddr_storage()
            var peerLen = socklen_t(MemoryLayout<sockaddr_storage>.size)
            let n = withUnsafeMutablePointer(to: &peerStorage) { sPtr in
                sPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                    Darwin.recvfrom(hostSock, &buf, buf.count, 0, saPtr, &peerLen)
                }
            }
            guard n > 0 else { return false }
            let pkt = Data(bytes: buf, count: n)
            guard let probe = try? RemoteDesktopUdpPacket.decodeHandshakeWithSeq(
                pkt,
                expectedType: RemoteDesktopUdpPacket.pingType,
                key: key,
                expectedToken: token
            ),
            let pong = try? RemoteDesktopUdpPacket.encodePing(
                token: token,
                key: key,
                clientSeq: probe.clientSeq,
                packetType: RemoteDesktopUdpPacket.pongType
            ) else { return false }

            withUnsafePointer(to: &peerStorage) { sPtr in
                sPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                    for outPkt in [pong, chunk0, chunk1] {
                        outPkt.withUnsafeBytes { raw in
                            if let base = raw.baseAddress {
                                _ = Darwin.sendto(hostSock, base, raw.count, 0, saPtr, peerLen)
                            }
                        }
                    }
                }
            }
            return true
        }

        #expect(await hostTask.value)
        for _ in 0..<50 {
            if box.snapshot().2 != nil { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        let (isActive, rttMs, deliveredFrame) = box.snapshot()
        #expect(isActive)
        #expect(rttMs != nil)
        #expect(deliveredFrame == expectedFrame)
    }

    @Test("12-bit ORBU media chunks (> 255 slices) and 16-bit wide NACK round-trip for 4K/120fps P2P frames")
    func wide12BitOrbuAnd16BitNackRoundTrip() throws {
        let keyBytes = Data((0..<32).map { UInt8(($0 * 19 + 7) & 0xff) })
        let key = SymmetricKey(data: keyBytes)
        let token = "orbis-4k-120fps-token"

        let startMsg = buildHostDesktopStartMessage(
            requestId: "req-4k",
            sessionId: "orbis-desktop:4k-120fps-session",
            quality: .sharp,
            maxDimension: 4096,
            maxFps: 120,
            clientMaxFps: 120
        )
        #expect(startMsg["maxDimension"] as? Int == 4096)
        #expect(startMsg["maxFps"] as? Int == 120)
        #expect(startMsg["clientMaxFps"] as? Int == 120)

        let chunkCount = 320
        var original = Data(capacity: chunkCount * 400)
        let reassembler = RemoteDesktopUdpReassembler(maxInFlightFrames: 8)
        let dropped: Set<Int> = [3, 255, 256, 318]
        var cachedPackets: [Int: Data] = [:]

        for idx in 0..<chunkCount {
            let slice = Data((0..<400).map { UInt8((idx + $0) & 0xff) })
            original.append(slice)
            let pkt = try RemoteDesktopUdpPacket.encodeMediaChunk(
                frameSeq: 909,
                chunkIndex: idx,
                chunkCount: chunkCount,
                payload: slice,
                key: key
            )
            cachedPackets[idx] = pkt
            let decoded = try RemoteDesktopUdpPacket.decodeMediaChunk(pkt, key: key)
            #expect(decoded.chunkIndex == idx)
            #expect(decoded.chunkCount == chunkCount)
            if !dropped.contains(idx) {
                #expect(reassembler.ingest(decoded, nowNs: 1_000_000) == nil)
            }
        }

        let missing = reassembler.drainPendingNacks(nowNs: 2_000_000)
        #expect(Set(missing.map(\.chunkIndex)) == dropped)

        let wideNackPkt = try RemoteDesktopUdpPacket.encodeNack(token: token, key: key, missing: missing)
        #expect(wideNackPkt[6] == RemoteDesktopUdpPacket.nackFlagWideIndex)
        let decodedRefs = try RemoteDesktopUdpPacket.decodeNack(wideNackPkt, key: key, expectedToken: token)
        #expect(decodedRefs == missing)

        var completed: Data?
        for ref in decodedRefs {
            let pkt = try #require(cachedPackets[ref.chunkIndex])
            let decoded = try RemoteDesktopUdpPacket.decodeMediaChunk(pkt, key: key)
            completed = reassembler.ingest(decoded, nowNs: 3_000_000)?.data ?? completed
        }
        #expect(completed == original)
    }

    @Test("Anti-freeze: timer-driven tail-chunk NACK stall recovery, non-keyframe NACK suppression, and keyframe fast-forward")
    func antiFreezeTailChunkNackSuppressionAndKeyframeFastForward() throws {
        let reassembler = RemoteDesktopUdpReassembler(maxInFlightFrames: 16, ttlNs: 350_000_000)

        // 1. 4-chunk IDR keyframe loses tail chunk 3 and screen goes static (no newer frames arrive):
        // before 35ms -> no NACK; at >= 35ms -> tailStalled triggers NACK for chunk 3 even while waitingForKeyframe!
        let kfOrbd = try RemoteDesktopMediaFrame(
            codec: .h264,
            keyframe: true,
            width: 1920,
            height: 1080,
            scalePercent: 100,
            seq: 700,
            timestampMs: 1_000,
            data: Data((0..<3200).map { UInt8(($0 * 19 + 3) & 0xff) })
        ).encode()
        let kfSlices = (0..<4).map { idx -> Data in
            let s = idx * 805
            let e = min(kfOrbd.count, s + 805)
            return kfOrbd.subdata(in: s..<e)
        }
        #expect(reassembler.ingest(.init(frameSeq: 700, chunkIndex: 0, chunkCount: 4, payload: kfSlices[0]), nowNs: 10_000_000) == nil)
        #expect(reassembler.ingest(.init(frameSeq: 700, chunkIndex: 1, chunkCount: 4, payload: kfSlices[1]), nowNs: 12_000_000) == nil)
        #expect(reassembler.ingest(.init(frameSeq: 700, chunkIndex: 2, chunkCount: 4, payload: kfSlices[2]), nowNs: 14_000_000) == nil)
        #expect(reassembler.hasActiveKeyframeInProgress(nowNs: 30_000_000))
        #expect(reassembler.drainPendingNacks(nowNs: 30_000_000, waitingForKeyframe: true).isEmpty)

        // At 52ms (>= 35ms since last chunk at 14ms), tail chunk 3 is NACKed!
        let tailNacks = reassembler.drainPendingNacks(nowNs: 52_000_000, waitingForKeyframe: true)
        #expect(tailNacks == [.init(frameSeq: 700, chunkIndex: 3)])
        let completedKf = try #require(reassembler.ingest(.init(frameSeq: 700, chunkIndex: 3, chunkCount: 4, payload: kfSlices[3]), nowNs: 65_000_000))
        #expect(completedKf.data == kfOrbd)

        // 2. Non-keyframe partial frames (ORBD keyHint == false) suppress NACKs while waitingForKeyframe == true,
        // report stuck incomplete frame past threshold, and drop immediately via dropOlderThan().
        let deltaOrbd = try RemoteDesktopMediaFrame(
            codec: .h264,
            keyframe: false,
            width: 1920,
            height: 1080,
            scalePercent: 100,
            seq: 705,
            timestampMs: 1_100,
            data: Data(repeating: 0x41, count: 2100)
        ).encode()
        #expect(reassembler.ingest(.init(frameSeq: 705, chunkIndex: 0, chunkCount: 3, payload: deltaOrbd.subdata(in: 0..<750)), nowNs: 100_000_000) == nil)
        #expect(reassembler.ingest(.init(frameSeq: 705, chunkIndex: 2, chunkCount: 3, payload: deltaOrbd.subdata(in: 1500..<deltaOrbd.count)), nowNs: 102_000_000) == nil)
        #expect(!reassembler.hasActiveKeyframeInProgress(nowNs: 110_000_000))
        #expect(reassembler.drainPendingNacks(nowNs: 110_000_000, waitingForKeyframe: true).isEmpty)
        #expect(reassembler.drainPendingNacks(nowNs: 110_000_000, waitingForKeyframe: false) == [.init(frameSeq: 705, chunkIndex: 1)])
        #expect(reassembler.hasStuckIncompleteFrame(thresholdNs: 180_000_000, nowNs: 290_000_000))

        reassembler.dropOlderThan(710)
        #expect(reassembler.activeFrameCount == 0)

        // 3. Independent Resolution (720P/1080P/2K/4K/Auto) & Frame Rate (30/60/90/120/Auto) tier selection
        var sent: [[String: Any]] = []
        let ctrl = RemoteDesktopController()
        ctrl.send = { msg in
            sent.append(msg)
            return true
        }
        ctrl.setMaxDimension(2560)
        ctrl.setMaxFps(90)
        #expect(ctrl.selectedMaxDimension == 2560)
        #expect(ctrl.selectedMaxFps == 90)
        #expect(ctrl.startSession())
        let startPayload = try #require(sent.last { $0["type"] as? String == "host.desktop.start" })
        #expect(startPayload["maxDimension"] as? Int == 2560)
        #expect(startPayload["maxFps"] as? Int == 90)

        ctrl.setMaxDimension(nil) // Reset resolution to Auto while preserving 90 FPS
        let resetResCfg = try #require(sent.last { $0["type"] as? String == "host.desktop.configure" })
        #expect(resetResCfg["quality"] as? String == "auto")
        #expect(resetResCfg["maxDimension"] == nil)
        #expect(resetResCfg["maxFps"] as? Int == 90)
        ctrl.stopSession()
    }

    @Test("Mobile file & image input uploads chunks under host:desktop and triggers write_files paste on Host")
    @MainActor
    func mobileFileAndImageInputUploadAndAutoPaste() async throws {
        var sentMessages: [[String: Any]] = []
        var sentChunks: [ArtifactChunk] = []
        let ctrl = RemoteDesktopController()

        ctrl.sendBinary = { raw in
            if let chunk = try? ArtifactChunk.decode(raw) {
                sentChunks.append(chunk)
                return true
            }
            return false
        }
        ctrl.send = { [weak ctrl] msg in
            sentMessages.append(msg)
            guard let ctrl, let type = msg["type"] as? String else { return true }
            if type == "file.upload.init",
               let reqId = msg["requestId"] as? String,
               let fileName = msg["fileName"] as? String,
               let sha = msg["sha256"] as? String {
                let size = (msg["size"] as? Int64) ?? Int64((msg["size"] as? Int) ?? 0)
                let uploadId = "rd-up-\(fileName)"
                Task { @MainActor in
                    _ = ctrl.consumeUploadMessage([
                        "type": "file.upload.ready",
                        "protocolVersion": orbisProtocolVersion,
                        "requestId": reqId,
                        "uploadId": uploadId,
                        "chunkSize": 65536,
                        "receivedBytes": 0,
                    ])
                    _ = ctrl.consumeUploadMessage([
                        "type": "file.upload.read",
                        "protocolVersion": orbisProtocolVersion,
                        "uploadId": uploadId,
                        "offset": 0,
                        "length": Int(size),
                    ])
                    try? await Task.sleep(for: .milliseconds(25))
                    _ = ctrl.consumeUploadMessage([
                        "type": "file.upload.finished",
                        "protocolVersion": orbisProtocolVersion,
                        "uploadId": uploadId,
                        "path": "/Users/orbis/Downloads/Orbis/\(fileName)",
                        "size": Int(size),
                        "sha256": sha,
                    ])
                }
            } else if type == "host.desktop.clipboard",
                      (msg["action"] as? String) == "write_files",
                      let reqId = msg["requestId"] as? String,
                      let sid = msg["sessionId"] as? String {
                let paths = (msg["paths"] as? [String]) ?? []
                Task { @MainActor in
                    ctrl.consumeClipboardResult([
                        "type": "host.desktop.clipboard.result",
                        "protocolVersion": orbisProtocolVersion,
                        "requestId": reqId,
                        "sessionId": sid,
                        "ok": true,
                        "paths": paths,
                        "pasted": true,
                    ])
                }
            }
            return true
        }

        #expect(ctrl.startSession())
        let sid = try #require(ctrl.activeSessionId)
        ctrl.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "platform": "darwin",
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [],
            "supportedCodecs": ["h264"],
            "activeSessionId": sid,
            "controlEnabled": true,
            "uploadDirectory": "/Users/orbis/Downloads/Orbis",
        ])
        #expect(ctrl.stateSnapshot?.uploadDirectory == "/Users/orbis/Downloads/Orbis")

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("orbis-rd-swift-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        let imgURL = tempDir.appendingPathComponent("shot.png")
        let docURL = tempDir.appendingPathComponent("report.pdf")
        let imgData = Data("SWIFT_PNG_PAYLOAD".utf8)
        let docData = Data("SWIFT_PDF_PAYLOAD".utf8)
        try imgData.write(to: imgURL)
        try docData.write(to: docURL)

        let completedPaths: [String] = try await withCheckedThrowingContinuation { cont in
            ctrl.sendFilesToRemoteInput(
                [
                    RemoteDesktopStagedInputFile(fileURL: imgURL, displayName: "shot.png", mimeType: "image/png", cleanupURLs: [imgURL]),
                    RemoteDesktopStagedInputFile(fileURL: docURL, displayName: "report.pdf", mimeType: "application/pdf", cleanupURLs: [docURL]),
                ],
                pasteMode: "auto"
            ) { res in
                cont.resume(with: res)
            }
        }
        defer { try? FileManager.default.removeItem(at: tempDir) }

        #expect(completedPaths == ["/Users/orbis/Downloads/Orbis/shot.png", "/Users/orbis/Downloads/Orbis/report.pdf"])
        #expect(sentChunks.count == 2)
        #expect(sentChunks[0].runtimeId == remoteDesktopBinaryRuntimeId)
        #expect(sentChunks[0].bytes == imgData)
        #expect(sentChunks[1].bytes == docData)

        let clipReq = try #require(sentMessages.last { ($0["type"] as? String) == "host.desktop.clipboard" })
        #expect(clipReq["action"] as? String == "write_files")
        #expect(clipReq["paste"] as? Bool == true)
        #expect(clipReq["pasteMode"] as? String == "auto")
        #expect(!ctrl.fileInputBusy)

        // Verify Windows Host HEIC -> PNG transcoding preserves full 1:1 pixel dimensions (no 160px thumbnail downscale)
        ctrl.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "platform": "win32",
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [],
            "supportedCodecs": ["h264"],
            "activeSessionId": sid,
            "controlEnabled": true,
            "uploadDirectory": "C:\\Users\\orbis\\Downloads\\Orbis",
        ])
        let heicDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("orbis-rd-heic-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: heicDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: heicDir) }
        let heicURL = heicDir.appendingPathComponent("camera_shot.heic")
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let cgCtx = try #require(CGContext(
            data: nil,
            width: 1280,
            height: 960,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ))
        cgCtx.setFillColor(red: 0.15, green: 0.45, blue: 0.80, alpha: 1.0)
        cgCtx.fill(CGRect(x: 0, y: 0, width: 1280, height: 960))
        let srcCg = try #require(cgCtx.makeImage())
        if let heicDest = CGImageDestinationCreateWithURL(heicURL as CFURL, "public.heic" as CFString, 1, nil) {
            CGImageDestinationAddImage(heicDest, srcCg, nil)
            if CGImageDestinationFinalize(heicDest) {
                sentChunks.removeAll()
                let winPaths: [String] = try await withCheckedThrowingContinuation { cont in
                    ctrl.sendFilesToRemoteInput(
                        [RemoteDesktopStagedInputFile(fileURL: heicURL, displayName: "camera_shot.heic", cleanupURLs: [heicURL])],
                        pasteMode: "auto"
                    ) { res in
                        cont.resume(with: res)
                    }
                }
                #expect(winPaths.first?.hasSuffix("camera_shot.png") == true)
                let uploadedPng = Data(sentChunks.flatMap(\.bytes))
                let pngSrc = try #require(CGImageSourceCreateWithData(uploadedPng as CFData, nil))
                let decodedPng = try #require(CGImageSourceCreateImageAtIndex(pngSrc, 0, nil))
                #expect(decodedPng.width == 1280)
                #expect(decodedPng.height == 960)
            }
        }
        ctrl.stopSession()
    }

    @Test @MainActor
    func coldStartEntryBackgroundStopEchoMultiObserverAndFeatureAutoHeal() async throws {
        // 1. Cold-start entry (`canOpenRemoteDesktop`) vs wire admission (`supportsRemoteDesktop`)
        let suiteName = "orbis.rd.coldstart." + UUID().uuidString
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: defaults)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        #expect(!store.supportsRemoteDesktop)
        #expect(store.canOpenRemoteDesktop)

        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-cold",
            "runtimes": [],
            "hostFeatures": ["device.features", "host.desktop.v1"],
            "deviceFeatures": ["host.desktop.v1"],
            "dshDesktop": NSNull(),
        ])
        #expect(store.supportsRemoteDesktop)
        #expect(store.canOpenRemoteDesktop)

        let legacyTransport = Transport()
        let legacyStore = OrbisStore(secure: Storage(), transport: legacyTransport, preferences: nil)
        legacyTransport.drain = { [weak legacyStore] in await legacyStore?.waitForPendingEvents() }
        await legacyTransport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-legacy",
            "runtimes": [],
            "hostFeatures": ["device.features"],
            "deviceFeatures": [],
            "dshDesktop": NSNull(),
        ])
        #expect(!legacyStore.supportsRemoteDesktop)
        #expect(!legacyStore.canOpenRemoteDesktop)

        // 2. Token-isolated frame render observers: removing outgoing view A must never wipe view B's callback
        let desktop = RemoteDesktopController()
        var observerACount = 0
        var observerBCount = 0
        let tokenA = desktop.addFrameRenderObserver { _ in observerACount += 1 }
        let tokenB = desktop.addFrameRenderObserver { _ in observerBCount += 1 }
        #expect(desktop.hasFrameRenderObserver(tokenA))
        #expect(desktop.hasFrameRenderObserver(tokenB))
        desktop.removeFrameRenderObserver(tokenA)
        #expect(!desktop.hasFrameRenderObserver(tokenA))
        #expect(desktop.hasFrameRenderObserver(tokenB))

        // 3. Self-healing on `agent_feature_required` without manual exit & re-open, plus background stop echo guard
        var sentPayloads: [[String: Any]] = []
        var readyFlag = true
        var renegotiationCount = 0
        desktop.isReady = { readyFlag }
        desktop.requestFeatureRenegotiation = {
            renegotiationCount += 1
            readyFlag = true
        }
        desktop.send = { msg in
            sentPayloads.append(msg)
            return true
        }
        desktop.setScreenMounted(true)
        #expect(desktop.startSession())
        let firstSid = try #require(desktop.activeSessionId)
        let firstStart = try #require(sentPayloads.first { ($0["type"] as? String) == "host.desktop.start" })
        let firstReqId = try #require(firstStart["requestId"] as? String)

        readyFlag = false
        let consumed = desktop.consumeProtocolError(
            requestId: firstReqId,
            code: "agent_feature_required",
            detail: "当前客户端未协商此 Agent 功能"
        )
        #expect(consumed)
        #expect(renegotiationCount == 1)
        #expect(desktop.statusError == nil)
        #expect(desktop.isStarting)

        let retryDeadline = Date().addingTimeInterval(2.0)
        while Date() < retryDeadline && sentPayloads.filter({ ($0["type"] as? String) == "host.desktop.start" }).count < 2 {
            try await Task.sleep(for: .milliseconds(30))
        }
        #expect(sentPayloads.filter { ($0["type"] as? String) == "host.desktop.start" }.count == 2)
        let healedSid = try #require(desktop.activeSessionId)
        #expect(healedSid != firstSid)

        // Simulate backgrounding (`stopSession(sendStop: true)`) + late `host.desktop.ended(reason: "stopped")` echo
        desktop.stopSession(sendStop: true, preserveViewOnlyPreference: true)
        desktop.consumeEnded([
            "type": "host.desktop.ended",
            "protocolVersion": orbisProtocolVersion,
            "sessionId": healedSid,
            "reason": "stopped",
        ])
        #expect(desktop.endedReason == nil)
        #expect(desktop.startSession())
        #expect(desktop.activeSessionId != nil)
        desktop.exitScreen()
    }

    @Test("RD-VOICE-01: batch repeated Backspace undo chunks in 32-event frames and clears sticky modifiers")
    @MainActor
    func batchRepeatedBackspaceUndoChunksAndClearsStickyModifiers() {
        let desktop = RemoteDesktopController()
        var controlPayloads: [[String: Any]] = []
        desktop.isReady = { true }
        desktop.send = { msg in
            controlPayloads.append(msg)
            return true
        }
        desktop.setScreenMounted(true)
        #expect(desktop.startSession())
        let sid = desktop.activeSessionId ?? ""
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "platform": "darwin",
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [
                ["id": "1", "name": "Main", "width": 1920, "height": 1080, "physicalWidth": 1920, "physicalHeight": 1080, "scaleFactor": 1.0, "originX": 0, "originY": 0, "isPrimary": true],
            ],
            "activeSessionId": sid,
            "controlEnabled": true,
        ])

        desktop.toggleModifier(.ctrl)
        #expect(desktop.stickyModifiers.isArmed(.ctrl))
        controlPayloads.removeAll()

        // Undo 40 characters -> 2 reliable `host.desktop.input` packets (32 + 8), zero Ctrl modifier attached
        desktop.sendRepeatedKeyPress("Backspace", count: 40)
        #expect(!desktop.stickyModifiers.isArmed(.ctrl))
        let inputMsgs = controlPayloads.filter { ($0["type"] as? String) == "host.desktop.input" }
        #expect(inputMsgs.count == 2)
        let batch1 = (inputMsgs[0]["events"] as? [[String: Any]]) ?? []
        let batch2 = (inputMsgs[1]["events"] as? [[String: Any]]) ?? []
        #expect(batch1.count == 32)
        #expect(batch2.count == 8)
        #expect((batch1.first?["key"] as? String) == "Backspace")
        #expect(batch1.first?["modifiers"] == nil)
        desktop.exitScreen()
    }

    @Test("Deep Upgrades: ORBD codec=3 lossless still-tile framing, high-bit reassembler isolation, padded DPLPMTUD ping/pong, and KCP setMtu")
    func losslessTileCodecDplpmtudPaddingAndKcpDynamicMtu() throws {
        // 1. ORBD codec=3 lossless PNG tile round-trip & geometry bounds check
        let pngData = Data([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xaa, 0xbb, 0xcc, 0xdd])
        let tilePayload = RemoteDesktopLosslessTilePayload(
            baseVideoSeq: 77,
            tileX: 64,
            tileY: 128,
            tileW: 256,
            tileH: 256,
            pngData: pngData
        )
        let encodedTileData = try tilePayload.encode()
        let tileFrame = RemoteDesktopMediaFrame(
            codec: .h264,
            isLosslessTile: true,
            keyframe: true, // normalized to false when isLosslessTile == true
            width: 1920,
            height: 1080,
            scalePercent: 200,
            seq: remoteDesktopTileSeqFlag | 5,
            timestampMs: 4321,
            data: encodedTileData
        )
        let rawOrbd = try tileFrame.encode()
        #expect(rawOrbd[4] == 3)
        #expect(rawOrbd[5] == 0)
        let decodedOrbd = try RemoteDesktopMediaFrame.decode(rawOrbd)
        #expect(decodedOrbd.isLosslessTile)
        #expect(!decodedOrbd.keyframe)
        #expect(decodedOrbd.seq == (remoteDesktopTileSeqFlag | 5))
        let decodedTile = try decodedOrbd.losslessTilePayload()
        #expect(decodedTile == tilePayload)

        // 2. High-bit tile sequence in UDP reassembler NEVER blocks older/newer H.264 video frames,
        // NEVER suppresses/triggers IDR watchdog, and purges cleanly when a new H.264 keyframe arrives
        let reassembler = RemoteDesktopUdpReassembler()
        #expect(reassembler.ingest(.init(frameSeq: remoteDesktopTileSeqFlag | 1, chunkIndex: 1, chunkCount: 4, payload: Data([1, 2])), nowNs: 1_000_000) == nil)
        #expect(!reassembler.hasOlderInFlightFrame(before: 10))
        #expect(!reassembler.hasOlderInFlightFrame(before: remoteDesktopTileSeqFlag | 5))
        #expect(!reassembler.hasActiveKeyframeInProgress(nowNs: 10_000_000))
        #expect(!reassembler.hasStuckIncompleteFrame(thresholdNs: 180_000_000, nowNs: 250_000_000))
        reassembler.dropOlderThan(10)
        #expect(reassembler.activeFrameCount == 0)

        // 3. Padded 1472B DPLPMTUD ORBU PING/PONG and Host blackhole step-down PONG trailer
        let key = SymmetricKey(data: Data(repeating: 0x5a, count: 32))
        let paddedPing = try RemoteDesktopUdpPacket.encodePing(
            token: "tok-dplpmtud-2026",
            key: key,
            clientSeq: 19,
            verifiedMaxDatagramBytes: nil,
            padToDatagramBytes: 1472
        )
        #expect(paddedPing.count == 1472)
        let openedPing = try RemoteDesktopUdpPacket.decodeHandshakeWithMtu(
            paddedPing,
            expectedType: RemoteDesktopUdpPacket.pingType,
            key: key,
            expectedToken: "tok-dplpmtud-2026"
        )
        #expect(openedPing.clientSeq == 19)
        #expect(openedPing.verifiedMaxDatagramBytes == nil)

        let stepDownPong = try RemoteDesktopUdpPacket.encodePing(
            token: "tok-dplpmtud-2026",
            key: key,
            clientSeq: 20,
            packetType: RemoteDesktopUdpPacket.pongType,
            verifiedMaxDatagramBytes: 1200
        )
        let openedPong = try RemoteDesktopUdpPacket.decodeHandshakeWithMtu(
            stepDownPong,
            expectedType: RemoteDesktopUdpPacket.pongType,
            key: key,
            expectedToken: "tok-dplpmtud-2026"
        )
        #expect(openedPong.clientSeq == 20)
        #expect(openedPong.verifiedMaxDatagramBytes == 1200)

        // 4. Dynamic KCP MTU step-up (1436B) and step-down (1164B) re-slices sndQueue to <= 1164B
        var sentPackets: [Data] = []
        let kcpTx = SessionP2PKcp(conv: 0x99887766) { pkt in sentPackets.append(pkt) }
        let kcpRx = SessionP2PKcp(conv: 0x99887766) { _ in }
        kcpTx.setMtu(1436)
        kcpRx.setMtu(1436)
        let payload = Data((0..<8000).map { UInt8(($0 * 13) & 0xff) })
        kcpTx.send(payload)
        kcpTx.setMtu(1164)
        #expect(!kcpTx.hasOversizedInFlightSegments)
        kcpTx.flush(nowMs: 100)
        for pkt in sentPackets {
            #expect(pkt.count <= 1164)
            _ = kcpRx.input(pkt, nowMs: 100)
        }
        #expect(kcpRx.recv() == payload)
    }

    @Test("Tile-first reassembler eviction & admission guard protects 4K IDR keyframes under lossless tile bursts")
    func reassemblerProtectsIdrKeyframeFromLosslessTileFlood() throws {
        let reassembler = RemoteDesktopUdpReassembler(maxInFlightFrames: 16, ttlNs: 500_000_000)
        let idrPayload = Data(repeating: 0x65, count: 5_980)
        let idrFrame = RemoteDesktopMediaFrame(
            codec: .h264,
            keyframe: true,
            width: 3840,
            height: 2160,
            scalePercent: 200,
            seq: 500,
            timestampMs: 1_000,
            data: idrPayload
        )
        let idrOrbd = try idrFrame.encode()
        #expect(idrOrbd.count == 6_000)

        for idx in 0..<59 {
            let slice = idrOrbd.subdata(in: (idx * 100)..<((idx + 1) * 100))
            #expect(
                reassembler.ingest(
                    .init(frameSeq: 500, chunkIndex: idx, chunkCount: 60, payload: slice),
                    nowNs: UInt64(1_000_000 + idx * 1_000)
                ) == nil
            )
        }
        // Flood 20 incomplete multi-chunk png_tile frames -> must evict older png_tiles, NEVER the IDR!
        for t in UInt32(1)...UInt32(20) {
            #expect(
                reassembler.ingest(
                    .init(frameSeq: remoteDesktopTileSeqFlag | t, chunkIndex: 0, chunkCount: 3, payload: Data([1, 2, 3, 4])),
                    nowNs: UInt64(2_000_000 + Int(t) * 1_000)
                ) == nil
            )
        }
        let completedIdr = try #require(
            reassembler.ingest(
                .init(frameSeq: 500, chunkIndex: 59, chunkCount: 60, payload: idrOrbd.subdata(in: 5900..<6000)),
                nowNs: 3_000_000
            )
        )
        #expect(completedIdr.data == idrOrbd)

        // When all 16 slots hold active video frames (1 IDR + 15 P-frames), incoming png_tile is dropped at admission,
        // and a 17th incoming P-frame evicts the oldest P-frame rather than the IDR keyframe.
        let fullReasm = RemoteDesktopUdpReassembler(maxInFlightFrames: 16, ttlNs: 500_000_000)
        let kf600 = try RemoteDesktopMediaFrame(
            codec: .h264,
            keyframe: true,
            width: 1920,
            height: 1080,
            scalePercent: 100,
            seq: 600,
            timestampMs: 2_000,
            data: Data(repeating: 0x65, count: 180)
        ).encode()
        #expect(fullReasm.ingest(.init(frameSeq: 600, chunkIndex: 0, chunkCount: 2, payload: kf600.subdata(in: 0..<100)), nowNs: 10_000_000) == nil)
        for pSeq in UInt32(601)...UInt32(615) {
            let pf = try RemoteDesktopMediaFrame(
                codec: .h264,
                keyframe: false,
                width: 1920,
                height: 1080,
                scalePercent: 100,
                seq: pSeq,
                timestampMs: 2_010,
                data: Data(repeating: 0x41, count: 180)
            ).encode()
            #expect(fullReasm.ingest(.init(frameSeq: pSeq, chunkIndex: 0, chunkCount: 2, payload: pf.subdata(in: 0..<100)), nowNs: 10_000_000 + UInt64(pSeq) * 1_000) == nil)
        }
        // Admission guard drops optional png_tile
        #expect(fullReasm.ingest(.init(frameSeq: remoteDesktopTileSeqFlag | 99, chunkIndex: 0, chunkCount: 2, payload: Data([9, 9])), nowNs: 12_000_000) == nil)
        // 17th video frame evicts P-frame 601, keeping IDR 600 alive
        let pf616 = try RemoteDesktopMediaFrame(
            codec: .h264,
            keyframe: false,
            width: 1920,
            height: 1080,
            scalePercent: 100,
            seq: 616,
            timestampMs: 2_020,
            data: Data(repeating: 0x41, count: 180)
        ).encode()
        #expect(fullReasm.ingest(.init(frameSeq: 616, chunkIndex: 0, chunkCount: 2, payload: pf616.subdata(in: 0..<100)), nowNs: 13_000_000) == nil)
        let assembled600 = try #require(
            fullReasm.ingest(.init(frameSeq: 600, chunkIndex: 1, chunkCount: 2, payload: kf600.subdata(in: 100..<kf600.count)), nowNs: 14_000_000)
        )
        #expect(assembled600.data == kf600)
    }

    @Test("Dynamic lossless tile budget covers 4K canvases, ahead lossless tile requests PLI, and iOS UDP candidate refresh resets baseline MTU")
    func dynamicLosslessBudgetAheadTilePliAndCandidateRefreshBaselineReset() async throws {
        // 1. Dynamic byte budget & covered-tile geometry pruning
        #expect(computeMaxActiveLosslessTileBytes(canvasWidth: 1920, canvasHeight: 1080) == 16 * 1024 * 1024)
        #expect(computeMaxActiveLosslessTileBytes(canvasWidth: 3840, canvasHeight: 2160) >= 42 * 1024 * 1024)
        #expect(isLosslessTileCoveredBy(existingX: 240, existingY: 0, existingW: 288, existingH: 272, coverX: 0, coverY: 0, coverW: 1040, coverH: 1040) == true)
        #expect(isLosslessTileCoveredBy(existingX: 240, existingY: 0, existingW: 288, existingH: 272, coverX: 0, coverY: 0, coverW: 500, coverH: 272) == false)

        // 2. Ahead lossless tile (`baseVideoSeq = 15` arriving when decoder is settled at `seq = 14`) emits immediate PLI!
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        var px: [UInt8] = [40, 80, 120, 255]
        let cg = try #require(
            px.withUnsafeMutableBytes { buf -> CGImage? in
                guard let ctx = CGContext(
                    data: buf.baseAddress,
                    width: 1,
                    height: 1,
                    bitsPerComponent: 8,
                    bytesPerRow: 4,
                    space: colorSpace,
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
                ) else { return nil }
                return ctx.makeImage()
            }
        )
        let jpegData = NSMutableData()
        let jpegDest = try #require(CGImageDestinationCreateWithData(jpegData, "public.jpeg" as CFString, 1, nil))
        CGImageDestinationAddImage(jpegDest, cg, nil)
        #expect(CGImageDestinationFinalize(jpegDest))

        let pngData = NSMutableData()
        let pngDest = try #require(CGImageDestinationCreateWithData(pngData, "public.png" as CFString, 1, nil))
        CGImageDestinationAddImage(pngDest, cg, nil)
        #expect(CGImageDestinationFinalize(pngDest))

        final class AckBox: @unchecked Sendable {
            private let lock = NSLock()
            var acks: [(Int, Bool)] = []
            func record(_ seq: Int, _ pli: Bool) {
                lock.withLock { acks.append((seq, pli)) }
            }
            func snapshot() -> [(Int, Bool)] {
                lock.withLock { acks }
            }
        }
        let ackBox = AckBox()
        let decoder = RemoteDesktopVideoDecoder()
        decoder.onFrameAck = { _, lastSeq, _, reqKf in
            ackBox.record(lastSeq, reqKf)
        }
        decoder.enqueue(
            RemoteDesktopMediaFrame(
                codec: .jpeg,
                keyframe: true,
                width: 64,
                height: 64,
                scalePercent: 100,
                seq: 14,
                timestampMs: 1_000,
                data: jpegData as Data
            ),
            sessionId: "orbis-desktop:ahead-tile-pli"
        )
        let aheadTilePayload = try RemoteDesktopLosslessTilePayload(
            baseVideoSeq: 15,
            tileX: 0,
            tileY: 0,
            tileW: 1,
            tileH: 1,
            pngData: pngData as Data
        ).encode()
        decoder.enqueue(
            RemoteDesktopMediaFrame(
                codec: .h264,
                isLosslessTile: true,
                keyframe: false,
                width: 64,
                height: 64,
                scalePercent: 100,
                seq: remoteDesktopTileSeqFlag | 1,
                timestampMs: 1_220,
                data: aheadTilePayload
            ),
            sessionId: "orbis-desktop:ahead-tile-pli"
        )
        try await Task.sleep(nanoseconds: 60_000_000)
        let recordedAcks = ackBox.snapshot()
        #expect(recordedAcks.count == 2)
        #expect(recordedAcks[0].0 == 14 && recordedAcks[0].1 == false)
        #expect(recordedAcks[1].0 == 14 && recordedAcks[1].1 == true)

        // 3. Bug #4 regression: iOS `RemoteDesktopUdpClient.connect(offer:)` on candidate refresh notifies baseline 1200B MTU
        let hostSock1 = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        let hostSock2 = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        #expect(hostSock1 >= 0 && hostSock2 >= 0)
        defer {
            Darwin.close(hostSock1)
            Darwin.close(hostSock2)
        }
        func bindLocalPort(_ fd: Int32) -> Int {
            var sin = sockaddr_in()
            sin.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            sin.sin_family = sa_family_t(AF_INET)
            sin.sin_port = 0
            _ = "127.0.0.1".withCString { inet_pton(AF_INET, $0, &sin.sin_addr) }
            _ = withUnsafePointer(to: &sin) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
            var out = sockaddr_in()
            var len = socklen_t(MemoryLayout<sockaddr_in>.size)
            _ = withUnsafeMutablePointer(to: &out) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.getsockname(fd, $0, &len)
                }
            }
            var tv = timeval(tv_sec: 1, tv_usec: 0)
            _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
            return Int(UInt16(bigEndian: out.sin_port))
        }
        let port1 = bindLocalPort(hostSock1)
        let port2 = bindLocalPort(hostSock2)
        let rawKey = Data((0..<32).map { UInt8(($0 * 11 + 5) & 0xff) })
        let keyB64 = Base64URL.encode(rawKey)
        let symKey = try RemoteDesktopUdpPacket.symmetricKey(fromBase64URL: keyB64)
        let tok = "ios_cand_refresh_mtu_reset"

        final class MtuBox: @unchecked Sendable {
            private let lock = NSLock()
            var values: [Int] = []
            func append(_ v: Int) { lock.withLock { values.append(v) } }
            func snapshot() -> [Int] { lock.withLock { values } }
        }
        let mtuBox = MtuBox()
        let udpClient = RemoteDesktopUdpClient()
        defer { udpClient.stop() }
        udpClient.onVerifiedMtuChanged = { mtuBox.append($0) }

        udpClient.connect(offer: RemoteDesktopUdpOffer(
            sessionKey: keyB64,
            token: tok,
            candidates: [RemoteDesktopUdpCandidate(address: "127.0.0.1", port: port1, family: "ipv4")],
            supportsDirectControl: true,
            maxUdpDatagramBytes: 1472
        ))

        // Answer initial probe + 1360B padded DPLPMTUD probe on hostSock1 so client upgrades MTU > 1200B
        var rxBuf = [UInt8](repeating: 0, count: 2048)
        for _ in 0..<4 {
            var peerSin = sockaddr_in()
            var peerLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let n = rxBuf.withUnsafeMutableBytes { raw -> Int in
                withUnsafeMutablePointer(to: &peerSin) { pPtr in
                    pPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                        Darwin.recvfrom(hostSock1, raw.baseAddress, raw.count, 0, saPtr, &peerLen)
                    }
                }
            }
            guard n > 0 else { break }
            let pkt = Data(rxBuf[0..<n])
            if let parsed = try? RemoteDesktopUdpPacket.decodeHandshakeWithMtu(pkt, expectedType: RemoteDesktopUdpPacket.pingType, key: symKey, expectedToken: tok) {
                let echoPad = n > 1200 ? n : nil
                let pong = try RemoteDesktopUdpPacket.encodePing(
                    token: tok,
                    key: symKey,
                    clientSeq: parsed.clientSeq,
                    packetType: RemoteDesktopUdpPacket.pongType,
                    padToDatagramBytes: echoPad
                )
                _ = pong.withUnsafeBytes { pBuf in
                    withUnsafePointer(to: &peerSin) { pPtr in
                        pPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                            Darwin.sendto(hostSock1, pBuf.baseAddress, pong.count, 0, saPtr, peerLen)
                        }
                    }
                }
                if n >= 1360 { break }
            }
        }
        try await Task.sleep(nanoseconds: 50_000_000)
        #expect(mtuBox.snapshot().contains(where: { $0 >= 1360 }))

        // Refresh candidates onto port2 (1200B path) via `connect(offer:)`: MUST immediately notify baseline `1200`!
        udpClient.connect(offer: RemoteDesktopUdpOffer(
            sessionKey: keyB64,
            token: tok,
            candidates: [RemoteDesktopUdpCandidate(address: "127.0.0.1", port: port2, family: "ipv4")],
            supportsDirectControl: true,
            maxUdpDatagramBytes: 1200
        ))
        try await Task.sleep(nanoseconds: 50_000_000)
        #expect(mtuBox.snapshot().last == 1200)
    }

    @Test("iOS RemoteDesktopController retains active Build-to-Lossless tiles across Fullscreen/Mini-Window remounts and invalidates on new video frame or config switch")
    @MainActor
    func controllerRetainsActiveLosslessTilesAcrossRemountsAndInvalidatesCleanly() async throws {
        // Encode a real 64x64 H.264 Annex-B IDR + P-frame via VideoToolbox so RemoteDesktopController decodes real H.264 frames!
        func encodeTwoH264Frames(width: Int, height: Int) throws -> (idr: Data, delta: Data) {
            var sessionOpt: VTCompressionSession?
            let status = VTCompressionSessionCreate(
                allocator: kCFAllocatorDefault,
                width: Int32(width),
                height: Int32(height),
                codecType: kCMVideoCodecType_H264,
                encoderSpecification: nil,
                imageBufferAttributes: nil,
                compressedDataAllocator: nil,
                outputCallback: nil,
                refcon: nil,
                compressionSessionOut: &sessionOpt
            )
            #expect(status == noErr)
            let session = try #require(sessionOpt)
            defer { VTCompressionSessionInvalidate(session) }
            VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
            VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
            VTCompressionSessionPrepareToEncodeFrames(session)

            final class OutBox: @unchecked Sendable {
                private let lock = NSLock()
                var annexBFrames: [Data] = []
                func push(_ d: Data) { lock.withLock { annexBFrames.append(d) } }
                func all() -> [Data] { lock.withLock { annexBFrames } }
            }
            let box = OutBox()

            for idx in 0..<2 {
                var pbOpt: CVPixelBuffer?
                CVPixelBufferCreate(kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA, nil, &pbOpt)
                let pb = try #require(pbOpt)
                CVPixelBufferLockBaseAddress(pb, [])
                if let base = CVPixelBufferGetBaseAddress(pb) {
                    memset(base, Int32(40 + idx * 60), CVPixelBufferGetBytesPerRow(pb) * height)
                }
                CVPixelBufferUnlockBaseAddress(pb, [])
                let props: [CFString: Any]? = idx == 0 ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] : nil
                let pts = CMTime(value: Int64(idx), timescale: 30)
                VTCompressionSessionEncodeFrame(
                    session,
                    imageBuffer: pb,
                    presentationTimeStamp: pts,
                    duration: .invalid,
                    frameProperties: props as CFDictionary?,
                    infoFlagsOut: nil
                ) { st, _, sb in
                    guard st == noErr, let sb, CMSampleBufferDataIsReady(sb) else { return }
                    var out = Data()
                    let startCode: [UInt8] = [0x00, 0x00, 0x00, 0x01]
                    if let fmt = CMSampleBufferGetFormatDescription(sb) {
                        var spsPtr: UnsafePointer<UInt8>?
                        var spsLen = 0
                        if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: 0, parameterSetPointerOut: &spsPtr, parameterSetSizeOut: &spsLen, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil) == noErr,
                           let spsPtr {
                            out.append(contentsOf: startCode)
                            out.append(spsPtr, count: spsLen)
                        }
                        var ppsPtr: UnsafePointer<UInt8>?
                        var ppsLen = 0
                        if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: 1, parameterSetPointerOut: &ppsPtr, parameterSetSizeOut: &ppsLen, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil) == noErr,
                           let ppsPtr {
                            out.append(contentsOf: startCode)
                            out.append(ppsPtr, count: ppsLen)
                        }
                    }
                    if let bb = CMSampleBufferGetDataBuffer(sb) {
                        var total = 0
                        var rawPtr: UnsafeMutablePointer<Int8>?
                        if CMBlockBufferGetDataPointer(bb, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &total, dataPointerOut: &rawPtr) == kCMBlockBufferNoErr,
                           let rawPtr {
                            let bytes = UnsafeRawPointer(rawPtr).assumingMemoryBound(to: UInt8.self)
                            var offset = 0
                            while offset + 4 <= total {
                                let nalLen = (Int(bytes[offset]) << 24) | (Int(bytes[offset + 1]) << 16) | (Int(bytes[offset + 2]) << 8) | Int(bytes[offset + 3])
                                offset += 4
                                guard nalLen > 0, offset + nalLen <= total else { break }
                                out.append(contentsOf: startCode)
                                out.append(bytes.advanced(by: offset), count: nalLen)
                                offset += nalLen
                            }
                        }
                    }
                    if !out.isEmpty {
                        box.push(out)
                    }
                }
                VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: pts)
            }
            let frames = box.all()
            #expect(frames.count == 2)
            return (frames[0], frames[1])
        }

        let (idrAnnexB, deltaAnnexB) = try encodeTwoH264Frames(width: 64, height: 64)

        let colorSpace = CGColorSpaceCreateDeviceRGB()
        var px: [UInt8] = [10, 200, 90, 255]
        let cg = try #require(
            px.withUnsafeMutableBytes { buf -> CGImage? in
                guard let ctx = CGContext(
                    data: buf.baseAddress,
                    width: 8,
                    height: 8,
                    bitsPerComponent: 8,
                    bytesPerRow: 32,
                    space: colorSpace,
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
                ) else { return nil }
                return ctx.makeImage()
            }
        )
        let pngData = NSMutableData()
        let pngDest = try #require(CGImageDestinationCreateWithData(pngData, "public.png" as CFString, 1, nil))
        CGImageDestinationAddImage(pngDest, cg, nil)
        #expect(CGImageDestinationFinalize(pngDest))

        let controller = RemoteDesktopController()
        controller.updateNegotiatedHostFeatures([hostRemoteDesktopFeature, hostRemoteDesktopLosslessFeature, hostUdpDplpmtudFeature])
        controller.isReady = { true }
        controller.send = { _ in true }
        #expect(controller.startSession(displayId: "disp-1"))
        let sid = try #require(controller.activeSessionId)
        defer { controller.stopSession(sendStop: false) }

        // 1. Deliver H.264 IDR frame `seq = 10`
        let idrMedia = try RemoteDesktopMediaFrame(
            codec: .h264,
            keyframe: true,
            width: 64,
            height: 64,
            scalePercent: 100,
            seq: 10,
            timestampMs: 500,
            data: idrAnnexB
        ).encode()
        controller.consumeArtifactChunk(ArtifactChunk(runtimeId: remoteDesktopBinaryRuntimeId, transferId: sid, offset: 10, bytes: idrMedia))

        let frameDeadline = ContinuousClock.now + .seconds(2)
        while controller.latestDecodedFrame?.seq != 10 && ContinuousClock.now < frameDeadline {
            try await Task.sleep(nanoseconds: 15_000_000)
        }
        #expect(controller.latestDecodedFrame?.seq == 10)

        // 2. Deliver 3 lossless tiles for `baseVideoSeq = 10` (tile #1 at 0..16, tile #2 at 32..48, tile #3 covering 0..32 -> prunes tile #1!)
        func makeTileChunk(tileSeq: UInt32, x: Int, y: Int, w: Int, h: Int) throws -> ArtifactChunk {
            let tilePayload = try RemoteDesktopLosslessTilePayload(
                baseVideoSeq: 10,
                tileX: x,
                tileY: y,
                tileW: w,
                tileH: h,
                pngData: pngData as Data
            ).encode()
            let media = try RemoteDesktopMediaFrame(
                codec: .h264,
                isLosslessTile: true,
                keyframe: false,
                width: 64,
                height: 64,
                scalePercent: 100,
                seq: remoteDesktopTileSeqFlag | tileSeq,
                timestampMs: 700,
                data: tilePayload
            ).encode()
            return ArtifactChunk(runtimeId: remoteDesktopBinaryRuntimeId, transferId: sid, offset: Int64(remoteDesktopTileSeqFlag | tileSeq), bytes: media)
        }

        var portraitObservedTiles = 0
        let portraitTok = controller.addLosslessTileObserver { _ in portraitObservedTiles += 1 }
        controller.consumeArtifactChunk(try makeTileChunk(tileSeq: 1, x: 0, y: 0, w: 16, h: 16))
        controller.consumeArtifactChunk(try makeTileChunk(tileSeq: 2, x: 32, y: 0, w: 16, h: 16))
        controller.consumeArtifactChunk(try makeTileChunk(tileSeq: 3, x: 0, y: 0, w: 32, h: 32))

        let tileDeadline = ContinuousClock.now + .seconds(2)
        while controller.decodedLosslessTileCount < 3 && ContinuousClock.now < tileDeadline {
            try await Task.sleep(nanoseconds: 15_000_000)
        }
        #expect(portraitObservedTiles == 3)

        // 3. Simulate Portrait -> Fullscreen (`isImmersive`) unmount (`removeLosslessTileObserver`) & remount:
        // `controller.activeLosslessTiles` MUST retain the 2 uncovered tiles (`(32,0,16,16)` and `(0,0,32,32)`) anchored to `seq = 10`!
        controller.removeLosslessTileObserver(portraitTok)
        #expect(controller.activeLosslessTileBaseVideoSeq == 10)
        #expect(controller.activeLosslessTiles.count == 2)
        #expect(controller.activeLosslessTiles[0].tileX == 32 && controller.activeLosslessTiles[0].tileW == 16)
        #expect(controller.activeLosslessTiles[1].tileX == 0 && controller.activeLosslessTiles[1].tileW == 32)

        // 4. Advancing to H.264 delta P-frame `seq = 11` immediately clears stale lossless tiles!
        let deltaMedia = try RemoteDesktopMediaFrame(
            codec: .h264,
            keyframe: false,
            width: 64,
            height: 64,
            scalePercent: 100,
            seq: 11,
            timestampMs: 750,
            data: deltaAnnexB
        ).encode()
        controller.consumeArtifactChunk(ArtifactChunk(runtimeId: remoteDesktopBinaryRuntimeId, transferId: sid, offset: 11, bytes: deltaMedia))
        let deltaDeadline = ContinuousClock.now + .seconds(2)
        while controller.latestDecodedFrame?.seq != 11 && ContinuousClock.now < deltaDeadline {
            try await Task.sleep(nanoseconds: 15_000_000)
        }
        #expect(controller.activeLosslessTiles.isEmpty)
        #expect(controller.activeLosslessTileBaseVideoSeq == nil)
    }

    @Test("clampViewportTranslation sanitizes non-finite scale and translation across background resume")
    func clampViewportTranslationSanitizesNonFiniteValues() {
        let container = CGSize(width: 844, height: 390)
        let fitted = RemoteDesktopInputGeometry.fittedVideoRect(
            containerSize: container,
            videoSize: CGSize(width: 1920, height: 1080)
        )
        let poisoned = RemoteDesktopInputGeometry.clampViewportTranslation(
            CGPoint(x: CGFloat.nan, y: CGFloat.infinity),
            containerSize: container,
            videoRect: fitted,
            scale: 2.5
        )
        #expect(poisoned.x.isFinite && poisoned.y.isFinite)
        #expect(poisoned == .zero)

        let nanScale = RemoteDesktopInputGeometry.clampViewportTranslation(
            CGPoint(x: 120, y: -60),
            containerSize: container,
            videoRect: fitted,
            scale: CGFloat.nan
        )
        #expect(nanScale == .zero)
    }
}
