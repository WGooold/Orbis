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
    // No test-side state machine: decode the same trace used by JUnit and Vitest.
    @Test func crossPlatformP2PStateMachine() throws {
        struct Trace: Decodable {
            struct IP: Decodable { let address: String; let rank: Int }
            struct STUN: Decodable {
                struct Sample: Decodable { let address: String; let port: Int; let serverKey: String }
                let samples: [Sample]; let natKind: String; let portDelta: Int?
            }
            struct Candidates: Decodable {
                struct Step: Decodable {
                    let gen: Int?; let ports: [Int]; let drop: Bool?; let generation: Int; let signature: String
                }
                let ip: String; let natKind: String; let steps: [Step]
            }
            struct Path: Decodable {
                let event: String; let ageMs: UInt64?; let current: [Int]?; let next: [Int]?
                let seq: UInt32?; let highest: UInt32?; let sameTuple: Bool?; let accept: Bool; let expectedHighest: UInt32?
            }
            let ipClassification: [IP]
            let stunClassification: [STUN]
            let candidateGenerationAndOpener: [Candidates]
            let pathNomination: [Path]
        }
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../shared/p2p-state-machine-vectors.json").standardizedFileURL
        let trace = try JSONDecoder().decode(Trace.self, from: Data(contentsOf: file))
        for v in trace.ipClassification { #expect(remoteDesktopCandidatePriorityRank(v.address) == v.rank) }
        for v in trace.stunClassification {
            let result = RemoteDesktopStunCodec.classifySamples(v.samples.map { ($0.address, $0.port) },
                serverKeys: v.samples.map(\.serverKey))
            #expect(result.natKind == v.natKind)
            #expect(result.portDelta == v.portDelta)
        }
        for v in trace.candidateGenerationAndOpener {
            var state: RemoteDesktopUdpOffer?
            for step in v.steps {
                let incoming = RemoteDesktopUdpOffer(sessionKey: "key", token: "token", candidates: step.ports.map {
                    RemoteDesktopUdpCandidate(address: v.ip, port: $0, family: "ipv4")
                }, natKind: v.natKind, candidateGeneration: step.gen)
                let next = reconcileUdpOffer(state, incoming)
                #expect((next == nil) == (step.drop ?? false))
                let snapshot = try #require(next ?? state)
                #expect((snapshot.candidateGeneration ?? 0) == step.generation)
                #expect(birthdayOpenerSignature(v.ip, snapshot.candidates) == step.signature)
                #expect(Set(snapshot.candidates.map(\.port)).count == snapshot.candidates.count)
                state = snapshot
            }
        }
        for v in trace.pathNomination {
            let decision = decidePathNomination(try #require(PathEvent(rawValue: v.event)), ageMs: v.ageMs,
                remoteRank: v.next?[0] ?? 0, localRank: v.next?[1] ?? 0,
                currentRemoteRank: v.current?[0] ?? 0, currentLocalRank: v.current?[1] ?? 0,
                seq: v.seq ?? 0, highest: v.highest ?? 0, sameTuple: v.sameTuple ?? false)
            #expect(decision.accept == v.accept)
            #expect(decision.highest == (v.expectedHighest ?? 0))
        }
    }

    // v0.1.37 strict objects have no extension keys and require three zero reserved bytes.
    // The lease can retain its offer but not the previous handshake's signaling permissions.
    @Test @MainActor func rehandshakeToReleasedHostResumesWithoutV2Fields() throws {
        let desktop = RemoteDesktopController()
        var sent: [[String: Any]] = []
        desktop.isReady = { true }
        desktop.isTransportVerified = { true }
        desktop.send = { sent.append($0); return true }
        desktop.hostSupportsP2PV2 = true
        desktop.setScreenMounted(true)
        #expect(desktop.startSession())
        defer { desktop.stopSession(sendStop: false) }
        let sid = try #require(desktop.activeSessionId)
        #expect(sent.contains { $0["udpCandidateGeneration"] as? Int == 1 })
        desktop.consumeState([
            "type": "host.desktop.state", "platform": "darwin", "activeSessionId": sid,
            "policy": ["enabled": true, "allowInput": true], "permissions": [String: Any](), "displays": [],
            "udpOffer": ["sessionKey": Base64URL.encode(Data(repeating: 7, count: 32)), "token": "rollback-test-token",
                         "candidates": [], "candidateGeneration": 1, "supportsExplicitNomination": true],
        ])
        #expect(desktop.stateSnapshot?.udpOffer?.supportsExplicitNomination == true)
        desktop.handleTransportRehandshaking()
        #expect(desktop.hostSupportsP2PV2 == nil)
        desktop.hostSupportsP2PV2 = false
        sent.removeAll()
        desktop.handleConnectionNegotiated() // v0.1.37 ready, no host.p2p.v2
        let resume = try #require(sent.first { $0["requestKeyframe"] as? Bool == true })
        #expect(resume["sessionId"] as? String == sid)
        #expect(resume["udpCandidateGeneration"] == nil)
        #expect(resume["udpSupportsExplicitNomination"] == nil)
    }

    @Test func v2NominationIsOptInOnTheWire() throws {
        for v2 in [false, true] {
            let features = ["device.features", hostSessionP2PFeature] + (v2 ? [hostP2PV2Feature] : [])
            let announced = deviceAgentFeatures(["hostFeatures": features]).contains(hostP2PV2Feature)
            #expect(announced == v2)
            let sid = "orbis-desktop:compatibility"
            let generation = announced ? 1 : nil
            for msg in [buildHostDesktopStartMessage(requestId: "start", sessionId: sid, udpCandidateGeneration: generation),
                        buildHostDesktopConfigureMessage(requestId: "cfg", sessionId: sid, udpCandidateGeneration: generation)] {
                #expect((msg["udpCandidateGeneration"] != nil) == v2)
                #expect((msg["udpSupportsExplicitNomination"] != nil) == v2)
                for ready in [nil, false] {
                    let replay = RelayTransport.relayPayload(msg, supportsP2PV2: ready)
                    #expect(replay["udpCandidateGeneration"] == nil && replay["udpSupportsExplicitNomination"] == nil)
                }
            }
            let key = SymmetricKey(size: .bits256)
            let token = "orbis-compatibility-udp"
            let check = try RemoteDesktopUdpPacket.encodePing(token: token, key: key, clientSeq: 1)
            let selected = try RemoteDesktopUdpPacket.encodePing(token: token, key: key, clientSeq: 2, nominate: announced)
            let pong = try RemoteDesktopUdpPacket.encodePing(token: token, key: key, clientSeq: 2,
                packetType: RemoteDesktopUdpPacket.pongType, nominate: true)
            #expect(check[5] == 0 && pong[5] == 0)
            #expect(selected[5] == (v2 ? orbuProbeFlagNominate : 0))
            #expect(check.count == selected.count)
        }
    }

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

        // Explicit Return key ("\n") sends physical Enter, whereas multi-char blocks carrying "\n"
        // (IME clipboard paste / trailing-newline code snippet) deliver via Host Pasteboard + Cmd+V without Enter.
        store.remoteDesktop.sendText("\n")
        let explicitEnterMsg = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.input" })
        let explicitEnterEv = try #require((explicitEnterMsg["events"] as? [[String: Any]])?.first)
        #expect(explicitEnterEv["kind"] as? String == "key" && explicitEnterEv["key"] as? String == "Enter")

        let beforeMultilineCount = transport.sent.count
        store.remoteDesktop.sendText("你好\n世界\n")
        let afterPasteMsgs = Array(transport.sent.dropFirst(beforeMultilineCount))
        let pasteClipReq = try #require(afterPasteMsgs.first { $0["type"] as? String == "host.desktop.clipboard" })
        #expect(pasteClipReq["action"] as? String == "write")
        #expect(pasteClipReq["text"] as? String == "你好\n世界\n")
        #expect(!afterPasteMsgs.contains { $0["type"] as? String == "host.desktop.input" })
        let pasteReqId = try #require(pasteClipReq["requestId"] as? String)
        await transport.emit([
            "type": "host.desktop.clipboard.result",
            "protocolVersion": orbisProtocolVersion,
            "requestId": pasteReqId,
            "sessionId": sid,
            "ok": true,
        ])
        let pasteKeyMsg = try #require(transport.sent.last { $0["type"] as? String == "host.desktop.input" })
        let pasteKeyEv = try #require((pasteKeyMsg["events"] as? [[String: Any]])?.first)
        #expect(pasteKeyEv["kind"] as? String == "key" && pasteKeyEv["key"] as? String == "v")
        #expect(pasteKeyEv["modifiers"] as? [String] == ["meta"])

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
        #expect(winShortcuts.count == 8)
        #expect(macShortcuts.count == 8)

        let winFn = remoteDesktopPcFunctionStripKeys(isMacHost: false)
        let macFn = remoteDesktopPcFunctionStripKeys(isMacHost: true)
        #expect(winFn.prefix(7).map(\.id) == ["esc", "tab", "del", "arr_left", "arr_down", "arr_up", "arr_right"])
        #expect(macFn.first { $0.id == "del" }?.label == "Del")
        #expect(winFn.contains { $0.id == "f12" })
        #expect(winFn.contains { $0.id == "ins" })
        #expect(!macFn.contains { $0.id == "ins" })

        let abcRows = remoteDesktopPcMainRows(isMacHost: false, symbolLayer: false)
        let symRows = remoteDesktopPcMainRows(isMacHost: true, symbolLayer: true)
        #expect(abcRows.count == 5)
        #expect(symRows.count == 5)
        for row in abcRows + symRows {
            let totalWeight = row.reduce(CGFloat(0)) { $0 + $1.weight }
            #expect(abs(totalWeight - 10.0) < 0.001)
            for spec in row {
                let hasCjk = spec.label.unicodeScalars.contains { $0.value >= 0x4E00 && $0.value <= 0x9FFF }
                #expect(!hasCjk)
            }
        }
        #expect(abcRows[3].last?.id == "bksp")
        #expect(abcRows[4].last?.id == "enter")
        #expect(abcRows[4].first { $0.id == "space" }?.label == "")
        #expect(abcRows[4].first?.label == "#+=")
        #expect(symRows[4].first?.label == "ABC")

        let allAsciiSymbols = Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~".map { String($0) })
        var reachableSymbols = Set<String>()
        for spec in abcRows[0] {
            if let s = spec.shiftLabel { reachableSymbols.insert(s) }
        }
        for row in symRows[1...3] {
            for spec in row where spec.role == .character && !spec.label.isEmpty {
                reachableSymbols.insert(spec.label)
            }
        }
        #expect(reachableSymbols == allAsciiSymbols)

        // Armed Ctrl + spacebar from phone IME sends Ctrl+Space key press instead of raw space text
        desktop.toggleModifier(.ctrl)
        desktop.sendText(" ")
        let spaceChord = (sent.last?["events"] as? [[String: Any]])?.first
        #expect(spaceChord?["kind"] as? String == "key")
        #expect(spaceChord?["key"] as? String == "Space")
        #expect(spaceChord?["modifiers"] as? [String] == ["ctrl"])
        #expect(desktop.stickyModifiers.isEmpty)

        // Armed Shift alone intercepts 1-char ASCII alnum in Stage IME commit and symbol layer exposes US-ANSI shiftLabels
        var shiftOnlyMods = RemoteDesktopStickyModifiers()
        shiftOnlyMods.toggle(.shift)
        #expect(remoteDesktopShouldInterceptImeScalar(UnicodeScalar("a"), stickyModifiers: shiftOnlyMods))
        #expect(remoteDesktopShouldInterceptImeScalar(UnicodeScalar("1"), stickyModifiers: shiftOnlyMods))
        #expect(!remoteDesktopShouldInterceptImeScalar(UnicodeScalar(" "), stickyModifiers: shiftOnlyMods))
        #expect(symRows[1].first { $0.label == "-" }?.shiftLabel == "_")
        #expect(symRows[1].first { $0.label == "[" }?.shiftLabel == "{")
        #expect(symRows[2].first { $0.label == ";" }?.shiftLabel == ":")
        #expect(symRows[2].first { $0.label == "/" }?.shiftLabel == "?")
        #expect(symRows[3].first { $0.label == "," }?.shiftLabel == "<")
    }

    @Test("Filters Fake-IP TUN UDP candidates (198.18.0.0/15) and coalesces 60fps ACKs without delaying first ACK or PLI")
    func filtersFakeIpTunCandidatesAndCoalescesAcks() async throws {
        let candidates = [
            RemoteDesktopUdpCandidate(address: "198.18.0.1", port: 54321, family: "ipv4"),
            RemoteDesktopUdpCandidate(address: "198.19.0.2", port: 54321, family: "ipv4"),
            RemoteDesktopUdpCandidate(address: "169.254.1.2", port: 54321, family: "ipv4"),
            RemoteDesktopUdpCandidate(address: "2001:db8::9", port: 54321, family: "ipv6"),
            RemoteDesktopUdpCandidate(address: "2001:2::9", port: 54321, family: "ipv6"),
            RemoteDesktopUdpCandidate(address: "2409:8900::9", port: 54321, family: "ipv6"),
            RemoteDesktopUdpCandidate(address: "100.90.24.47", port: 54321, family: "ipv4"),
            RemoteDesktopUdpCandidate(address: "192.168.1.103", port: 54321, family: "ipv4"),
        ]
        let ranked = rankRemoteDesktopUdpCandidates(candidates, allowLoopback: false)
        #expect(ranked.map(\.address) == ["192.168.1.103", "2409:8900::9", "100.90.24.47"])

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

        // 2. Verify IPv6 ULA & Teredo filtering while ranking native CERNET2 (2001:da8::, rank=2) ahead of Tailscale (fd7a:115c:a1e0::, rank=3)
        let v6Ranked = rankRemoteDesktopUdpCandidates([
            RemoteDesktopUdpCandidate(address: "fd12:3456:789a::1", port: 50000, family: "ipv6"),
            RemoteDesktopUdpCandidate(address: "2001:0:4136:e378::1", port: 50000, family: "ipv6"),
            RemoteDesktopUdpCandidate(address: "2001:da8:201:1208::88", port: 50000, family: "ipv6"),
            RemoteDesktopUdpCandidate(address: "fd7a:115c:a1e0::42", port: 50000, family: "ipv6"),
        ], allowLoopback: false)
        #expect(v6Ranked.map(\.address) == ["2001:da8:201:1208::88", "fd7a:115c:a1e0::42"])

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
        client.steadyKeepaliveTickInterval = 20
        client.onActiveChanged = { box.setActive($0) }
        client.onRttMs = { box.setRtt($0) }
        client.onMediaFrame = { box.setFrame($0) }

        client.connect(offer: RemoteDesktopUdpOffer(
            sessionKey: keyB64,
            token: token,
            candidates: [RemoteDesktopUdpCandidate(address: "127.0.0.1", port: advertisedStunPort, family: "ipv4")],
            natKind: "easy_sym",
            portDelta: 2,
            candidateGeneration: 1,
            supportsExplicitNomination: true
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
            guard pkt[5] == 0, let probe = try? RemoteDesktopUdpPacket.decodeHandshakeWithSeq(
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
            // The peer-reflexive sender (not the advertised port) must immediately receive NOMINATE.
            let count = Darwin.recv(hostSock, &buf, buf.count, 0)
            guard count == n && buf[4] == RemoteDesktopUdpPacket.pingType && buf[5] == orbuProbeFlagNominate else { return false }
            // A silent downlink gets another nomination before the regular 20-tick keepalive.
            let retry = Darwin.recv(hostSock, &buf, buf.count, 0)
            return retry == n && buf[5] == orbuProbeFlagNominate
        }

        #expect(await hostTask.value)
        client.setHostAllowsV2(false)
        client.wakeOnForeground()
        let legacyFlag = await Task.detached { () -> UInt8? in
            var buf = [UInt8](repeating: 0, count: 1024)
            return Darwin.recv(hostSock, &buf, buf.count, 0) > 5 ? buf[5] : nil
        }.value
        #expect(legacyFlag == 0)
        for _ in 0..<50 {
            if box.snapshot().2 != nil { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        let (isActive, rttMs, deliveredFrame) = box.snapshot()
        #expect(isActive)
        #expect(rttMs != nil)
        #expect(deliveredFrame == expectedFrame)
    }

    @Test("Asymmetric Birthday Collision: 5G Hard-Symmetric iOS client opens auxiliary FDs against Campus Cone APDF Host and promotes winning FD")
    func asymmetricBirthdayCollisionHardSymClientToCampusConeHost() async throws {
        // 1. Verify PBA 256-block spiral + 4500 exclusion in Swift port schedule
        let schedule = RemoteDesktopStunCodec.buildBirthdayScanPorts(
            basePorts: [40_970],
            excludedPorts: [40_970, 40_971],
            maxProbes: 1_200,
            seed: 0x2468_ace1
        )
        #expect(schedule.count == 1_200)
        #expect(!schedule.contains(4_500))
        #expect(!schedule.contains(40_970))
        #expect(!schedule.contains(40_971))
        let pbaPrefix = Set(schedule.prefix(254))
        #expect(pbaPrefix.count == 254)
        for p in pbaPrefix {
            #expect((40_960...41_215).contains(Int(p)))
        }

        // 2. Bind two local STUN responder sockets returning >30,000-delta ports so client classifies `hard_sym`
        func bindLocalUdp() -> (fd: Int32, port: Int) {
            let fd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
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
            var actual = sockaddr_in()
            var len = socklen_t(MemoryLayout<sockaddr_in>.size)
            _ = withUnsafeMutablePointer(to: &actual) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.getsockname(fd, $0, &len)
                }
            }
            var tv = timeval(tv_sec: 0, tv_usec: 150_000)
            _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
            return (fd, Int(UInt16(bigEndian: actual.sin_port)))
        }

        let stunA = bindLocalUdp()
        let stunB = bindLocalUdp()
        let campusHost = bindLocalUdp()
        defer {
            Darwin.close(campusHost.fd)
        }

        final class StopFlag: @unchecked Sendable {
            private let lock = NSLock()
            private var stopped = false
            func stop() { lock.withLock { stopped = true } }
            var isStopped: Bool { lock.withLock { stopped } }
        }
        let stunStop = StopFlag()
        let stunAFd = stunA.fd
        let stunBFd = stunB.fd
        let stunResponderTask = Task.detached {
            defer {
                Darwin.close(stunAFd)
                Darwin.close(stunBFd)
            }
            func makeStunSuccess(txId: Data, ip: [UInt8], port: UInt16) -> Data {
                var pkt = Data()
                pkt.append(contentsOf: [0x01, 0x01, 0x00, 0x0c])
                pkt.append(contentsOf: [0x21, 0x12, 0xa4, 0x42])
                pkt.append(txId)
                pkt.append(contentsOf: [0x00, 0x20, 0x00, 0x08, 0x00, 0x01])
                let xPort = port ^ 0x2112
                pkt.append(UInt8((xPort >> 8) & 0xff))
                pkt.append(UInt8(xPort & 0xff))
                let cookie: [UInt8] = [0x21, 0x12, 0xa4, 0x42]
                for i in 0..<4 {
                    pkt.append(ip[i] ^ cookie[i])
                }
                return pkt
            }
            var buf = [UInt8](repeating: 0, count: 512)
            while !stunStop.isStopped {
                for (fd, fakePort) in [(stunAFd, UInt16(19_100)), (stunBFd, UInt16(53_840))] {
                    var peer = sockaddr_storage()
                    var peerLen = socklen_t(MemoryLayout<sockaddr_storage>.size)
                    let n = withUnsafeMutablePointer(to: &peer) { p in
                        p.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                            Darwin.recvfrom(fd, &buf, buf.count, MSG_DONTWAIT, $0, &peerLen)
                        }
                    }
                    if n >= 20 && buf[0] == 0x00 && buf[1] == 0x01 {
                        let txId = Data(buf[8..<20])
                        let resp = makeStunSuccess(txId: txId, ip: [223, 104, 64, 18], port: fakePort)
                        withUnsafePointer(to: &peer) { p in
                            p.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                                resp.withUnsafeBytes { raw in
                                    if let base = raw.baseAddress {
                                        _ = Darwin.sendto(fd, base, resp.count, 0, sa, peerLen)
                                    }
                                }
                            }
                        }
                    }
                }
                try? await Task.sleep(for: .milliseconds(5))
            }
        }
        defer {
            stunStop.stop()
            stunResponderTask.cancel()
        }

        let rawKey = Data((0..<32).map { UInt8(($0 * 11 + 5) & 0xff) })
        let keyB64 = Base64URL.encode(rawKey)
        let key = try RemoteDesktopUdpPacket.symmetricKey(fromBase64URL: keyB64)
        let token = "bday_ios_5g_token_202612"

        final class StateBox: @unchecked Sendable {
            private let lock = NSLock()
            var natKind = "unknown"
            var active = false
            var frame: RemoteDesktopMediaFrame?
            var kcp: Data?
            func setNat(_ k: String) { lock.withLock { natKind = k } }
            func setActive(_ v: Bool) { lock.withLock { if v { active = true } } }
            func setFrame(_ f: RemoteDesktopMediaFrame) { lock.withLock { frame = f } }
            func setKcp(_ d: Data) { lock.withLock { kcp = d } }
            func snapshot() -> (String, Bool, RemoteDesktopMediaFrame?, Data?) {
                lock.withLock { (natKind, active, frame, kcp) }
            }
        }
        let state = StateBox()
        let client = RemoteDesktopUdpClient()
        defer { client.stop() }
        client.allowPrivateBirthdayTargetsForTesting = true
        client.stunTargetsOverrideForTesting = [
            ("127.0.0.1", UInt16(stunA.port)),
            ("127.0.0.1", UInt16(stunB.port)),
        ]
        client.birthdayAuxSocketCount = 20
        client.birthdayOpenerDelayMs = 10
        client.onActiveChanged = { state.setActive($0) }
        client.onMediaFrame = { state.setFrame($0) }
        client.onKcpPacket = { state.setKcp($0) }

        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            client.prepareInitialCandidates(maxWaitMs: 300) { _, kind, _ in
                state.setNat(kind)
                cont.resume()
            }
        }
        #expect(state.snapshot().0 == "hard_sym")

        client.connect(offer: RemoteDesktopUdpOffer(
            sessionKey: keyB64,
            token: token,
            candidates: [RemoteDesktopUdpCandidate(address: "127.0.0.1", port: campusHost.port, family: "ipv4")],
            natKind: "cone"
        ))

        // Campus Host observes >= 12 distinct local auxiliary UDP ports opened by `client`'s birthday opener!
        var seenAuxPorts: [UInt16] = []
        var seenAuxAddrs: [UInt16: (sockaddr_storage, socklen_t)] = [:]
        var rxBuf = [UInt8](repeating: 0, count: 512)
        let deadline = Date().addingTimeInterval(2.5)
        while seenAuxPorts.count < 12 && Date() < deadline {
            var peer = sockaddr_storage()
            var peerLen = socklen_t(MemoryLayout<sockaddr_storage>.size)
            let n = withUnsafeMutablePointer(to: &peer) { p in
                p.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.recvfrom(campusHost.fd, &rxBuf, rxBuf.count, MSG_DONTWAIT, $0, &peerLen)
                }
            }
            if n < 0 {
                try await Task.sleep(for: .milliseconds(5))
                continue
            }
            if n >= 28 {
                let pkt = Data(bytes: rxBuf, count: n)
                if (try? RemoteDesktopUdpPacket.decodeHandshakeWithSeq(
                    pkt,
                    expectedType: RemoteDesktopUdpPacket.pingType,
                    key: key,
                    expectedToken: token
                )) != nil {
                    let sin = withUnsafePointer(to: &peer) { p in
                        p.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
                    }
                    let srcPort = UInt16(bigEndian: sin.sin_port)
                    if seenAuxAddrs[srcPort] == nil {
                        seenAuxPorts.append(srcPort)
                        seenAuxAddrs[srcPort] = (peer, peerLen)
                    }
                }
            }
        }
        #expect(seenAuxPorts.count >= 12)

        // Reply ONLY to the 10th auxiliary socket (simulating Campus Host's birthday scan hitting pinhole #10!)
        let winningPort = seenAuxPorts[9]
        var (winPeer, winLen) = seenAuxAddrs[winningPort]!
        let pong = try RemoteDesktopUdpPacket.encodePing(
            token: token,
            key: key,
            clientSeq: 0,
            packetType: RemoteDesktopUdpPacket.pongType
        )
        let expectedFrame = RemoteDesktopMediaFrame(
            codec: .jpeg,
            keyframe: true,
            width: 1280,
            height: 720,
            scalePercent: 100,
            seq: 88,
            timestampMs: 910,
            data: Data((0..<1300).map { UInt8(($0 * 3) & 0xff) })
        )
        let orbd = try expectedFrame.encode()
        let c0 = try RemoteDesktopUdpPacket.encodeMediaChunk(frameSeq: 88, chunkIndex: 0, chunkCount: 2, payload: orbd.subdata(in: 0..<700), key: key)
        let c1 = try RemoteDesktopUdpPacket.encodeMediaChunk(frameSeq: 88, chunkIndex: 1, chunkCount: 2, payload: orbd.subdata(in: 700..<orbd.count), key: key)
        let kcpSample = Data((0..<28).map { UInt8($0 + 1) })
        let kcpPkt = try RemoteDesktopUdpPacket.encodeKcpDatagram(kcpSample, key: key)

        withUnsafePointer(to: &winPeer) { p in
            p.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                for outPkt in [pong, c0, c1, kcpPkt] {
                    outPkt.withUnsafeBytes { raw in
                        if let base = raw.baseAddress {
                            _ = Darwin.sendto(campusHost.fd, base, outPkt.count, 0, sa, winLen)
                        }
                    }
                }
            }
        }

        for _ in 0..<80 {
            let snap = state.snapshot()
            if snap.1 && snap.2 != nil && snap.3 != nil { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        let finalSnap = state.snapshot()
        #expect(finalSnap.1)
        #expect(finalSnap.2 == expectedFrame)
        #expect(finalSnap.3 == kcpSample)

        // 3. Also verify empirical 96 x 2368 birthday collision hit rate >= 90% across 200 trials off @MainActor
        let hits = await Task.detached { () -> Int in
            var count = 0
            for trial in 0..<200 {
                var symPorts = Set<UInt16>()
                var sRng = UInt32(0x1357_9bdf &+ UInt32(trial * 977))
                while symPorts.count < 96 {
                    sRng ^= sRng << 13
                    sRng ^= sRng >> 17
                    sRng ^= sRng << 5
                    let p = UInt16(1024 + Int(sRng % 64_512))
                    if p != 4_500 { symPorts.insert(p) }
                }
                let scan = RemoteDesktopStunCodec.buildBirthdayScanPorts(
                    basePorts: [35_000],
                    excludedPorts: [35_000],
                    maxProbes: 2_368,
                    seed: UInt32(0x9e37_79b9 &+ UInt32(trial * 31))
                )
                if scan.contains(where: { symPorts.contains($0) }) {
                    count += 1
                }
            }
            return count
        }.value
        #expect(hits >= 180)
        // 4. Single-STUN-sample 5G fallback (`natKind == "unknown"` with 1 public `srflx` sample `39.144.137.197:34334`)
        //    still opens auxiliary birthday sockets against a verified `cone` Host!
        let singleClient = RemoteDesktopUdpClient()
        defer { singleClient.stop() }
        singleClient.allowPrivateBirthdayTargetsForTesting = true
        singleClient.stunTargetsOverrideForTesting = [
            ("127.0.0.1", UInt16(stunA.port)),
        ]
        singleClient.birthdayAuxSocketCount = 12
        singleClient.birthdayOpenerDelayMs = 10
        var singleNat = "unknown"
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            singleClient.prepareInitialCandidates(maxWaitMs: 120) { _, kind, _ in
                singleNat = kind
                cont.resume()
            }
        }
        #expect(singleNat == "unknown")
        let campusHost2 = bindLocalUdp()
        defer { Darwin.close(campusHost2.fd) }
        singleClient.connect(offer: RemoteDesktopUdpOffer(
            sessionKey: keyB64,
            token: token,
            candidates: [RemoteDesktopUdpCandidate(address: "127.0.0.1", port: campusHost2.port, family: "ipv4")],
            natKind: "cone"
        ))
        var seenSingleAux = Set<UInt16>()
        let singleDeadline = Date().addingTimeInterval(2.0)
        while seenSingleAux.count < 6 && Date() < singleDeadline {
            var peer = sockaddr_storage()
            var peerLen = socklen_t(MemoryLayout<sockaddr_storage>.size)
            let n = withUnsafeMutablePointer(to: &peer) { p in
                p.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.recvfrom(campusHost2.fd, &rxBuf, rxBuf.count, MSG_DONTWAIT, $0, &peerLen)
                }
            }
            if n < 0 {
                try await Task.sleep(for: .milliseconds(5))
                continue
            }
            if n >= 28 {
                let sin = withUnsafePointer(to: &peer) { p in
                    p.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
                }
                seenSingleAux.insert(UInt16(bigEndian: sin.sin_port))
            }
        }
        #expect(seenSingleAux.count >= 6)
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
                #expect(winPaths.first?.hasSuffix("camera_shot.jpg") == true)
                let uploadedJpeg = Data(sentChunks.flatMap(\.bytes))
                let jpegSrc = try #require(CGImageSourceCreateWithData(uploadedJpeg as CFData, nil))
                let decodedJpeg = try #require(CGImageSourceCreateImageAtIndex(jpegSrc, 0, nil))
                #expect(decodedJpeg.width == 1280)
                #expect(decodedJpeg.height == 960)
            }
        }
        ctrl.stopSession()

        // Verify transient sendBinary=false backpressure recovery, duplicate read deduplication, and mounted session auto-resume
        var rejectNextChunkOnce = true
        var chunkSendAttempts = 0
        ctrl.setScreenMounted(true)
        let origSendBinary = ctrl.sendBinary
        ctrl.sendBinary = { payload in
            chunkSendAttempts += 1
            if rejectNextChunkOnce {
                rejectNextChunkOnce = false
                return false
            }
            return origSendBinary?(payload) ?? false
        }
        let origSend = ctrl.send
        ctrl.send = { msg in
            let type = msg["type"] as? String ?? ""
            if type == "host.desktop.start", let resumedSid = msg["sessionId"] as? String {
                Task { @MainActor in
                    ctrl.consumeState([
                        "type": "host.desktop.state",
                        "protocolVersion": orbisProtocolVersion,
                        "platform": "darwin",
                        "policy": ["enabled": true, "allowInput": true],
                        "permissions": ["screenRecording": "granted", "accessibility": "granted"],
                        "displays": [],
                        "supportedCodecs": ["h264"],
                        "activeSessionId": resumedSid,
                        "controlEnabled": true,
                        "uploadDirectory": "/Users/orbis/Downloads/Orbis",
                    ])
                }
                return true
            }
            if type == "file.upload.init",
               let reqId = msg["requestId"] as? String,
               let fileName = msg["fileName"] as? String,
               let size = (msg["size"] as? NSNumber)?.intValue {
                let uid = "up-resumed-1"
                Task { @MainActor in
                    _ = ctrl.consumeUploadMessage([
                        "type": "file.upload.ready",
                        "protocolVersion": orbisProtocolVersion,
                        "requestId": reqId,
                        "uploadId": uid,
                        "chunkSize": 1024 * 1024,
                        "receivedBytes": 0,
                    ])
                    // First read hits transient sendBinary == false backpressure (must not abort upload!)
                    _ = ctrl.consumeUploadMessage([
                        "type": "file.upload.read",
                        "protocolVersion": orbisProtocolVersion,
                        "uploadId": uid,
                        "offset": 0,
                        "length": size,
                    ])
                    try? await Task.sleep(for: .milliseconds(30))
                    // Second read succeeds after backpressure clears
                    _ = ctrl.consumeUploadMessage([
                        "type": "file.upload.read",
                        "protocolVersion": orbisProtocolVersion,
                        "uploadId": uid,
                        "offset": 0,
                        "length": size,
                    ])
                    try? await Task.sleep(for: .milliseconds(30))
                    // Immediate duplicate read within 1.5s is deduplicated so queue isn't flooded
                    _ = ctrl.consumeUploadMessage([
                        "type": "file.upload.read",
                        "protocolVersion": orbisProtocolVersion,
                        "uploadId": uid,
                        "offset": 0,
                        "length": size,
                    ])
                    try? await Task.sleep(for: .milliseconds(20))
                    _ = ctrl.consumeUploadMessage([
                        "type": "file.upload.finished",
                        "protocolVersion": orbisProtocolVersion,
                        "uploadId": uid,
                        "path": "/Users/orbis/Downloads/Orbis/\(fileName)",
                        "fileName": fileName,
                        "size": size,
                    ])
                }
                return true
            }
            return origSend?(msg) ?? false
        }

        let resumeFileURL = tempDir.appendingPathComponent("resumed.txt")
        try? FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        try Data("resumed-after-picker".utf8).write(to: resumeFileURL)
        sentChunks.removeAll()
        let resumedPaths: [String] = try await withCheckedThrowingContinuation { cont in
            ctrl.sendFilesToRemoteInput(
                [RemoteDesktopStagedInputFile(fileURL: resumeFileURL, displayName: "resumed.txt", cleanupURLs: [resumeFileURL])],
                pasteMode: "auto"
            ) { res in
                cont.resume(with: res)
            }
        }
        #expect(resumedPaths == ["/Users/orbis/Downloads/Orbis/resumed.txt"])
        #expect(chunkSendAttempts == 2)
        #expect(sentChunks.count == 1)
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

    @Test("Stage wide Fit-Height window supports pinch-out overview scale, coordinate mapping, and minimap indicator")
    func stageWideWindowOverviewScaleAndMinimapSlices() {
        let container = CGSize(width: 393, height: 852)
        let wideRect = CGRect(x: (container.width - 605.0) * 0.5, y: 0, width: 605.0, height: container.height)
        #expect(wideRect.width > 600)
        let minZoom = RemoteDesktopInputGeometry.minViewportScale(containerSize: container, videoRect: wideRect)
        #expect(abs(minZoom - (container.width / wideRect.width)) < 0.002)

        let normalRect = RemoteDesktopInputGeometry.fittedVideoRect(
            containerSize: container,
            videoSize: CGSize(width: 786, height: 1704)
        )
        #expect(RemoteDesktopInputGeometry.minViewportScale(containerSize: container, videoRect: normalRect) == 1.0)

        let leftPt = RemoteDesktopInputGeometry.mapNormalizedToViewPoint(
            normX: 0,
            normY: 500,
            containerSize: container,
            videoRect: wideRect,
            scale: minZoom,
            translation: .zero
        )
        let rightPt = RemoteDesktopInputGeometry.mapNormalizedToViewPoint(
            normX: 1000,
            normY: 500,
            containerSize: container,
            videoRect: wideRect,
            scale: minZoom,
            translation: .zero
        )
        #expect(abs(leftPt.x - 0) < 0.5)
        #expect(abs(rightPt.x - container.width) < 0.5)

        let maxOffset = (wideRect.width - container.width) * 0.5
        let leftSlice = RemoteDesktopInputGeometry.computeStageWideViewportIndicator(
            isStageMode: true,
            containerSize: container,
            videoRect: wideRect,
            scale: 1.0,
            translationX: maxOffset
        )
        #expect(leftSlice?.isOverview == false)
        #expect(abs((leftSlice?.startFraction ?? 1) - 0) < 0.005)

        let overviewSlice = RemoteDesktopInputGeometry.computeStageWideViewportIndicator(
            isStageMode: true,
            containerSize: container,
            videoRect: wideRect,
            scale: minZoom,
            translationX: 0
        )
        #expect(overviewSlice?.isOverview == true)
        #expect(overviewSlice?.startFraction == 0)
        #expect(overviewSlice?.endFraction == 1)
    }

    @Test("background grace preserves Remote Desktop and P2P across short switches and inactive transitions")
    func backgroundGracePreservesSessionOnShortSwitchAndExpiresCleanly() async throws {
        final class TrackingTransport: OrbisTransport {
            var sent: [[String: Any]] = []
            var foregroundStates: [Bool] = []
            var wakeProbes: [Bool] = []
            var state: ((ConnectionState, String?) -> Void)?
            var receiveHandler: (([String: Any], String?) -> Void)?
            var deviceId = "test-device"
            func pair(qr: PairingQR, deviceName: String, identity: DeviceIdentity, completion: @escaping (Result<HostPairing, Error>) -> Void) {
                completion(.failure(PairingError.invalidQR))
            }
            func connect(pairing: HostPairing, identity: DeviceIdentity, receive: @escaping ([String: Any], String?) -> Void, state: @escaping (ConnectionState, String?) -> Void) {
                self.receiveHandler = receive
                self.deviceId = pairing.relay.deviceId
                self.state = state
                state(.secured, nil)
                receive([
                    "type": "device.ready",
                    "protocolVersion": orbisProtocolVersion,
                    "deviceId": pairing.relay.deviceId,
                    "modelEpoch": "epoch-bg-1",
                    "runtimes": [],
                    "hostFeatures": ["device.features", "host.desktop.v1", "host.desktop.stage.v1"],
                    "deviceFeatures": ["host.desktop.v1", "host.desktop.stage.v1"],
                    "dshDesktop": NSNull(),
                ], "ctl")
            }
            func disconnect() {}
            func send(_ object: [String: Any]) -> Bool {
                sent.append(object)
                if (object["type"] as? String) == "device.features",
                   let features = object["features"] as? [String] {
                    receiveHandler?([
                        "type": "device.ready",
                        "protocolVersion": orbisProtocolVersion,
                        "deviceId": deviceId,
                        "modelEpoch": "epoch-bg-1",
                        "runtimes": [],
                        "hostFeatures": ["device.features", "host.desktop.v1", "host.desktop.stage.v1"],
                        "deviceFeatures": features,
                        "dshDesktop": NSNull(),
                    ], "ctl")
                }
                return true
            }
            func setForegroundActive(_ active: Bool) {
                foregroundStates.append(active)
            }
            func wakeOnForeground(probeExistingSocket: Bool) {
                wakeProbes.append(probeExistingSocket)
            }
        }

        let transport = TrackingTransport()
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orbis-bg-grace-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = OrbisStore(
            secure: Storage(),
            transport: transport,
            autoConnect: true,
            preferences: nil,
            transferRoot: folder
        )
        for _ in 0..<40 where !store.supportsRemoteDesktop {
            try await Task.sleep(nanoseconds: 15_000_000)
        }
        #expect(store.remoteDesktop.startSession())
        let initialSid = store.remoteDesktop.activeSessionId
        #expect(initialSid != nil)

        // Control Center / `.inactive` must NOT drop transport foreground or stop Remote Desktop.
        store.setFeedbackForeground(false)
        #expect(!transport.foregroundStates.contains(false))
        #expect(store.remoteDesktop.activeSessionId == initialSid)

        // Short `.background -> .inactive -> .active` (< graceSeconds) keeps session & P2P alive and probes socket on return.
        store.enterBackgroundGrace(graceSeconds: 5.0)
        #expect(store.remoteDesktop.isBackgroundSuspended)
        #expect(!transport.foregroundStates.contains(false))
        #expect(!transport.sent.contains { ($0["type"] as? String) == "host.desktop.stop" })

        store.activateForeground()
        #expect(!store.remoteDesktop.isBackgroundSuspended)
        #expect(store.remoteDesktop.activeSessionId == initialSid)
        #expect(transport.wakeProbes == [true])
        #expect(!transport.sent.contains { ($0["type"] as? String) == "host.desktop.stop" })

        // Expired background grace cleanly stops Remote Desktop and puts P2P to sleep.
        store.enterBackgroundGrace(graceSeconds: 1.0)
        for _ in 0..<60 where store.remoteDesktop.activeSessionId != nil || !transport.foregroundStates.contains(false) {
            try await Task.sleep(nanoseconds: 30_000_000)
        }
        #expect(store.remoteDesktop.activeSessionId == nil)
        #expect(transport.foregroundStates.contains(false))
        #expect(transport.sent.contains { ($0["type"] as? String) == "host.desktop.stop" })
        store.activateForeground()
    }

    @Test func stageWideWindowFitHeightAndCrossAxisPanGeometry() {
        let container = CGSize(width: 393, height: 800)
        let wideStage = RemoteDesktopStageState(
            mode: .stage,
            backend: .winIddVirtualDisplay,
            activeWindowId: "0x1042",
            activePid: 4200,
            activeAppName: "File Explorer",
            activeBundleId: "C:\\Windows\\explorer.exe",
            shownArea: RemoteDesktopStageRect(x: 0, y: 0, width: 2148, height: 2556),
            dpiScalePercent: 250
        )

        // 1. Stage windows fit cleanly inside container width with zero default horizontal overflow.
        let fittedInViewport = RemoteDesktopInputGeometry.fittedVideoRect(
            containerSize: container,
            videoSize: CGSize(width: 2148, height: 2556),
            isStageMode: true,
            stageState: wideStage
        )
        #expect(abs(fittedInViewport.width - container.width) < 0.01)
        let fit = CGRect(x: (container.width - container.width * 1.8) * 0.5, y: 0, width: container.width * 1.8, height: container.height)

        // 2. Left-aligned home translation (`+maxOffsetX`) maps left window edge (`normX = 0`) flush to `x = 0`,
        //    and swiping left (`deltaX < 0`) pans camera to right window edge (`normX = 1000` flush to `x = 393`),
        //    then hands excess horizontal pull cleanly to inner horizontal scroll.
        let maxOffsetX = (fit.width - container.width) * 0.5
        let homeLeftPt = RemoteDesktopInputGeometry.mapNormalizedToViewPoint(
            normX: 0,
            normY: 500,
            containerSize: container,
            videoRect: fit,
            scale: 1.0,
            translation: CGPoint(x: maxOffsetX, y: 0)
        )
        #expect(abs(homeLeftPt.x - 0.0) < 0.1)

        let panStep = RemoteDesktopInputGeometry.stepStageHorizontalPanAndScroll(
            deltaX: -(maxOffsetX * 2.0 + 48.0),
            translation: CGPoint(x: maxOffsetX, y: 0),
            containerSize: container,
            videoRect: fit,
            scale: 1.0
        )
        #expect(abs(panStep.nextTranslation.x - (-maxOffsetX)) < 0.1)
        #expect(abs(panStep.innerScrollDx - (-48.0)) < 0.1)

        let rightEdgePt = RemoteDesktopInputGeometry.mapNormalizedToViewPoint(
            normX: 1000,
            normY: 500,
            containerSize: container,
            videoRect: fit,
            scale: 1.0,
            translation: panStep.nextTranslation
        )
        #expect(abs(rightEdgePt.x - container.width) < 0.1)

        // 3. Short fixed-size dialog (`400 x 180 epx`) does NOT blow up to full 800pt screen height.
        let shortDialogStage = RemoteDesktopStageState(
            mode: .stage,
            backend: .cgVirtualDisplay,
            activeWindowId: "88",
            activePid: 500,
            activeAppName: "Finder",
            activeBundleId: "com.apple.finder",
            shownArea: RemoteDesktopStageRect(x: 0, y: 0, width: 400, height: 180),
            dpiScalePercent: 200
        )
        let dialogFit = RemoteDesktopInputGeometry.fittedVideoRect(
            containerSize: container,
            videoSize: CGSize(width: 800, height: 360),
            isStageMode: true,
            stageState: shortDialogStage
        )
        #expect(abs(dialogFit.width - container.width) < 0.5)
        #expect(dialogFit.height < 220.0)

        // 4. Single-finger cross-axis lock strictly separates horizontal pan from vertical list scroll.
        let hLock = RemoteDesktopInputGeometry.resolveStageSingleFingerAxis(
            current: .undecided,
            totalDx: -14,
            totalDy: 4
        )
        let vLock = RemoteDesktopInputGeometry.resolveStageSingleFingerAxis(
            current: .undecided,
            totalDx: 5,
            totalDy: -16
        )
        #expect(hLock == .horizontal)
        #expect(vLock == .vertical)
    }

    @Test("Stage background keepalive suppresses PLI storm and preserves targetWindowId + privacyCover across reconnects")
    func stageBackgroundKeepaliveSuppressesPliStormAndPreservesStageContext() async throws {
        var sent: [[String: Any]] = []
        let desktop = RemoteDesktopController()
        desktop.isReady = { true }
        desktop.send = { msg in
            sent.append(msg)
            return true
        }
        desktop.setSupportsDesktopStage(true)
        desktop.setScreenMounted(true)
        desktop.updateStageViewport(width: 390, height: 780, scale: 3.0)
        #expect(desktop.startSession())
        let firstSid = try #require(desktop.activeSessionId)

        // Authoritative Stage state confirms focused window + active privacy cover.
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "platform": "darwin",
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "stage-vdisp", "name": "Orbis Stage", "width": 1170, "height": 2340, "isPrimary": false]],
            "activeSessionId": firstSid,
            "activeDisplayId": "stage-vdisp",
            "stage": [
                "mode": "stage",
                "backend": "cg_virtual_display",
                "activeWindowId": "win-42",
                "activePid": 777,
                "activeAppName": "Finder",
                "activeBundleId": "com.apple.finder",
                "privacyCoverActive": true,
            ],
        ])
        #expect(desktop.stagePrivacyCover == true)
        #expect(desktop.stageState?.activeWindowId == "win-42")

        // Enter background grace: `idrWatchdogTask` must NOT spam `requestKeyframe: true` while suspended!
        sent.removeAll()
        desktop.enterBackgroundGrace(graceSeconds: 10.0)
        #expect(desktop.isBackgroundSuspended == true)
        try await Task.sleep(nanoseconds: 650_000_000)
        let bgPliCount = sent.filter {
            ($0["type"] as? String) == "host.desktop.configure" && ($0["requestKeyframe"] as? Bool) == true
        }.count
        #expect(bgPliCount == 0)

        // Returning to foreground immediately issues a reliable `ctl` recovery keyframe request.
        desktop.resumeFromBackground()
        #expect(desktop.isBackgroundSuspended == false)
        let wakePliCount = sent.filter {
            ($0["type"] as? String) == "host.desktop.configure" && ($0["requestKeyframe"] as? Bool) == true
        }.count
        #expect(wakePliCount >= 1)

        // Simulate half-open liveness probe drop -> `resetHostResources()` (`setSupportsDesktopStage(false)` + `handleDisconnect()`),
        // followed by a non-authoritative idle `desktop` state snapshot during reconnect.
        sent.removeAll()
        desktop.setSupportsDesktopStage(false)
        desktop.handleDisconnect()
        #expect(desktop.stagePrivacyCover == true)
        desktop.setSupportsDesktopStage(true)
        desktop.handleConnectionNegotiated()

        let restartMsg = try #require(sent.last { ($0["type"] as? String) == "host.desktop.start" })
        #expect((restartMsg["stageMode"] as? String) == "stage")
        #expect((restartMsg["targetWindowId"] as? String) == "win-42")
        #expect((restartMsg["privacyCover"] as? Bool) == true)

        // Stale sessionless `desktop` snapshot arriving right before `host.desktop.start` completes must NOT clobber privacyCover!
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": orbisProtocolVersion,
            "platform": "darwin",
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [["id": "1", "name": "Main", "width": 1920, "height": 1080, "isPrimary": true]],
            "stage": [
                "mode": "desktop",
                "backend": "desktop",
                "privacyCoverActive": false,
            ],
        ])
        #expect(desktop.stagePrivacyCover == true)
        desktop.exitScreen()
    }

    @Test("ADR-0146: defers foreground resume keyframe until probing transport is verified, detects monotonic sleep expiry, and never blocks Relay wake on wedged socket retirement")
    @MainActor
    func adr0146ForegroundRecoveryVerificationAndNonBlockingRetirement() async throws {
        // 1. Deferred foreground resume keyframe while transport is probing (`isTransportVerified == false`),
        //    plus monotonic uptime jump across OS background freeze.
        var sent: [[String: Any]] = []
        var transportVerified = true
        var fakeUptime: TimeInterval = 1_000.0
        let desktop = RemoteDesktopController()
        desktop.isReady = { true }
        desktop.isTransportVerified = { transportVerified }
        desktop.monotonicUptime = { fakeUptime }
        desktop.send = { msg in
            sent.append(msg)
            return true
        }
        desktop.setScreenMounted(true)
        #expect(desktop.startSession())
        let firstSid = try #require(desktop.activeSessionId)

        desktop.enterBackgroundGrace(graceSeconds: 28.0)
        #expect(desktop.isBackgroundSuspended == true)
        fakeUptime += 4.0
        transportVerified = false
        sent.removeAll()

        desktop.resumeFromBackground()
        #expect(desktop.isBackgroundSuspended == false)
        try await Task.sleep(nanoseconds: 220_000_000)
        // Must NOT pour `requestKeyframe: true` (from wake OR idrWatchdogTask) into an unverified probing socket!
        let prematurePli = sent.filter {
            ($0["type"] as? String) == "host.desktop.configure" && ($0["requestKeyframe"] as? Bool) == true
        }
        #expect(prematurePli.isEmpty)

        // The instant transport probe completes, wake keyframe flushes immediately!
        transportVerified = true
        desktop.onTransportVerified()
        let verifiedPli = sent.filter {
            ($0["type"] as? String) == "host.desktop.configure"
                && ($0["requestKeyframe"] as? Bool) == true
                && ($0["sessionId"] as? String) == firstSid
        }
        #expect(verifiedPli.count == 1)

        // Simulate iOS freezing the process for 120s in background (Task.sleep never fired):
        // monotonic uptime jump must immediately flush old session and start a fresh session when mounted.
        desktop.enterBackgroundGrace(graceSeconds: 28.0)
        #expect(desktop.isBackgroundSuspended == true)
        fakeUptime += 120.0
        sent.removeAll()
        desktop.resumeFromBackground()
        #expect(desktop.isBackgroundSuspended == false)
        let restartedSid = try #require(desktop.activeSessionId)
        #expect(restartedSid != firstSid)
        #expect(!sent.contains { ($0["type"] as? String) == "host.desktop.stop" && ($0["sessionId"] as? String) == firstSid })
        #expect(sent.contains { ($0["type"] as? String) == "host.desktop.start" && ($0["sessionId"] as? String) == restartedSid })
        desktop.exitScreen()

        // 2. OrbisStore monotonic grace expiry routes `forceReconnect: true` on `activateForeground()`.
        final class ForceTrackingTransport: OrbisTransport {
            var wakeCalls: [(probe: Bool, force: Bool)] = []
            func pair(qr: PairingQR, deviceName: String, identity: DeviceIdentity, completion: @escaping (Result<HostPairing, Error>) -> Void) {
                completion(.failure(PairingError.invalidQR))
            }
            func connect(pairing: HostPairing, identity: DeviceIdentity, receive: @escaping ([String: Any], String?) -> Void, state: @escaping (ConnectionState, String?) -> Void) {
                state(.secured, nil)
                receive([
                    "type": "device.ready",
                    "protocolVersion": orbisProtocolVersion,
                    "deviceId": pairing.relay.deviceId,
                    "modelEpoch": "epoch-adr0146",
                    "runtimes": [],
                    "hostFeatures": ["device.features", "host.desktop.v1"],
                    "deviceFeatures": ["host.desktop.v1"],
                    "dshDesktop": NSNull(),
                ], "ctl")
            }
            func disconnect() {}
            func send(_ object: [String: Any]) -> Bool { true }
            func wakeOnForeground(probeExistingSocket: Bool, forceReconnect: Bool) {
                wakeCalls.append((probeExistingSocket, forceReconnect))
            }
        }
        let forceTransport = ForceTrackingTransport()
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orbis-adr0146-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        var storeUptime: TimeInterval = 500.0
        let store = OrbisStore(
            secure: Storage(),
            transport: forceTransport,
            autoConnect: true,
            preferences: nil,
            transferRoot: folder
        )
        store.monotonicUptime = { storeUptime }
        store.enterBackgroundGrace(graceSeconds: 28.0)
        storeUptime += 95.0 // Slept > 28s without coroutine timer firing
        store.activateForeground()
        // Child-before-parent or parent-after-child second activateForeground() call MUST be a pure no-op!
        store.activateForeground()
        #expect(forceTransport.wakeCalls.count == 1)
        #expect(forceTransport.wakeCalls.last?.probe == false)
        #expect(forceTransport.wakeCalls.last?.force == true)

        // 3. RelayTransport foreground wake immediately discards half-open (`!bootstrapReady`) socket in 0ms
        //    and opens a replacement socket WITHOUT waiting on a wedged `cancelAndWait()`.
        var releaseWedgedRetirement: CheckedContinuation<Void, Never>?
        @MainActor final class WedgedRelaySocket: RelaySocketConnection {
            let wedge: Bool
            let onOpen: (any RelaySocketConnection) -> Void
            let captureWaiter: (CheckedContinuation<Void, Never>) -> Void
            var sentFrames: [String] = []
            var cancelled = false
            init(
                wedge: Bool,
                onOpen: @escaping (any RelaySocketConnection) -> Void,
                captureWaiter: @escaping (CheckedContinuation<Void, Never>) -> Void
            ) {
                self.wedge = wedge
                self.onOpen = onOpen
                self.captureWaiter = captureWaiter
            }
            func start() {
                onOpen(self)
            }
            func send(_ message: RelayMessage, completionHandler: @escaping @Sendable (Error?) -> Void) -> Bool {
                if case .string(let text) = message {
                    sentFrames.append(text)
                }
                completionHandler(nil)
                return true
            }
            func receive(completionHandler: @escaping @Sendable (Result<RelayMessage, Error>) -> Void) {}
            func cancel() {
                cancelled = true
            }
            func cancelAndWait() async {
                cancel()
                if wedge {
                    await withCheckedContinuation { cont in
                        captureWaiter(cont)
                    }
                }
            }
        }
        var createdRelaySockets: [WedgedRelaySocket] = []
        let relayTransport = RelayTransport { _, opened, _ in
            let idx = createdRelaySockets.count
            let sock = WedgedRelaySocket(
                wedge: idx == 0,
                onOpen: opened,
                captureWaiter: { releaseWedgedRetirement = $0 }
            )
            createdRelaySockets.append(sock)
            return sock
        }
        let identity = DeviceIdentity.generate()
        let psk = Base64URL.encode(Data((0..<32).map { UInt8($0 + 5) }))
        let pairing = HostPairing(
            hostId: "host-wedged",
            hostName: "Mac",
            hostPub: identity.publicText,
            pskRoot: psk,
            relay: RelayCredential(relayUrl: "wss://relay.example.test", deviceId: "dev-wedged", credential: "secret"),
            lan: []
        )
        relayTransport.connect(pairing: pairing, identity: identity, receive: { _, _ in }, state: { _, _ in })
        #expect(createdRelaySockets.count == 1)
        // Socket #0 is half-open (`!bootstrapReady`) and its `cancelAndWait()` is permanently wedged.
        relayTransport.wakeOnForeground(probeExistingSocket: true, forceReconnect: false)
        for _ in 0..<30 where createdRelaySockets.count < 2 {
            try await Task.sleep(nanoseconds: 15_000_000)
        }
        #expect(createdRelaySockets.count == 2)
        #expect(createdRelaySockets[1].sentFrames.contains { $0.contains("device.authenticate") })
        releaseWedgedRetirement?.resume()
        relayTransport.disconnect()
    }

    @Test @MainActor
    func windowsHostNeverShowsMacScreenRecordingPermissionPromptAcrossNewAndLegacyHosts() {
        let desktop = RemoteDesktopController()
        desktop.consumeState([
            "type": "host.desktop.state",
            "platform": "win32",
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "denied", "accessibility": "denied"],
            "displays": [],
            "supportedCodecs": ["h264", "jpeg"],
        ])
        #expect(desktop.statusError == L10n.tr("电脑处于锁屏或桌面未激活"))

        desktop.consumeEnded([
            "type": "host.desktop.ended",
            "sessionId": "orbis-desktop:legacy-win32-perm",
            "reason": "permission_denied",
            "error": "Screen recording permission is denied on this computer.",
        ])
        #expect(desktop.statusError == L10n.tr("电脑处于锁屏或桌面未激活"))

        desktop.consumeState([
            "type": "host.desktop.state",
            "platform": "darwin",
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "denied", "accessibility": "granted"],
            "displays": [],
            "supportedCodecs": ["h264", "jpeg"],
        ])
        #expect(desktop.statusError == L10n.tr("电脑端缺少屏幕录制权限"))
    }

    @Test
    func sameHostDualPortStunDistinguishesAdmFrom5gApdmAndStepsShortTtl() {
        let adm = RemoteDesktopStunCodec.classifySamples(
            [
                (ip: "218.194.32.101", port: 21_000),
                (ip: "218.194.32.101", port: 34_800),
                (ip: "218.194.32.101", port: 41_200),
                (ip: "218.194.32.101", port: 41_200),
            ],
            serverKeys: [
                "t0|stun.miwifi.com:3478",
                "t0|stun.chat.bilibili.com:3478",
                "t1|mcp.orbising.com:34780",
                "t1|mcp.orbising.com:34781",
            ]
        )
        #expect(adm.natKind == "easy_sym")
        #expect(adm.portDelta == 0)

        let cm5g = RemoteDesktopStunCodec.classifySamples(
            [
                (ip: "39.144.137.197", port: 29_885),
                (ip: "39.144.137.197", port: 15_051),
                (ip: "39.144.137.197", port: 27_005),
                (ip: "39.144.137.197", port: 27_006),
            ],
            serverKeys: [
                "t0|stun.miwifi.com:3478",
                "t0|stun.chat.bilibili.com:3478",
                "t1|mcp.orbising.com:34780",
                "t1|mcp.orbising.com:34781",
            ]
        )
        #expect(cm5g.natKind == "hard_sym")
        #expect(cm5g.portDelta == nil)

        #expect(RemoteDesktopStunCodec.birthdayOpenerTtl(stage: "wave1", useShortTtl: true) == 3)
        #expect(RemoteDesktopStunCodec.birthdayOpenerTtl(stage: "wave2", useShortTtl: true) == 5)
        #expect(RemoteDesktopStunCodec.birthdayOpenerTtl(stage: "refresh", refreshPass: 1, useShortTtl: true) == 7)
        #expect(RemoteDesktopStunCodec.birthdayOpenerTtl(stage: "refresh", refreshPass: 2, useShortTtl: true) == 64)
        #expect(RemoteDesktopStunCodec.birthdayOpenerTtl(stage: "wave1", useShortTtl: false) == 64)

        // Multi-WAN CGNAT pool rotation ([IP_A:30000, IP_B:46000, IP_A:30001]) MUST falsify to hard_sym
        let multiWan = RemoteDesktopStunCodec.classifySamples([
            (ip: "218.194.32.101", port: 30_000),
            (ip: "218.194.32.102", port: 46_000),
            (ip: "218.194.32.101", port: 30_001),
            (ip: "218.194.32.102", port: 47_005),
        ])
        #expect(multiWan.natKind == "hard_sym")
        #expect(multiWan.portDelta == nil)

        // Mixed small + large jump on same IP MUST falsify to hard_sym
        let mixedJump = RemoteDesktopStunCodec.classifySamples([
            (ip: "218.194.32.101", port: 30_000),
            (ip: "218.194.32.101", port: 30_002),
            (ip: "218.194.32.101", port: 45_120),
        ])
        #expect(mixedJump.natKind == "hard_sym")
        #expect(mixedJump.portDelta == nil)

        // Clash/Mihomo 28.0.0.0/8 Fake-IP MUST be rejected identically to 198.18.0.0/15
        #expect(classifyRemoteDesktopUdpIpv4("28.0.0.1") == nil)
        #expect(classifyRemoteDesktopUdpIpv4("28.255.1.9") == nil)
        #expect(classifyRemoteDesktopUdpIpv4("198.18.0.1") == nil)
        #expect(classifyRemoteDesktopUdpIpv4("100.64.12.34") == 3)
    }

    @Test @MainActor
    func activeSessionStageDriverFailureFallsBackToDesktopAndSurfacesToastsWithoutStoppingStream() throws {
        let desktop = RemoteDesktopController()
        var sentPayloads: [[String: Any]] = []
        desktop.isReady = { true }
        desktop.send = { msg in
            sentPayloads.append(msg)
            return true
        }
        desktop.setSupportsDesktopStage(true)
        desktop.setScreenMounted(true)
        #expect(desktop.startSession())
        let sid = try #require(desktop.activeSessionId)
        let startReqId = try #require(sentPayloads.last?["requestId"] as? String)

        let driverErr = "虚拟显示器驱动启用受阻，请以管理员身份运行 Orbis Host"
        desktop.consumeState([
            "type": "host.desktop.state",
            "requestId": startReqId,
            "platform": "win32",
            "activeSessionId": sid,
            "error": driverErr,
            "policy": ["enabled": true, "allowInput": true],
            "permissions": ["screenRecording": "granted", "accessibility": "granted"],
            "displays": [
                ["id": "DISPLAY1", "name": "Primary", "width": 1920, "height": 1080, "scaleFactor": 1.0, "isPrimary": true],
            ],
            "supportedCodecs": ["h264"],
            "stage": ["mode": "desktop", "backend": "desktop"],
        ])

        #expect(desktop.activeSessionId == sid)
        #expect(desktop.stageState?.mode == .desktop)
        #expect(desktop.statusError == L10n.tr(driverErr))
        #expect(desktop.stageNotice == L10n.tr(driverErr))
        #expect(desktop.clipboardFeedback == L10n.tr(driverErr))
    }

    @Test @MainActor
    func hevcFramingMultiPacketNackAndCapabilityGatedMomentumWireCompatibility() async throws {
        // 1. ORBD binary codec=3 (.hevc) round-trip + Annex-B VPS(32)+SPS(33)+PPS(34)+IDR_W_RADL(19) HVCC extraction
        let annexB = Data([
            0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0C, 0x01, // VPS (type 32)
            0x00, 0x00, 0x00, 0x01, 0x42, 0x01, 0x01, 0x60, // SPS (type 33)
            0x00, 0x00, 0x00, 0x01, 0x44, 0x01, 0xC1,       // PPS (type 34)
            0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xAF, 0x55, // IDR_W_RADL (type 19)
        ])
        let au = RemoteDesktopVideoDecoder.extractHevcAccessUnit(annexB)
        #expect(au.vps == Data([0x40, 0x01, 0x0C, 0x01]))
        #expect(au.sps == Data([0x42, 0x01, 0x01, 0x60]))
        #expect(au.pps == Data([0x44, 0x01, 0xC1]))
        #expect(au.hasIDR)
        #expect(au.hvccData == Data([0x00, 0x00, 0x00, 0x04, 0x26, 0x01, 0xAF, 0x55]))

        let hevcFrame = RemoteDesktopMediaFrame(
            codec: .hevc,
            keyframe: true,
            width: 1170,
            height: 2532,
            scalePercent: 300,
            seq: 88,
            timestampMs: 2_345,
            data: annexB
        )
        let encoded = try hevcFrame.encode()
        #expect(encoded[4] == 3)
        let decoded = try RemoteDesktopMediaFrame.decode(encoded)
        #expect(decoded == hevcFrame)
        #expect(RemoteDesktopCodec.hevc.displayLabel == "HEVC")

        // 2. Multi-packet NACK: burst drop of 28 slices (> maxNackEntries = 16) drains in one pass
        let reassembler = RemoteDesktopUdpReassembler()
        let totalChunks = 40
        for idx in [0, 39] + Array(1...10) {
            _ = reassembler.ingest(
                RemoteDesktopUdpPacket.MediaChunk(
                    frameSeq: 600,
                    chunkIndex: idx,
                    chunkCount: totalChunks,
                    payload: idx == 0 ? encoded : Data([UInt8(idx)])
                ),
                nowNs: 1_000_000_000
            )
        }
        let drained = reassembler.drainPendingNacks(
            nowNs: 1_020_000_000,
            minRetryGapNs: 20_000_000,
            waitingForKeyframe: true
        )
        #expect(drained.count == 28)
        let key = SymmetricKey(data: Data(repeating: 0x42, count: 32))
        var batches: [[RemoteDesktopUdpPacket.ChunkRef]] = []
        var offset = 0
        while offset < drained.count {
            let end = min(drained.count, offset + RemoteDesktopUdpPacket.maxNackEntries)
            let slice = Array(drained[offset..<end])
            let pkt = try RemoteDesktopUdpPacket.encodeNack(token: "hevc-nack-tok", key: key, missing: slice)
            #expect(pkt.count <= RemoteDesktopUdpPacket.maxDatagramBytes)
            let parsed = try RemoteDesktopUdpPacket.decodeNack(pkt, key: key, expectedToken: "hevc-nack-tok")
            #expect(parsed == slice)
            batches.append(slice)
            offset = end
        }
        #expect(batches.map(\.count) == [16, 12])

        // 3. ADR-0064 v0.1.37 capability gating:
        let legacyReady: [String: Any] = [
            "hostFeatures": ["device.features", hostRemoteDesktopFeature, hostDesktopStageFeature],
            "deviceFeatures": [hostRemoteDesktopFeature, hostDesktopStageFeature],
        ]
        #expect(!deviceAgentFeatures(legacyReady).contains(hostDesktopHevcFeature))
        #expect(!deviceAgentFeatures(legacyReady).contains(hostDesktopMomentumFeature))
        #expect(!readyAdmitsDesktopHevc(legacyReady))
        #expect(!readyAdmitsDesktopMomentum(legacyReady))

        let modernReady: [String: Any] = [
            "hostFeatures": [
                "device.features",
                hostRemoteDesktopFeature,
                hostDesktopStageFeature,
                hostDesktopHevcFeature,
                hostDesktopMomentumFeature,
            ],
            "deviceFeatures": [
                hostRemoteDesktopFeature,
                hostDesktopStageFeature,
                hostDesktopHevcFeature,
                hostDesktopMomentumFeature,
            ],
        ]
        #expect(deviceAgentFeatures(modernReady).contains(hostDesktopHevcFeature))
        #expect(deviceAgentFeatures(modernReady).contains(hostDesktopMomentumFeature))
        #expect(readyAdmitsDesktopHevc(modernReady))
        #expect(readyAdmitsDesktopMomentum(modernReady))

        let legacyScroll = RemoteDesktopInputEvent.mouse(
            action: "scroll",
            scrollX: 0,
            scrollY: -18,
            scrollPhase: .ended
        ).toWireObject()
        #expect(legacyScroll["velocityX"] == nil)
        #expect(legacyScroll["velocityY"] == nil)

        let momentumScroll = RemoteDesktopInputEvent.mouse(
            action: "scroll",
            scrollX: 0,
            scrollY: -18,
            scrollPhase: .ended,
            velocityX: 0,
            velocityY: -3_600
        ).toWireObject()
        #expect((momentumScroll["velocityX"] as? Double) == 0)
        #expect((momentumScroll["velocityY"] as? Double) == -3_600)

        let desktop = RemoteDesktopController()
        desktop.hardwareHevcDecodeSupportedProvider = { true }
        var sentStarts: [[String: Any]] = []
        desktop.isReady = { true }
        desktop.send = { msg in
            if (msg["type"] as? String) == "host.desktop.start" {
                sentStarts.append(msg)
            }
            return true
        }
        #expect(desktop.startSession())
        #expect((sentStarts.last?["preferredCodecs"] as? [String]) == ["h264", "jpeg"])

        desktop.setSupportsDesktopHevc(true)
        desktop.setSupportsDesktopMomentum(true)
        #expect(desktop.startSession())
        #expect((sentStarts.last?["preferredCodecs"] as? [String]) == ["hevc", "h264"])

        // Transient in-lease transport rehandshake preserves lease-scoped HEVC & momentum capabilities
        // symmetrically with supportsDesktopStage until the next authoritative device.ready arrives.
        desktop.handleTransportRehandshaking()
        #expect(desktop.supportsDesktopHevc)
        #expect(desktop.supportsDesktopMomentum)
        desktop.stopSession(sendStop: false)
        #expect(desktop.startSession())
        #expect((sentStarts.last?["preferredCodecs"] as? [String]) == ["hevc", "h264"])

        // Authoritative legacy v0.1.37 device.ready and terminal handleDisconnect() clear both back to false.
        desktop.setSupportsDesktopHevc(readyAdmitsDesktopHevc(legacyReady))
        desktop.setSupportsDesktopMomentum(readyAdmitsDesktopMomentum(legacyReady))
        #expect(!desktop.supportsDesktopHevc)
        #expect(!desktop.supportsDesktopMomentum)

        desktop.setSupportsDesktopHevc(true)
        desktop.setSupportsDesktopMomentum(true)
        desktop.handleDisconnect()
        #expect(!desktop.supportsDesktopHevc)
        #expect(!desktop.supportsDesktopMomentum)

        // 4. End-to-end OrbisStore sleep/wake reconnect preserves HEVC & momentum on modern Host
        //    and downgrades cleanly on legacy v0.1.37 Host.
        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-hevc-1",
            "runtimes": [],
            "hostFeatures": [
                "device.features",
                hostRemoteDesktopFeature,
                hostDesktopStageFeature,
                hostDesktopHevcFeature,
                hostDesktopMomentumFeature,
            ],
            "deviceFeatures": [
                hostRemoteDesktopFeature,
                hostDesktopStageFeature,
                hostDesktopHevcFeature,
                hostDesktopMomentumFeature,
            ],
            "dshDesktop": NSNull(),
        ])
        #expect(store.supportsRemoteDesktop)
        #expect(store.remoteDesktop.supportsDesktopHevc)
        #expect(store.remoteDesktop.supportsDesktopMomentum)

        // Simulate transient transport re-handshake (preserveRemoteDesktopLease: true) + reconnect to modern Host
        transport.state?(.connecting, nil)
        #expect(!store.supportsRemoteDesktop)
        #expect(store.remoteDesktop.supportsDesktopHevc)
        #expect(store.remoteDesktop.supportsDesktopMomentum)

        transport.state?(.secured, nil)
        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-hevc-2",
            "runtimes": [],
            "hostFeatures": [
                "device.features",
                hostRemoteDesktopFeature,
                hostDesktopStageFeature,
                hostDesktopHevcFeature,
                hostDesktopMomentumFeature,
            ],
            "deviceFeatures": [
                hostRemoteDesktopFeature,
                hostDesktopStageFeature,
                hostDesktopHevcFeature,
                hostDesktopMomentumFeature,
            ],
            "dshDesktop": NSNull(),
        ])
        #expect(store.supportsRemoteDesktop)
        #expect(store.remoteDesktop.supportsDesktopHevc)
        #expect(store.remoteDesktop.supportsDesktopMomentum)

        // Reconnect to downgraded v0.1.37 Host clears both HEVC & momentum authoritatively before opening desktop
        transport.state?(.connecting, nil)
        transport.state?(.secured, nil)
        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-legacy-3",
            "runtimes": [],
            "hostFeatures": ["device.features", hostRemoteDesktopFeature, hostDesktopStageFeature],
            "deviceFeatures": [hostRemoteDesktopFeature, hostDesktopStageFeature],
            "dshDesktop": NSNull(),
        ])
        #expect(store.supportsRemoteDesktop)
        #expect(!store.remoteDesktop.supportsDesktopHevc)
        #expect(!store.remoteDesktop.supportsDesktopMomentum)
    }
}
