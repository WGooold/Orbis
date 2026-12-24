import CryptoKit
import Foundation

let hostSessionP2PFeature = "host.p2p.v1"
let hostUdpDplpmtudFeature = "host.udp.pmtud.v1"
let sessionP2PIdPrefix = "orbis-p2p:"
let sessionP2PMaxFrameBytes = 4 * 1024 * 1024
let sessionP2PKcpHeaderBytes = 24
let sessionP2PKcpDefaultMtu = 1164
let sessionP2PKcpMaxMtu = 1436
let sessionP2PKcpDefaultMss = sessionP2PKcpDefaultMtu - sessionP2PKcpHeaderBytes // 1140
let sessionP2PKcpCmdPush: UInt8 = 81
let sessionP2PKcpCmdAck: UInt8 = 82
let sessionP2PKcpCmdWask: UInt8 = 83
let sessionP2PKcpCmdWins: UInt8 = 84

func readyAdmitsSessionP2P(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(hostSessionP2PFeature) &&
        (ready["deviceFeatures"] as? [String] ?? []).contains(hostSessionP2PFeature)
}

enum SessionP2PProtocolError: Error, Equatable {
    case corruptFrameLength(Int)
}

private func timeDiff32(_ later: UInt32, _ earlier: UInt32) -> Int32 {
    Int32(bitPattern: later &- earlier)
}

private func writeUInt16LE(_ value: UInt16, into buffer: inout [UInt8], at offset: Int) {
    buffer[offset] = UInt8(truncatingIfNeeded: value)
    buffer[offset + 1] = UInt8(truncatingIfNeeded: value >> 8)
}

private func writeUInt32LE(_ value: UInt32, into buffer: inout [UInt8], at offset: Int) {
    buffer[offset] = UInt8(truncatingIfNeeded: value)
    buffer[offset + 1] = UInt8(truncatingIfNeeded: value >> 8)
    buffer[offset + 2] = UInt8(truncatingIfNeeded: value >> 16)
    buffer[offset + 3] = UInt8(truncatingIfNeeded: value >> 24)
}

private func readUInt16LE(_ bytes: UnsafeRawBufferPointer, at offset: Int) -> UInt16 {
    UInt16(bytes[offset]) | (UInt16(bytes[offset + 1]) << 8)
}

private func readUInt32LE(_ bytes: UnsafeRawBufferPointer, at offset: Int) -> UInt32 {
    UInt32(bytes[offset]) |
        (UInt32(bytes[offset + 1]) << 8) |
        (UInt32(bytes[offset + 2]) << 16) |
        (UInt32(bytes[offset + 3]) << 24)
}

/// Pure Sans-I/O implementation of the standard 24-byte Little-Endian `skywind3000/kcp` stream protocol
/// (`stream = true`, `nodelay = 1`, `nc = 0` AIMD congestion control, segment coalescing),
/// byte-for-byte wire-compatible with `@orbis/protocol` `KcpSession` and Android `SessionP2pKcp`.
final class SessionP2PKcp {
    private static let askSend: UInt32 = 1
    private static let askTell: UInt32 = 2
    private static let probeInitMs: UInt32 = 7_000
    private static let probeLimitMs: UInt32 = 120_000
    private static let minRtoMs: UInt32 = 30
    private static let initialRtoMs: UInt32 = 120
    private static let maxRtoMs: UInt32 = 2_000
    private static let fastackLimit: Int = 5
    private static let threshMin: UInt32 = 8
    private static let cwndFloor: UInt32 = 12

    private struct SendSegment {
        let sn: UInt32
        var ts: UInt32
        var rto: UInt32
        var resendts: UInt32
        var fastack: Int = 0
        var xmit: Int = 0
        let data: Data
    }

    private struct RecvSegment {
        let sn: UInt32
        let data: Data
    }

    private struct AckEntry {
        let sn: UInt32
        let ts: UInt32
    }

    let conv: UInt32
    private(set) var mtu: Int
    private(set) var mss: Int
    let sndWnd: UInt32
    let rcvWnd: UInt32
    let intervalMs: UInt32
    let fastResend: Int
    let deadLink: Int
    let noCongestionControl: Bool
    private let onOutput: (Data) -> Void

    private var sndQueue: [Data] = []
    private var sndBuf: [SendSegment] = []
    private var rcvBuf: [RecvSegment] = []
    private var rcvQueue: [Data] = []
    private var ackList: [AckEntry] = []
    private var outBuf: [UInt8]

    private(set) var sndUna: UInt32 = 0
    private var sndNxt: UInt32 = 0
    private var rcvNxt: UInt32 = 0
    private var ssthresh: UInt32
    private var rxRttval: Int32 = 0
    private var rxSrtt: Int32 = 0
    private var rxRto: UInt32 = initialRtoMs
    private var cwnd: UInt32
    private var incr: Int
    private var rmtWnd: UInt32
    private var probe: UInt32 = 0
    private var tsProbe: UInt32 = 0
    private var probeWait: UInt32 = 0

    private(set) var pendingBytes: Int = 0
    private(set) var readableBytes: Int = 0
    private(set) var isDeadLink: Bool = false
    private(set) var retransmitCount: Int = 0

    var srttMs: Int { Int(rxSrtt) }

    init(
        conv: UInt32,
        mtu: Int = sessionP2PKcpDefaultMtu,
        sndWnd: UInt32 = 256,
        rcvWnd: UInt32 = 256,
        intervalMs: UInt32 = 10,
        fastResend: Int = 2,
        deadLink: Int = 20,
        noCongestionControl: Bool = false,
        onOutput: @escaping (Data) -> Void
    ) {
        precondition(conv != 0, "KCP conv must be non-zero")
        precondition((sessionP2PKcpHeaderBytes + 64...sessionP2PKcpMaxMtu).contains(mtu), "Invalid KCP MTU")
        self.conv = conv
        self.mtu = mtu
        self.mss = mtu - sessionP2PKcpHeaderBytes
        self.sndWnd = sndWnd
        self.rcvWnd = rcvWnd
        self.intervalMs = intervalMs
        self.fastResend = fastResend
        self.deadLink = deadLink
        self.noCongestionControl = noCongestionControl
        self.onOutput = onOutput
        self.outBuf = [UInt8](repeating: 0, count: sessionP2PKcpMaxMtu)
        self.ssthresh = max(Self.threshMin, sndWnd / 2)
        let initCwnd = min(32, sndWnd)
        self.cwnd = initCwnd
        self.incr = Int(initCwnd) * (mtu - sessionP2PKcpHeaderBytes)
        self.rmtWnd = rcvWnd
    }

    func setMtu(_ nextMtu: Int) {
        precondition((sessionP2PKcpHeaderBytes + 64...sessionP2PKcpMaxMtu).contains(nextMtu), "Invalid KCP MTU")
        guard nextMtu != mtu else { return }
        let nextMss = nextMtu - sessionP2PKcpHeaderBytes
        if nextMss < mss && !sndQueue.isEmpty {
            var resliced: [Data] = []
            resliced.reserveCapacity(sndQueue.count * 2)
            for chunk in sndQueue {
                if chunk.count <= nextMss {
                    resliced.append(chunk)
                } else {
                    var offset = chunk.startIndex
                    while offset < chunk.endIndex {
                        let size = min(nextMss, chunk.endIndex - offset)
                        resliced.append(Data(chunk[offset..<(offset + size)]))
                        offset += size
                    }
                }
            }
            sndQueue = resliced
        }
        mtu = nextMtu
        mss = nextMss
        incr = Int(cwnd) * mss
    }

    var hasOversizedInFlightSegments: Bool {
        sndBuf.contains { $0.data.count > mss }
    }

    var hasPendingWork: Bool {
        !isDeadLink && (
            !sndQueue.isEmpty ||
                !sndBuf.isEmpty ||
                !ackList.isEmpty ||
                probe != 0 ||
                rmtWnd == 0
        )
    }

    func send(_ data: Data, nowMs: UInt32? = nil) {
        guard !data.isEmpty else { return }
        var offset = data.startIndex
        if let tail = sndQueue.last, tail.count < mss {
            let capacity = mss - tail.count
            let extend = min(capacity, data.endIndex - offset)
            var merged = Data(capacity: tail.count + extend)
            merged.append(tail)
            merged.append(data[offset..<(offset + extend)])
            sndQueue[sndQueue.count - 1] = merged
            pendingBytes += extend
            offset += extend
        }
        while offset < data.endIndex {
            let size = min(mss, data.endIndex - offset)
            sndQueue.append(Data(data[offset..<(offset + size)]))
            pendingBytes += size
            offset += size
        }
        if let nowMs {
            flush(nowMs: nowMs)
        }
    }

    func recv() -> Data? {
        guard !rcvQueue.isEmpty else { return nil }
        let wasFull = rcvQueue.count >= Int(rcvWnd)
        var out = Data(capacity: readableBytes)
        for chunk in rcvQueue {
            out.append(chunk)
        }
        rcvQueue.removeAll(keepingCapacity: true)
        readableBytes = 0
        promoteReceiveBuffer()
        if wasFull && rcvQueue.count < Int(rcvWnd) {
            probe |= Self.askTell
        }
        return out
    }

    @discardableResult
    func input(_ packet: Data, nowMs: UInt32) -> Bool {
        guard packet.count >= sessionP2PKcpHeaderBytes else { return false }
        let prevUna = sndUna
        var acceptedAny = false

        let ok = packet.withUnsafeBytes { raw -> Bool in
            var offset = 0
            while raw.count - offset >= sessionP2PKcpHeaderBytes {
                let segConv = readUInt32LE(raw, at: offset)
                if segConv != conv { return false }
                let cmd = raw[offset + 4]
                let wnd = readUInt16LE(raw, at: offset + 6)
                let ts = readUInt32LE(raw, at: offset + 8)
                let sn = readUInt32LE(raw, at: offset + 12)
                let una = readUInt32LE(raw, at: offset + 16)
                let len = Int(readUInt32LE(raw, at: offset + 20))
                offset += sessionP2PKcpHeaderBytes

                if len < 0 || len > raw.count - offset { return false }
                if cmd != sessionP2PKcpCmdPush &&
                    cmd != sessionP2PKcpCmdAck &&
                    cmd != sessionP2PKcpCmdWask &&
                    cmd != sessionP2PKcpCmdWins {
                    return false
                }

                acceptedAny = true
                rmtWnd = UInt32(wnd)
                parseUna(una)
                shrinkSendBuffer()

                switch cmd {
                case sessionP2PKcpCmdAck:
                    let rtt = timeDiff32(nowMs, ts)
                    if rtt >= 0 && rtt < 60_000 {
                        updateRtt(rtt)
                    }
                    parseAck(sn)
                    parseFastAck(sn: sn, ts: ts)
                    shrinkSendBuffer()
                case sessionP2PKcpCmdPush:
                    if timeDiff32(sn, rcvNxt &+ rcvWnd) < 0 {
                        ackList.append(AckEntry(sn: sn, ts: ts))
                        if timeDiff32(sn, rcvNxt) >= 0 {
                            let payload: Data
                            if len > 0, let base = raw.baseAddress {
                                payload = Data(bytes: base.advanced(by: offset), count: len)
                            } else {
                                payload = Data()
                            }
                            insertReceiveSegment(sn: sn, payload: payload)
                        }
                    }
                case sessionP2PKcpCmdWask:
                    probe |= Self.askTell
                default:
                    break
                }
                offset += len
            }
            return true
        }
        guard ok && acceptedAny else { return false }

        if !noCongestionControl && timeDiff32(sndUna, prevUna) > 0 {
            if cwnd < rmtWnd {
                if cwnd < ssthresh {
                    cwnd += 1
                    incr += mss
                } else {
                    if incr < mss { incr = mss }
                    incr += (mss * mss) / incr + (mss / 16)
                    if Int(cwnd + 1) * mss <= incr {
                        cwnd = UInt32((incr + mss - 1) / mss)
                    }
                }
                if cwnd > rmtWnd {
                    cwnd = rmtWnd
                    incr = Int(rmtWnd) * mss
                }
            }
        }
        return true
    }

    func flush(nowMs: UInt32) {
        var outLen = 0
        let wnd = unusedReceiveWindow()

        func flushOut() {
            if outLen > 0 {
                let pkt = Data(bytes: outBuf, count: outLen)
                outLen = 0
                onOutput(pkt)
            }
        }

        func emitSegment(cmd: UInt8, sn: UInt32, ts: UInt32, payload: Data? = nil) {
            let payloadLen = payload?.count ?? 0
            let total = sessionP2PKcpHeaderBytes + payloadLen
            if outLen > 0 && outLen + total > max(mtu, total) {
                flushOut()
            }
            writeUInt32LE(conv, into: &outBuf, at: outLen)
            outBuf[outLen + 4] = cmd
            outBuf[outLen + 5] = 0 // stream mode: frg = 0
            writeUInt16LE(wnd, into: &outBuf, at: outLen + 6)
            writeUInt32LE(ts, into: &outBuf, at: outLen + 8)
            writeUInt32LE(sn, into: &outBuf, at: outLen + 12)
            writeUInt32LE(rcvNxt, into: &outBuf, at: outLen + 16)
            writeUInt32LE(UInt32(payloadLen), into: &outBuf, at: outLen + 20)
            if let payload, payloadLen > 0 {
                payload.copyBytes(to: &outBuf[outLen + sessionP2PKcpHeaderBytes], count: payloadLen)
            }
            outLen += total
        }

        if !ackList.isEmpty {
            for ack in ackList {
                emitSegment(cmd: sessionP2PKcpCmdAck, sn: ack.sn, ts: ack.ts)
            }
            ackList.removeAll(keepingCapacity: true)
        }

        if rmtWnd == 0 {
            if probeWait == 0 {
                probeWait = Self.probeInitMs
                tsProbe = nowMs &+ probeWait
            } else if timeDiff32(nowMs, tsProbe) >= 0 {
                if probeWait < Self.probeInitMs { probeWait = Self.probeInitMs }
                probeWait = min(Self.probeLimitMs, probeWait + probeWait / 2)
                tsProbe = nowMs &+ probeWait
                probe |= Self.askSend
            }
        } else {
            tsProbe = 0
            probeWait = 0
        }

        if (probe & Self.askSend) != 0 {
            emitSegment(cmd: sessionP2PKcpCmdWask, sn: 0, ts: nowMs)
        }
        if (probe & Self.askTell) != 0 {
            emitSegment(cmd: sessionP2PKcpCmdWins, sn: 0, ts: nowMs)
        }
        probe = 0

        var cwndEff = min(sndWnd, rmtWnd)
        if !noCongestionControl {
            cwndEff = min(cwndEff, cwnd)
        }
        while !sndQueue.isEmpty && timeDiff32(sndNxt, sndUna &+ cwndEff) < 0 {
            let data = sndQueue.removeFirst()
            let sn = sndNxt
            sndNxt &+= 1
            sndBuf.append(
                SendSegment(
                    sn: sn,
                    ts: nowMs,
                    rto: rxRto,
                    resendts: nowMs,
                    data: data
                )
            )
        }

        let resentThreshold = fastResend > 0 ? fastResend : Int.max
        var fastRetransmitted = false
        var timedOut = false

        for idx in sndBuf.indices {
            var needsSend = false
            if sndBuf[idx].xmit == 0 {
                needsSend = true
                sndBuf[idx].xmit = 1
                sndBuf[idx].rto = rxRto
                sndBuf[idx].resendts = nowMs &+ sndBuf[idx].rto
            } else if timeDiff32(nowMs, sndBuf[idx].resendts) >= 0 {
                needsSend = true
                sndBuf[idx].xmit += 1
                retransmitCount += 1
                let step = max(intervalMs, sndBuf[idx].rto / 2)
                sndBuf[idx].rto = min(Self.maxRtoMs, sndBuf[idx].rto + step)
                sndBuf[idx].resendts = nowMs &+ sndBuf[idx].rto
                timedOut = true
            } else if sndBuf[idx].fastack >= resentThreshold && sndBuf[idx].xmit <= Self.fastackLimit {
                needsSend = true
                sndBuf[idx].xmit += 1
                sndBuf[idx].fastack = 0
                retransmitCount += 1
                sndBuf[idx].rto = rxRto
                sndBuf[idx].resendts = nowMs &+ sndBuf[idx].rto
                fastRetransmitted = true
            }

            if needsSend {
                sndBuf[idx].ts = nowMs
                emitSegment(cmd: sessionP2PKcpCmdPush, sn: sndBuf[idx].sn, ts: nowMs, payload: sndBuf[idx].data)
                if sndBuf[idx].xmit >= deadLink {
                    isDeadLink = true
                }
            }
        }

        flushOut()

        if !noCongestionControl {
            let floor = min(sndWnd, Self.cwndFloor)
            if fastRetransmitted {
                let inflight = sndNxt &- sndUna
                ssthresh = max(Self.threshMin, (inflight * 3) / 4)
                cwnd = max(floor, ssthresh + UInt32(fastResend))
                incr = Int(cwnd) * mss
            }
            if timedOut {
                ssthresh = max(Self.threshMin, cwndEff / 2)
                cwnd = max(floor, ssthresh)
                incr = Int(cwnd) * mss
            }
            if cwnd < floor {
                cwnd = floor
                incr = Int(cwnd) * mss
            }
        }
    }

    private func unusedReceiveWindow() -> UInt16 {
        let used = rcvQueue.count
        if used >= Int(rcvWnd) { return 0 }
        return UInt16(clamping: Int(rcvWnd) - used)
    }

    private func updateRtt(_ rtt: Int32) {
        if rxSrtt == 0 {
            rxSrtt = rtt
            rxRttval = rtt / 2
        } else {
            let delta = abs(rtt - rxSrtt)
            rxRttval = (3 * rxRttval + delta) / 4
            rxSrtt = max(1, (7 * rxSrtt + rtt) / 8)
        }
        let rto = UInt32(max(1, rxSrtt)) + max(intervalMs, UInt32(max(0, 4 * rxRttval)))
        rxRto = min(Self.maxRtoMs, max(Self.minRtoMs, rto))
    }

    private func shrinkSendBuffer() {
        sndUna = sndBuf.first?.sn ?? sndNxt
    }

    private func parseAck(_ sn: UInt32) {
        guard timeDiff32(sn, sndUna) >= 0 && timeDiff32(sn, sndNxt) < 0 else { return }
        if let idx = sndBuf.firstIndex(where: { $0.sn == sn }) {
            pendingBytes = max(0, pendingBytes - sndBuf[idx].data.count)
            sndBuf.remove(at: idx)
        }
    }

    private func parseUna(_ una: UInt32) {
        var removedCount = 0
        for seg in sndBuf {
            if timeDiff32(una, seg.sn) > 0 {
                pendingBytes = max(0, pendingBytes - seg.data.count)
                removedCount += 1
            } else {
                break
            }
        }
        if removedCount > 0 {
            sndBuf.removeFirst(removedCount)
        }
    }

    private func parseFastAck(sn: UInt32, ts: UInt32) {
        guard timeDiff32(sn, sndUna) >= 0 && timeDiff32(sn, sndNxt) < 0 else { return }
        for idx in sndBuf.indices {
            if timeDiff32(sn, sndBuf[idx].sn) <= 0 {
                break
            }
            if timeDiff32(ts, sndBuf[idx].ts) >= 0 {
                sndBuf[idx].fastack += 1
            }
        }
    }

    private func insertReceiveSegment(sn: UInt32, payload: Data) {
        var insertAt = rcvBuf.count
        for idx in rcvBuf.indices.reversed() {
            let diff = timeDiff32(sn, rcvBuf[idx].sn)
            if diff == 0 {
                return
            }
            if diff > 0 {
                insertAt = idx + 1
                break
            }
            insertAt = idx
        }
        rcvBuf.insert(RecvSegment(sn: sn, data: payload), at: insertAt)
        promoteReceiveBuffer()
    }

    private func promoteReceiveBuffer() {
        var promoted = 0
        for seg in rcvBuf {
            if seg.sn == rcvNxt && rcvQueue.count < Int(rcvWnd) {
                rcvQueue.append(seg.data)
                readableBytes += seg.data.count
                rcvNxt &+= 1
                promoted += 1
            } else {
                break
            }
        }
        if promoted > 0 {
            rcvBuf.removeFirst(promoted)
        }
    }
}

func encodeSessionP2PLengthPrefixedFrame(_ frameText: String) -> Data {
    let utf8 = Data(frameText.utf8)
    var beLen = UInt32(utf8.count).bigEndian
    var out = Data(capacity: 4 + utf8.count)
    withUnsafeBytes(of: &beLen) { out.append(contentsOf: $0) }
    out.append(utf8)
    return out
}

final class SessionP2PFrameDecoder {
    private let maxFrameBytes: Int
    private var buffer = Data()

    init(maxFrameBytes: Int = sessionP2PMaxFrameBytes) {
        self.maxFrameBytes = maxFrameBytes
    }

    func push(_ chunk: Data) throws -> [String] {
        guard !chunk.isEmpty else { return [] }
        buffer.append(chunk)
        var frames: [String] = []
        var offset = buffer.startIndex
        while buffer.endIndex - offset >= 4 {
            let b0 = Int(buffer[offset])
            let b1 = Int(buffer[offset + 1])
            let b2 = Int(buffer[offset + 2])
            let b3 = Int(buffer[offset + 3])
            let frameLen = (b0 << 24) | (b1 << 16) | (b2 << 8) | b3
            if frameLen < 2 || frameLen > maxFrameBytes {
                buffer.removeAll()
                throw SessionP2PProtocolError.corruptFrameLength(frameLen)
            }
            guard buffer.endIndex - offset >= 4 + frameLen else {
                break
            }
            let frameData = buffer[(offset + 4)..<(offset + 4 + frameLen)]
            frames.append(String(decoding: frameData, as: UTF8.self))
            offset += 4 + frameLen
        }
        if offset > buffer.startIndex {
            if offset >= buffer.endIndex {
                buffer.removeAll(keepingCapacity: true)
            } else {
                buffer = Data(buffer[offset..<buffer.endIndex])
            }
        }
        return frames
    }
}

private func encodeSessionP2PCandidates(_ candidates: [RemoteDesktopUdpCandidate]) -> [[String: Any]] {
    candidates.prefix(16).map { cand in
        [
            "address": cand.address,
            "port": cand.port,
            "family": cand.family,
        ]
    }
}

func normalizeSessionP2PWireCloseReason(_ reason: String) -> String {
    switch reason {
    case "background", "lan_ready", "disconnect", "replaced", "timeout":
        return reason
    default:
        return "timeout"
    }
}

private func decodeSessionP2PCandidates(_ raw: Any?) -> [RemoteDesktopUdpCandidate] {
    guard let list = raw as? [[String: Any]] else { return [] }
    return list.compactMap { item in
        let addr = (item["address"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let port = (item["port"] as? NSNumber)?.intValue ?? 0
        let family = item["family"] as? String ?? ""
        guard !addr.isEmpty, (1...65_535).contains(port), family == "ipv4" || family == "ipv6" else {
            return nil
        }
        return RemoteDesktopUdpCandidate(address: addr, port: port, family: family)
    }
}

let sessionP2PActiveStallNs: UInt64 = 2_400_000_000
let sessionP2PMtuStepDownStallNs: UInt64 = 1_080_000_000
let sessionP2POversizedInFlightGraceNs: UInt64 = 650_000_000

enum SessionP2PStallAction: Equatable {
    case none
    case stepDownMtu
    case failMtuBlackhole
    case failActiveStall
}

/// Tracks KCP `sndUna` uplink ACK forward-progress and post-step-down oversized in-flight escape,
/// mirroring Host `SessionP2pManager` so asymmetric / mid-session `>1200 B` uplink MTU blackholes
/// step down to `1200 B` at `1,080 ms` and fail over cleanly even while Host is streaming inbound packets.
final class SessionP2POutboundStallTracker {
    private(set) var outboundStallSinceNs: UInt64?
    private(set) var trackedSndUna: UInt32 = 0
    private(set) var oversizedInFlightSinceNs: UInt64?

    func reset() {
        outboundStallSinceNs = nil
        trackedSndUna = 0
        oversizedInFlightSinceNs = nil
    }

    func onVerifiedMtuUpdated(hasOversizedInFlight: Bool, nowNs: UInt64) {
        if hasOversizedInFlight {
            if oversizedInFlightSinceNs == nil {
                oversizedInFlightSinceNs = nowNs
            }
        } else {
            oversizedInFlightSinceNs = nil
        }
    }

    func noteInboundProgress(
        pendingBytes: Int,
        sndUna: UInt32,
        hasOversizedInFlight: Bool,
        nowNs: UInt64
    ) {
        if !hasOversizedInFlight {
            oversizedInFlightSinceNs = nil
        }
        if pendingBytes <= 0 {
            outboundStallSinceNs = nil
            trackedSndUna = sndUna
        } else if outboundStallSinceNs == nil || sndUna != trackedSndUna {
            trackedSndUna = sndUna
            outboundStallSinceNs = nowNs
        }
    }

    func evaluate(
        pendingBytes: Int,
        sndUna: UInt32,
        hasOversizedInFlight: Bool,
        verifiedMtuBytes: Int,
        nowNs: UInt64
    ) -> SessionP2PStallAction {
        if let oversizedSince = oversizedInFlightSinceNs {
            if !hasOversizedInFlight {
                oversizedInFlightSinceNs = nil
            } else if nowNs >= oversizedSince && (nowNs - oversizedSince) >= sessionP2POversizedInFlightGraceNs {
                oversizedInFlightSinceNs = nil
                return .failMtuBlackhole
            }
        }

        if pendingBytes <= 0 {
            outboundStallSinceNs = nil
            trackedSndUna = sndUna
            return .none
        }

        guard let stallSince = outboundStallSinceNs, sndUna == trackedSndUna else {
            trackedSndUna = sndUna
            outboundStallSinceNs = nowNs
            return .none
        }

        let elapsedNs = nowNs >= stallSince ? (nowNs - stallSince) : 0
        if elapsedNs >= sessionP2PActiveStallNs {
            return .failActiveStall
        }
        if elapsedNs >= sessionP2PMtuStepDownStallNs && verifiedMtuBytes > RemoteDesktopUdpPacket.maxDatagramBytes {
            return .stepDownMtu
        }
        return .none
    }
}

/// Foreground-on-demand Session P2P Direct Transport (`ORBU` AES-256-GCM `kind=8` + `SessionP2PKcp`, ADR-0122).
/// Maintains its own independent `HS1..HS3` E2EE session keys, sequence counters, and `InboundFrameDecoder`.
@MainActor
final class P2PSessionTransport {
    private static let lowWaterBytes = 64 * 1024
    private static let maxQueuedBytes = 4 * 1024 * 1024

    let sessionId = "\(sessionP2PIdPrefix)\(UUID().uuidString.lowercased())"
    var receive: ((Data, String?, Bool, [String: Any]?) -> Void)?
    var state: ((Bool) -> Void)?
    var sendRelaySignaling: (([String: Any]) -> Void)?

    var isReady: Bool { channel != nil && !closed }
    private(set) var allowsExternalImports = false
    private(set) var filePreviewFeatures: Set<String> = []
    private(set) var hadEstablishedSession = false

    private let hostId: String
    private let deviceId: String
    private let root: Data
    private let relayUrl: String?
    private let supportsDplpmtud: Bool
    private let udpClient = RemoteDesktopUdpClient()
    private let outboundEncoding = OutboundEncodingQueue()
    private let frameDecoder = SessionP2PFrameDecoder()

    private var outboundGeneration = UUID()
    private var decoder = InboundFrameDecoder()
    private var handshake: DeviceHandshake?
    private var channel: E2EChannel?
    private var kcp: SessionP2PKcp?
    private var currentOffer: RemoteDesktopUdpOffer?
    private var closed = false
    private var openSignalingSent = false
    private var pendingPreOpenCandidates: (candidates: [RemoteDesktopUdpCandidate], natKind: String, portDelta: Int?)?
    private var handshakeStarted = false
    private var outboundQueue: [(text: String, lane: String?)] = []
    private var queuedBytes = 0
    private var pendingInboundFrames: [String] = []
    private var drainingInbound = false
    private var openTimeoutTask: Task<Void, Never>?
    private var tickTask: Task<Void, Never>?
    private let stallTracker = SessionP2POutboundStallTracker()
    private var localVerifiedMtuBytes: Int = RemoteDesktopUdpPacket.maxDatagramBytes

    init(hostId: String, deviceId: String, root: Data, relayUrl: String?, supportsDplpmtud: Bool = false) {
        self.hostId = hostId
        self.deviceId = deviceId
        self.root = root
        self.relayUrl = relayUrl
        self.supportsDplpmtud = supportsDplpmtud

        udpClient.livenessTimeoutNs = 3_600_000_000
        udpClient.steadyKeepaliveTickInterval = 5
        udpClient.relayUrlProvider = { [relayUrl] in relayUrl }
        udpClient.onVerifiedMtuChanged = { [weak self] verifiedBytes in
            Task { @MainActor [weak self] in
                self?.applyVerifiedMtu(verifiedBytes)
            }
        }
        udpClient.onLocalCandidatesRefreshed = { [weak self] candidates, natKind, portDelta in
            Task { @MainActor [weak self] in
                guard let self, !self.closed, !candidates.isEmpty else { return }
                guard self.openSignalingSent else {
                    self.pendingPreOpenCandidates = (candidates, natKind, portDelta)
                    return
                }
                var msg: [String: Any] = [
                    "type": "host.p2p.candidates",
                    "protocolVersion": orbisProtocolVersion,
                    "sessionId": self.sessionId,
                    "candidates": encodeSessionP2PCandidates(candidates),
                ]
                if natKind != "unknown" { msg["natKind"] = natKind }
                if let portDelta { msg["portDelta"] = portDelta }
                if self.supportsDplpmtud {
                    msg["maxUdpDatagramBytes"] = RemoteDesktopUdpPacket.maxExtendedDatagramBytes
                }
                self.sendRelaySignaling?(msg)
            }
        }
        udpClient.onActiveChanged = { [weak self] active in
            Task { @MainActor [weak self] in
                self?.handleUdpActiveChanged(active)
            }
        }
        udpClient.onKcpPacket = { [weak self] packet in
            Task { @MainActor [weak self] in
                self?.handleInboundKcp(packet)
            }
        }
    }

    private static func monoMs32() -> UInt32 {
        UInt32(truncatingIfNeeded: DispatchTime.now().uptimeNanoseconds / 1_000_000)
    }

    private func applyVerifiedMtu(_ verifiedBytes: Int) {
        guard !closed else { return }
        localVerifiedMtuBytes = max(RemoteDesktopUdpPacket.maxDatagramBytes, verifiedBytes)
        let nextKcpMtu = min(sessionP2PKcpMaxMtu, max(sessionP2PKcpDefaultMtu, localVerifiedMtuBytes - 36))
        kcp?.setMtu(nextKcpMtu)
        let hasOversized = kcp?.hasOversizedInFlightSegments == true
        stallTracker.onVerifiedMtuUpdated(
            hasOversizedInFlight: hasOversized,
            nowNs: DispatchTime.now().uptimeNanoseconds
        )
        if hasOversized {
            ensureTickLoop()
        }
    }

    func start() {
        guard !closed else { return }
        openTimeoutTask?.cancel()
        openTimeoutTask = Task { @MainActor [weak self] in
            do { try await Task.sleep(nanoseconds: 6_000_000_000) } catch { return }
            guard let self, !self.closed, self.channel == nil else { return }
            self.close(sendCloseNotice: true, reason: "timeout")
        }
        udpClient.prepareInitialCandidates(maxWaitMs: 140) { [weak self] candidates, natKind, portDelta in
            Task { @MainActor [weak self] in
                guard let self, !self.closed else { return }
                let latest = self.pendingPreOpenCandidates
                self.pendingPreOpenCandidates = nil
                self.openSignalingSent = true
                var seenKeys = Set<String>()
                var mergedCandidates: [RemoteDesktopUdpCandidate] = []
                for c in candidates + (latest?.candidates ?? []) {
                    let k = "\(c.family.lowercased())|\(c.address.lowercased())|\(c.port)"
                    if seenKeys.insert(k).inserted {
                        mergedCandidates.append(c)
                    }
                    if mergedCandidates.count >= 16 { break }
                }
                let finalCandidates = mergedCandidates
                let finalNatKind = (latest?.natKind != nil && latest?.natKind != "unknown")
                    ? (latest?.natKind ?? natKind)
                    : natKind
                let finalPortDelta = latest?.portDelta ?? portDelta
                var openMsg: [String: Any] = [
                    "type": "host.p2p.open",
                    "protocolVersion": orbisProtocolVersion,
                    "requestId": "p2p-open:\(UUID().uuidString.lowercased())",
                    "sessionId": self.sessionId,
                    "candidates": encodeSessionP2PCandidates(finalCandidates),
                ]
                if finalNatKind != "unknown" { openMsg["natKind"] = finalNatKind }
                if let finalPortDelta { openMsg["portDelta"] = finalPortDelta }
                if self.supportsDplpmtud {
                    openMsg["maxUdpDatagramBytes"] = RemoteDesktopUdpPacket.maxExtendedDatagramBytes
                }
                self.sendRelaySignaling?(openMsg)
            }
        }
    }

    func handleOffer(_ message: [String: Any]) {
        guard !closed,
              message["sessionId"] as? String == sessionId,
              let convNum = (message["conv"] as? NSNumber)?.int64Value,
              (1...0xFFFF_FFFF).contains(convNum),
              let sessionKey = message["sessionKey"] as? String, !sessionKey.isEmpty,
              let token = message["token"] as? String, !token.isEmpty else {
            return
        }
        let candidates = decodeSessionP2PCandidates(message["candidates"])
        let natKind = message["natKind"] as? String
        let portDelta = (message["portDelta"] as? NSNumber)?.intValue
        let maxUdpDatagramBytes = (message["maxUdpDatagramBytes"] as? NSNumber)?.intValue
        let offer = RemoteDesktopUdpOffer(
            sessionKey: sessionKey,
            token: token,
            candidates: candidates,
            natKind: natKind,
            portDelta: portDelta,
            supportsDirectControl: true,
            maxUdpDatagramBytes: maxUdpDatagramBytes
        )
        currentOffer = offer
        if kcp == nil {
            kcp = SessionP2PKcp(conv: UInt32(convNum)) { [weak self] compound in
                self?.udpClient.sendKcpDatagram(compound)
            }
        }
        udpClient.connect(offer: offer)
    }

    func handleCandidates(_ message: [String: Any]) {
        guard !closed,
              message["sessionId"] as? String == sessionId,
              let base = currentOffer else {
            return
        }
        let candidates = decodeSessionP2PCandidates(message["candidates"])
        guard !candidates.isEmpty else { return }
        let updated = RemoteDesktopUdpOffer(
            sessionKey: base.sessionKey,
            token: base.token,
            candidates: candidates,
            natKind: (message["natKind"] as? String) ?? base.natKind,
            portDelta: (message["portDelta"] as? NSNumber)?.intValue ?? base.portDelta,
            supportsDirectControl: true,
            maxUdpDatagramBytes: (message["maxUdpDatagramBytes"] as? NSNumber)?.intValue ?? base.maxUdpDatagramBytes
        )
        currentOffer = updated
        udpClient.connect(offer: updated)
    }

    @discardableResult
    func send(_ object: [String: Any]) -> Bool {
        guard !closed, let channel else { return false }
        return queueEncrypted(object: object, kind: "data", lane: "ctl", keys: channel.keys)
    }

    @discardableResult
    func sendBinary(_ data: Data) -> Bool {
        guard !closed, let channel, data.count * 2 + 4096 <= Self.maxQueuedBytes else { return false }
        return queueEncrypted(data: data, kind: "bin", lane: "bulk", keys: channel.keys)
    }

    func close(sendCloseNotice: Bool = false, reason: String = "closed") {
        guard !closed else { return }
        let wasReady = isReady
        closed = true
        openSignalingSent = false
        pendingPreOpenCandidates = nil
        outboundGeneration = UUID()
        openTimeoutTask?.cancel(); openTimeoutTask = nil
        tickTask?.cancel(); tickTask = nil
        stallTracker.reset()
        localVerifiedMtuBytes = RemoteDesktopUdpPacket.maxDatagramBytes
        udpClient.stop()
        channel = nil
        handshake = nil
        kcp = nil
        currentOffer = nil
        allowsExternalImports = false
        filePreviewFeatures = []
        outboundQueue.removeAll()
        queuedBytes = 0
        pendingInboundFrames.removeAll()
        decoder = InboundFrameDecoder()

        if sendCloseNotice {
            sendRelaySignaling?([
                "type": "host.p2p.close",
                "protocolVersion": orbisProtocolVersion,
                "sessionId": sessionId,
                "reason": normalizeSessionP2PWireCloseReason(reason),
            ])
        }
        if wasReady || sendCloseNotice {
            state?(false)
        }
    }

    private func queueEncrypted(
        object: [String: Any]? = nil,
        data: Data? = nil,
        kind: String,
        lane: String,
        keys: SessionKeys
    ) -> Bool {
        guard !closed, let kcp else { return false }
        let totalBacklog = queuedBytes + kcp.pendingBytes
        guard totalBacklog < Self.maxQueuedBytes else { return false }
        let generation = outboundGeneration
        return outboundEncoding.submit(
            object: object.map(OutboundJSONObject.init(value:)),
            bytes: data,
            kind: kind,
            lane: lane,
            room: hostId,
            from: deviceId,
            to: hostId,
            keys: keys,
            generation: generation,
            availableBytes: Self.maxQueuedBytes - totalBacklog,
            isCurrent: { [weak self] in self?.closed == false && self?.outboundGeneration == generation },
            completion: { [weak self] result in
                guard let self, !self.closed, self.outboundGeneration == generation else { return }
                switch result {
                case .success(let frames):
                    self.enqueueEncoded(frames, lane: lane)
                case .failure:
                    self.close(sendCloseNotice: true, reason: "encode_failed")
                }
            }
        )
    }

    private func sendHandshake(_ body: [String: Any]) throws {
        let envelope = Envelope(
            v: 2,
            hdr: RoutingHeader(k: "hs", room: hostId, from: deviceId, to: hostId, n: 0, ch: nil),
            ct: Base64URL.encode(try E2ECrypto.jsonData(body))
        )
        let frames = try EnvelopePieces.fragment(envelope).map { piece in
            String(
                decoding: try JSONEncoder().encode(V2Frame(type: "v2.frame", protocolVersion: orbisProtocolVersion, envelope: piece)),
                as: UTF8.self
            )
        }
        enqueueEncoded(frames, lane: "ctl")
    }

    private func enqueueEncoded(_ frames: [String], lane: String?) {
        guard !closed, kcp != nil else { return }
        let cost = frames.reduce(0) { $0 + $1.utf8.count }
        guard queuedBytes + (kcp?.pendingBytes ?? 0) + cost <= Self.maxQueuedBytes else {
            close(sendCloseNotice: true, reason: "queue_overflow")
            return
        }
        for frame in frames {
            outboundQueue.append((frame, lane))
            queuedBytes += frame.utf8.count
        }
        drainOutbound()
        ensureTickLoop()
    }

    private func drainOutbound() {
        guard !closed, let kcp else { return }
        var fed = false
        while !outboundQueue.isEmpty && kcp.pendingBytes < Self.lowWaterBytes {
            let index = outboundQueue.firstIndex { $0.lane != "bulk" } ?? 0
            let (text, _) = outboundQueue.remove(at: index)
            queuedBytes -= text.utf8.count
            kcp.send(encodeSessionP2PLengthPrefixedFrame(text))
            fed = true
        }
        if fed {
            kcp.flush(nowMs: Self.monoMs32())
            if kcp.isDeadLink {
                close(sendCloseNotice: true, reason: "kcp_dead_link")
            }
        }
    }

    private func handleUdpActiveChanged(_ active: Bool) {
        guard !closed else { return }
        if !active {
            close(sendCloseNotice: true, reason: "udp_inactive")
            return
        }
        guard !handshakeStarted, kcp != nil else { return }
        handshakeStarted = true
        let hs = DeviceHandshake(pskRoot: root)
        handshake = hs
        do {
            try sendHandshake(hs.hs1())
            ensureTickLoop()
        } catch {
            close(sendCloseNotice: true, reason: "hs1_failed")
        }
    }

    private func handleInboundKcp(_ compound: Data) {
        guard !closed, let kcp else { return }
        let nowMs = Self.monoMs32()
        guard kcp.input(compound, nowMs: nowMs) else { return }
        stallTracker.noteInboundProgress(
            pendingBytes: kcp.pendingBytes + queuedBytes,
            sndUna: kcp.sndUna,
            hasOversizedInFlight: kcp.hasOversizedInFlightSegments,
            nowNs: DispatchTime.now().uptimeNanoseconds
        )

        let frames: [String]
        do {
            if let ordered = kcp.recv() {
                frames = try frameDecoder.push(ordered)
            } else {
                frames = []
            }
        } catch {
            close(sendCloseNotice: true, reason: "corrupt_stream")
            return
        }

        drainOutbound()
        kcp.flush(nowMs: nowMs)
        if kcp.isDeadLink {
            close(sendCloseNotice: true, reason: "kcp_dead_link")
            return
        }
        ensureTickLoop()

        if !frames.isEmpty {
            pendingInboundFrames.append(contentsOf: frames)
            drainInboundFrames()
        }
    }

    private func drainInboundFrames() {
        guard !drainingInbound, !closed, !pendingInboundFrames.isEmpty else { return }
        drainingInbound = true
        let activeDecoder = decoder
        Task { @MainActor [weak self] in
            defer { self?.drainingInbound = false }
            while let self, !self.closed, self.decoder === activeDecoder, !self.pendingInboundFrames.isEmpty {
                let frameText = self.pendingInboundFrames.removeFirst()
                do {
                    let decoded = try await activeDecoder.decode(
                        .string(frameText),
                        hostId: self.hostId,
                        deviceId: self.deviceId,
                        keys: self.channel?.keys,
                        relay: false
                    )
                    guard !self.closed, self.decoder === activeDecoder else { return }
                    if let decoded {
                        try self.handleDecoded(decoded)
                    }
                } catch {
                    if !self.closed, self.decoder === activeDecoder {
                        self.close(sendCloseNotice: true, reason: "decode_failed")
                    }
                    return
                }
            }
        }
    }

    private func handleDecoded(_ decoded: InboundFrameDecoder.Decoded) throws {
        switch decoded {
        case .handshake(let envelope):
            guard envelope.hdr.k == "hs", envelope.hdr.n == 0, channel == nil, let handshake else {
                throw PairingError.handshake(L10n.tr("局域网握手状态无效"))
            }
            let reply = try handshake.accept(E2ECrypto.jsonObject(Base64URL.decode(envelope.ct)))
            guard let keys = handshake.keys else {
                throw PairingError.handshake(L10n.tr("局域网密钥未建立"))
            }
            try sendHandshake(reply)
            channel = E2EChannel(keys: keys)
            self.handshake = nil
            hadEstablishedSession = true
            openTimeoutTask?.cancel(); openTimeoutTask = nil
            state?(true)
        case .authenticated(let header, let bytes, let message):
            guard let channel else {
                throw PairingError.handshake(L10n.tr("局域网握手尚未完成"))
            }
            switch header.k {
            case "ping":
                guard queueEncrypted(data: bytes, kind: "ping", lane: "ctl", keys: channel.keys) else {
                    throw PairingError.relay(L10n.tr("加密心跳回应未能排队"))
                }
            case "data":
                if let message, message["type"] as? String == "device.ready", header.ch == "ctl" {
                    allowsExternalImports = RelayTransport.externalImportCapability(message)
                    filePreviewFeatures = RelayTransport.filePreviewFeatures(message, deviceID: deviceId)
                }
                receive?(bytes, header.ch, false, message)
            case "bin":
                receive?(bytes, header.ch, true, nil)
            default:
                break
            }
        case .control:
            throw PairingError.invalidQR
        }
    }

    private func ensureTickLoop() {
        guard tickTask == nil, !closed, kcp != nil else { return }
        tickTask = Task { @MainActor [weak self] in
            defer { self?.tickTask = nil }
            while let self, !self.closed, let kcp = self.kcp, !Task.isCancelled {
                self.drainOutbound()
                let nowNs = DispatchTime.now().uptimeNanoseconds
                let action = self.stallTracker.evaluate(
                    pendingBytes: kcp.pendingBytes + self.queuedBytes,
                    sndUna: kcp.sndUna,
                    hasOversizedInFlight: kcp.hasOversizedInFlightSegments,
                    verifiedMtuBytes: self.localVerifiedMtuBytes,
                    nowNs: nowNs
                )
                switch action {
                case .failMtuBlackhole, .failActiveStall:
                    self.close(sendCloseNotice: true, reason: "timeout")
                    return
                case .stepDownMtu:
                    self.applyVerifiedMtu(RemoteDesktopUdpPacket.maxDatagramBytes)
                    self.udpClient.stepDownToBaselineMtu()
                case .none:
                    break
                }
                kcp.flush(nowMs: Self.monoMs32())
                if kcp.isDeadLink {
                    self.close(sendCloseNotice: true, reason: "kcp_dead_link")
                    return
                }
                if !kcp.hasPendingWork && self.outboundQueue.isEmpty && self.stallTracker.oversizedInFlightSinceNs == nil {
                    return
                }
                do {
                    try await Task.sleep(nanoseconds: 10_000_000)
                } catch {
                    return
                }
            }
        }
    }
}
