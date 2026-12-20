import CryptoKit
import Foundation
import Testing
@testable import OrbisCore

@Suite("SessionP2PTransport")
struct SessionP2PTransportTests {
    @Test("KCP emits exact 24-byte Little-Endian ikcp wire header matching TypeScript and Kotlin")
    func exactIkcpHeaderHexVector() {
        var emitted: [Data] = []
        let kcp = SessionP2PKcp(conv: 0x11223344) { emitted.append($0) }
        kcp.send(Data("hello".utf8), nowMs: 0x01020304)

        #expect(emitted.count == 1)
        let hex = emitted[0].map { String(format: "%02x", $0) }.joined()
        #expect(hex == "44332211510000010403020100000000000000000500000068656c6c6f")
    }

    @Test("KCP triggers fast retransmit on 2 out-of-order ACKs in 1 RTT without waiting for RTO")
    func fastRetransmitWithoutRto() {
        var peerIn: [Data] = []
        var senderOut: [Data] = []
        let sender = SessionP2PKcp(conv: 0x55667788) { senderOut.append($0) }
        let receiver = SessionP2PKcp(conv: 0x55667788) { peerIn.append($0) }

        for idx in 0..<4 {
            let chunk = Data(repeating: UInt8(65 + idx), count: sessionP2PKcpDefaultMss)
            sender.send(chunk)
        }
        sender.flush(nowMs: 100)
        #expect(senderOut.count == 4)

        // Drop sn=0 (senderOut[0]), deliver sn=1, 2, 3
        for idx in 1..<4 {
            #expect(receiver.input(senderOut[idx], nowMs: 115))
        }
        receiver.flush(nowMs: 115)
        senderOut.removeAll()

        for ackPkt in peerIn {
            #expect(sender.input(ackPkt, nowMs: 130))
        }
        // Only 30ms elapsed (< 120ms initial RTO), fastack >= 2 triggers immediate retransmit of sn=0!
        sender.flush(nowMs: 130)
        #expect(sender.retransmitCount == 1)
        #expect(!senderOut.isEmpty)

        for retransPkt in senderOut {
            #expect(receiver.input(retransPkt, nowMs: 145))
        }
        let assembled = receiver.recv()
        #expect(assembled?.count == 4 * sessionP2PKcpDefaultMss)
    }

    @Test("KCP + length-prefixed framing delivers 320 KiB intact across 12% loss and 35% reordering")
    func lossAndReorderingMultiFrameStream() throws {
        var rngState: UInt64 = 0xCAFE_BABE_1234_5678
        func nextRand() -> Double {
            rngState = rngState &* 6364136223846793005 &+ 1442695040888963407
            return Double((rngState >> 11) & 0x1F_FFFF_FFFF_FFFF) / Double(0x20_0000_0000_0000)
        }

        var wireAToB: [(deliverAt: UInt32, pkt: Data)] = []
        var wireBToA: [(deliverAt: UInt32, pkt: Data)] = []
        var now: UInt32 = 1_000

        let sender = SessionP2PKcp(conv: 0x99AABBCC) { pkt in
            if nextRand() < 0.12 { return } // 12% packet loss
            let jitter: UInt32 = nextRand() < 0.35 ? UInt32(18 + Int(nextRand() * 35)) : 8
            wireAToB.append((now + jitter, pkt))
        }
        let receiver = SessionP2PKcp(conv: 0x99AABBCC) { pkt in
            if nextRand() < 0.08 { return }
            let jitter: UInt32 = nextRand() < 0.25 ? UInt32(15 + Int(nextRand() * 25)) : 8
            wireBToA.append((now + jitter, pkt))
        }

        let decoder = SessionP2PFrameDecoder()
        var expectedFrames: [String] = []
        var receivedFrames: [String] = []

        for idx in 0..<40 {
            let body = String(repeating: "frame-\(idx)-payload-", count: 420)
            let json = "{\"type\":\"v2.frame\",\"seq\":\(idx),\"body\":\"\(body)\"}"
            expectedFrames.append(json)
            sender.send(encodeSessionP2PLengthPrefixedFrame(json))
        }

        var ticks = 0
        while receivedFrames.count < expectedFrames.count && ticks < 2_500 {
            ticks += 1
            now += 10
            wireAToB.sort { $0.deliverAt < $1.deliverAt }
            while let first = wireAToB.first, first.deliverAt <= now {
                wireAToB.removeFirst()
                _ = receiver.input(first.pkt, nowMs: now)
            }
            if let chunk = receiver.recv() {
                receivedFrames.append(contentsOf: try decoder.push(chunk))
            }
            receiver.flush(nowMs: now)

            wireBToA.sort { $0.deliverAt < $1.deliverAt }
            while let first = wireBToA.first, first.deliverAt <= now {
                wireBToA.removeFirst()
                _ = sender.input(first.pkt, nowMs: now)
            }
            sender.flush(nowMs: now)
        }

        #expect(receivedFrames == expectedFrames)
        #expect(!sender.isDeadLink)
    }

    @Test("ORBU kind=8 AES-256-GCM KCP datagram round-trips and rejects tampered AAD or ciphertext")
    func orbuKind8EncryptionAndTamperRejection() throws {
        let key = SymmetricKey(size: .bits256)
        var rawKcp = Data()
        let kcp = SessionP2PKcp(conv: 0x13572468) { rawKcp = $0 }
        kcp.send(Data("encrypted-kcp-frame".utf8), nowMs: 42)

        let datagram = try RemoteDesktopUdpPacket.encodeKcpDatagram(rawKcp, key: key)
        #expect(datagram.count <= RemoteDesktopUdpPacket.maxDatagramBytes)
        #expect(datagram[4] == RemoteDesktopUdpPacket.kcpType)

        let opened = try RemoteDesktopUdpPacket.decodeKcpDatagram(datagram, key: key)
        #expect(opened == rawKcp)

        var tamperedHeader = datagram
        tamperedHeader[5] ^= 0x01
        #expect(throws: (any Error).self) {
            _ = try RemoteDesktopUdpPacket.decodeKcpDatagram(tamperedHeader, key: key)
        }

        var tamperedBody = datagram
        tamperedBody[25] ^= 0x80
        #expect(throws: (any Error).self) {
            _ = try RemoteDesktopUdpPacket.decodeKcpDatagram(tamperedBody, key: key)
        }
    }

    @Test("Feature negotiation admits host.p2p.v1 only when both hostFeatures and deviceFeatures contain it")
    func featureNegotiationAndStorePathUpdate() async {
        let hostOnly: [String: Any] = [
            "type": "device.ready",
            "hostFeatures": ["device.features", hostSessionP2PFeature],
            "deviceFeatures": [],
        ]
        #expect(!readyAdmitsSessionP2P(hostOnly))
        #expect(deviceAgentFeatures(hostOnly).contains(hostSessionP2PFeature))

        let both: [String: Any] = [
            "type": "device.ready",
            "hostFeatures": ["device.features", hostSessionP2PFeature],
            "deviceFeatures": [hostSessionP2PFeature],
        ]
        #expect(readyAdmitsSessionP2P(both))
        #expect(pathTitle("p2p") == "P2P")
    }
}
