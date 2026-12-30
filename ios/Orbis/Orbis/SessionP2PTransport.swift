import CryptoKit
import Foundation

let hostP2PV2Feature = "host.p2p.v2"
let hostSessionP2PFeature = "host.p2p.v1"
let sessionP2PIdPrefix = "orbis-p2p:"
let sessionP2PMaxFrameBytes = 4 * 1024 * 1024
let sessionP2PKcpHeaderBytes = 24
let sessionP2PKcpDefaultMtu = 1164
let sessionP2PKcpDefaultMss = sessionP2PKcpDefaultMtu - sessionP2PKcpHeaderBytes // 1140
let sessionP2PKcpCmdPush: UInt8 = 81
let sessionP2PKcpCmdAck: UInt8 = 82
let sessionP2PKcpCmdWask: UInt8 = 83
let sessionP2PKcpCmdWins: UInt8 = 84
let sessionP2PKcpWindow: UInt32 = 1_024
let sessionP2PPaceIntervalMs: Int = 2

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
    private static let threshInit: UInt32 = 16
    private static let threshMin: UInt32 = 8
    private static let cwndFloor: UInt32 = 16
    private static let minBurstSegments: Int = 12
    private static let initialBurstSegments: Int = 32
    private static let maxBurstSegments: Int = 64
    private static let minRttWindowMs: Int32 = 10_000
    private static let bwWindowSlots: Int = 8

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
    let mtu: Int
    let mss: Int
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
    private var minRtt: Int32 = 0
    private var minRttStamp: UInt32 = 0
    private var hasBwWindow = false
    private var bwWindowStart: UInt32 = 0
    private var bwWindowBytes: Int = 0
    private var bwSamples = [Double](repeating: 0.0, count: bwWindowSlots)
    private var bwSampleIdx = 0
    private var maxBwBytesPerMs: Double = 0.0
    private var inLossRecovery = false
    private var lossRecoveryUntilSn: UInt32 = 0
    private var rtoStreak = 0

    private(set) var pendingBytes: Int = 0
    private(set) var unsentBytes: Int = 0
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
        precondition((sessionP2PKcpHeaderBytes + 64...1400).contains(mtu), "Invalid KCP MTU")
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
        self.outBuf = [UInt8](repeating: 0, count: mtu)
        self.ssthresh = max(Self.threshInit, sndWnd / 2)
        let initCwnd = min(32, sndWnd)
        self.cwnd = initCwnd
        self.incr = Int(initCwnd) * (mtu - sessionP2PKcpHeaderBytes)
        self.rmtWnd = rcvWnd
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

    var needsBurstPacing: Bool {
        guard !isDeadLink, !sndQueue.isEmpty else { return false }
        return timeDiff32(sndNxt, sndUna &+ effectiveCwnd) < 0
    }

    private var effectiveCwnd: UInt32 {
        let base = min(sndWnd, rmtWnd)
        return noCongestionControl ? base : min(base, cwnd)
    }

    private func estimatedBdpSegments() -> UInt32 {
        guard maxBwBytesPerMs > 0.0, minRtt > 0 else { return 0 }
        let raw = ceil((maxBwBytesPerMs * Double(minRtt)) / Double(mss))
        return min(sndWnd, UInt32(max(0, Int(raw))))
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
            unsentBytes += extend
            offset += extend
        }
        while offset < data.endIndex {
            let size = min(mss, data.endIndex - offset)
            sndQueue.append(Data(data[offset..<(offset + size)]))
            pendingBytes += size
            unsentBytes += size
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
        let pendingBefore = pendingBytes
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
                        updateRtt(rtt, nowMs: nowMs)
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

        let newlyAckedBytes = max(0, pendingBefore - pendingBytes)
        if newlyAckedBytes > 0 {
            rtoStreak = 0
            if !hasBwWindow {
                hasBwWindow = true
                bwWindowStart = nowMs
            }
            bwWindowBytes += newlyAckedBytes
            let winDur = Int(timeDiff32(nowMs, bwWindowStart))
            let refRtt = minRtt > 0 ? Int(minRtt) : (rxSrtt > 0 ? Int(rxSrtt) : 20)
            let sampleTargetMs = max(16, refRtt)
            if winDur >= sampleTargetMs {
                let sampleBw = Double(bwWindowBytes) / Double(max(1, winDur))
                bwSamples[bwSampleIdx] = sampleBw
                bwSampleIdx = (bwSampleIdx + 1) % Self.bwWindowSlots
                var peak = 0.0
                for sample in bwSamples where sample > peak {
                    peak = sample
                }
                maxBwBytesPerMs = peak
                bwWindowStart = nowMs
                bwWindowBytes = 0
            }
        }

        if inLossRecovery && timeDiff32(sndUna, lossRecoveryUntilSn) >= 0 {
            inLossRecovery = false
        }

        let ackedSegments = timeDiff32(sndUna, prevUna)
        if !noCongestionControl && ackedSegments > 0 {
            if minRtt > 0 && rxSrtt > (minRtt * 5) / 4 + 4 && cwnd < ssthresh {
                ssthresh = max(Self.threshInit, cwnd)
            }
            let steps = min(Int(ackedSegments), Int(sndWnd))
            var step = 0
            while step < steps && cwnd < rmtWnd {
                if cwnd < ssthresh {
                    cwnd += 1
                    incr += mss
                } else {
                    if incr < mss { incr = mss }
                    incr += (mss * mss) / incr + (mss / 8)
                    if Int(cwnd + 1) * mss <= incr {
                        cwnd = UInt32((incr + mss - 1) / mss)
                    }
                }
                if cwnd > rmtWnd {
                    cwnd = rmtWnd
                    incr = Int(rmtWnd) * mss
                    break
                }
                step += 1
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
            if outLen + total > mtu {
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

        let cwndEff = effectiveCwnd
        let burstCap: Int
        if noCongestionControl {
            burstCap = Int(sndWnd)
        } else if maxBwBytesPerMs > 0.0 {
            let scaled = Int(ceil((maxBwBytesPerMs * 1.35 * 2.5) / Double(mss)))
            burstCap = min(Self.maxBurstSegments, max(Self.minBurstSegments, scaled))
        } else {
            burstCap = Self.initialBurstSegments
        }
        var promoted = 0
        while !sndQueue.isEmpty && timeDiff32(sndNxt, sndUna &+ cwndEff) < 0 && promoted < burstCap {
            let data = sndQueue.removeFirst()
            unsentBytes = max(0, unsentBytes - data.count)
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
            promoted += 1
        }

        let resentThreshold = fastResend > 0 ? fastResend : Int.max
        let inflight = max(0, Int(timeDiff32(sndNxt, sndUna)))
        let reorderGraceMs: Int32
        if !noCongestionControl && inflight > 8 && rxSrtt > 0 {
            reorderGraceMs = min(16, max(5, max(rxRttval, rxSrtt >> 2)))
        } else {
            reorderGraceMs = 0
        }
        let wideGapThreshold = max(resentThreshold, min(48, inflight >> 1))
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
                let step = max(intervalMs, max(sndBuf[idx].rto / 2, rxRto / 2))
                sndBuf[idx].rto = min(Self.maxRtoMs, sndBuf[idx].rto + step)
                sndBuf[idx].resendts = nowMs &+ sndBuf[idx].rto
                timedOut = true
            } else if sndBuf[idx].fastack >= resentThreshold &&
                sndBuf[idx].xmit <= Self.fastackLimit &&
                (reorderGraceMs == 0 ||
                    sndBuf[idx].fastack >= wideGapThreshold ||
                    timeDiff32(nowMs, sndBuf[idx].ts) >= rxSrtt + reorderGraceMs) {
                needsSend = true
                sndBuf[idx].xmit += 1
                sndBuf[idx].fastack = 0
                retransmitCount += 1
                sndBuf[idx].rto = rxRto
                let srttU = UInt32(max(1, rxSrtt))
                let rtoMargin = max(sndBuf[idx].rto, srttU + max(20, srttU >> 1))
                sndBuf[idx].resendts = nowMs &+ rtoMargin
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
            if timedOut {
                rtoStreak += 1
                if rtoStreak >= 2 {
                    for k in 0..<Self.bwWindowSlots {
                        bwSamples[k] *= 0.5
                    }
                    maxBwBytesPerMs *= 0.5
                    ssthresh = max(Self.threshMin, max(floor, cwndEff / 2))
                    cwnd = min(sndWnd, max(floor, ssthresh))
                    incr = Int(cwnd) * mss
                    inLossRecovery = true
                    lossRecoveryUntilSn = sndNxt
                } else if !inLossRecovery {
                    inLossRecovery = true
                    lossRecoveryUntilSn = sndNxt
                    let rtoBdpFloor = (estimatedBdpSegments() * 7) / 10
                    ssthresh = max(Self.threshMin, max(floor, max(rtoBdpFloor, cwndEff / 2)))
                    cwnd = min(sndWnd, max(floor, ssthresh))
                    incr = Int(cwnd) * mss
                }
            } else if fastRetransmitted && !inLossRecovery {
                inLossRecovery = true
                lossRecoveryUntilSn = sndNxt
                let bdpFloor = (estimatedBdpSegments() * 85) / 100
                let inflightU = UInt32(max(0, inflight))
                let target = max(floor, max(bdpFloor, (inflightU * 3) / 4))
                ssthresh = max(Self.threshMin, target)
                cwnd = min(sndWnd, max(floor, ssthresh + UInt32(fastResend)))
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

    private func updateRtt(_ rtt: Int32, nowMs: UInt32) {
        if minRtt == 0 || rtt <= minRtt || timeDiff32(nowMs, minRttStamp) > Self.minRttWindowMs {
            minRtt = max(1, rtt)
            minRttStamp = nowMs
        }
        if rxSrtt == 0 {
            rxSrtt = rtt
            rxRttval = rtt / 2
        } else {
            let delta = abs(rtt - rxSrtt)
            rxRttval = (3 * rxRttval + delta) / 4
            rxSrtt = max(1, (7 * rxSrtt + rtt) / 8)
        }
        let rto = UInt32(max(1, rxSrtt)) + max(intervalMs * 2, UInt32(max(0, 4 * rxRttval)))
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

enum SessionP2PStallAction: Equatable {
    case none
    case failActiveStall
}

/// Tracks KCP `sndUna` uplink ACK forward-progress at the locked `1200 B` baseline MTU,
/// mirroring Host `SessionP2pManager` so asymmetric uplink stalls fail over cleanly to Relay
/// even while Host is streaming inbound packets.
final class SessionP2POutboundStallTracker {
    private(set) var outboundStallSinceNs: UInt64?
    private(set) var trackedSndUna: UInt32 = 0

    func reset() {
        outboundStallSinceNs = nil
        trackedSndUna = 0
    }

    func noteInboundProgress(
        pendingBytes: Int,
        sndUna: UInt32,
        nowNs: UInt64
    ) {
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
        nowNs: UInt64
    ) -> SessionP2PStallAction {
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
        return .none
    }
}

/// Off-`@MainActor` KCP packet processor and pacing timer so inbound UDP bursts receive immediate
/// background ACKs without waiting on SwiftUI main-thread rendering or JSON decoding.
private final class SessionP2PKcpEngine: @unchecked Sendable {
    private struct OutboundItem {
        let wire: Data
        let cost: Int
        let isBulk: Bool
    }

    private let lock = NSLock()
    private let lowWaterBytes: Int
    private let sendDatagram: (Data) -> Void
    private let onInboundWake: () -> Void
    private let onFailure: (String) -> Void
    private let timerQueue = DispatchQueue(label: "com.orbising.orbis.session-p2p-kcp", qos: .userInteractive)

    private var kcp: SessionP2PKcp!
    private let frameDecoder = SessionP2PFrameDecoder()
    private let stallTracker = SessionP2POutboundStallTracker()
    private var outboundQueue: [OutboundItem] = []
    private var queuedBytes: Int = 0
    private var inboundFramesQueue: [String] = []
    private var inboundWakeScheduled = false
    private var emittedBuffer: [Data] = []
    private var timer: DispatchSourceTimer?
    private var timerIntervalMs: Int = 0
    private var closed = false

    init(
        conv: UInt32,
        lowWaterBytes: Int,
        sendDatagram: @escaping (Data) -> Void,
        onInboundWake: @escaping () -> Void,
        onFailure: @escaping (String) -> Void
    ) {
        self.lowWaterBytes = lowWaterBytes
        self.sendDatagram = sendDatagram
        self.onInboundWake = onInboundWake
        self.onFailure = onFailure
        self.kcp = SessionP2PKcp(
            conv: conv,
            sndWnd: sessionP2PKcpWindow,
            rcvWnd: sessionP2PKcpWindow
        ) { [weak self] compound in
            self?.emittedBuffer.append(compound)
        }
    }

    private static func monoMs32() -> UInt32 {
        UInt32(truncatingIfNeeded: DispatchTime.now().uptimeNanoseconds / 1_000_000)
    }

    func totalBacklogBytes() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return closed ? 0 : queuedBytes + kcp.pendingBytes
    }

    func enqueueOutbound(frames: [String], isBulk: Bool, maxQueuedBytes: Int) -> String? {
        let prepared: [OutboundItem] = frames.map { text in
            OutboundItem(
                wire: encodeSessionP2PLengthPrefixedFrame(text),
                cost: text.utf8.count,
                isBulk: isBulk
            )
        }
        let totalCost = prepared.reduce(0) { $0 + $1.cost }

        var emitted: [Data] = []
        var failureReason: String?

        lock.lock()
        if !closed {
            if queuedBytes + kcp.pendingBytes + totalCost > maxQueuedBytes {
                failureReason = "queue_overflow"
                cancelTimerLocked()
            } else {
                outboundQueue.append(contentsOf: prepared)
                queuedBytes += totalCost
                let fed = drainOutboundLocked()
                if fed {
                    kcp.flush(nowMs: Self.monoMs32())
                    if kcp.isDeadLink {
                        failureReason = "kcp_dead_link"
                        cancelTimerLocked()
                    }
                }
                if failureReason == nil {
                    syncTimerLocked()
                }
                emitted = takeEmittedLocked()
            }
        }
        lock.unlock()

        for pkt in emitted {
            sendDatagram(pkt)
        }
        return failureReason
    }

    func takeInboundFrames() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        inboundWakeScheduled = false
        guard !closed, !inboundFramesQueue.isEmpty else { return [] }
        let batch = inboundFramesQueue
        inboundFramesQueue.removeAll(keepingCapacity: true)
        return batch
    }

    func handleInbound(_ compound: Data) {
        var emitted: [Data] = []
        var shouldWakeInbound = false
        var failureReason: String?

        lock.lock()
        if !closed {
            let nowMs = Self.monoMs32()
            if kcp.input(compound, nowMs: nowMs) {
                stallTracker.noteInboundProgress(
                    pendingBytes: kcp.pendingBytes + queuedBytes,
                    sndUna: kcp.sndUna,
                    nowNs: DispatchTime.now().uptimeNanoseconds
                )
                var decodedFrames: [String] = []
                do {
                    if let ordered = kcp.recv() {
                        decodedFrames = try frameDecoder.push(ordered)
                    }
                } catch {
                    failureReason = "corrupt_stream"
                    cancelTimerLocked()
                }

                if failureReason == nil {
                    if !decodedFrames.isEmpty {
                        inboundFramesQueue.append(contentsOf: decodedFrames)
                        if !inboundWakeScheduled {
                            inboundWakeScheduled = true
                            shouldWakeInbound = true
                        }
                    }
                    _ = drainOutboundLocked()
                    kcp.flush(nowMs: nowMs)
                    if kcp.isDeadLink {
                        failureReason = "kcp_dead_link"
                        cancelTimerLocked()
                    } else {
                        syncTimerLocked()
                    }
                }
                emitted = takeEmittedLocked()
            }
        }
        lock.unlock()

        for pkt in emitted {
            sendDatagram(pkt)
        }
        if let failureReason {
            onFailure(failureReason)
        } else if shouldWakeInbound {
            onInboundWake()
        }
    }

    func stop() {
        lock.lock()
        closed = true
        cancelTimerLocked()
        stallTracker.reset()
        outboundQueue.removeAll()
        queuedBytes = 0
        inboundFramesQueue.removeAll()
        inboundWakeScheduled = false
        emittedBuffer.removeAll()
        lock.unlock()
    }

    private func takeEmittedLocked() -> [Data] {
        guard !emittedBuffer.isEmpty else { return [] }
        let copy = emittedBuffer
        emittedBuffer.removeAll(keepingCapacity: true)
        return copy
    }

    /// Always drains non-bulk (`ctl` / `hs` / `ping`) immediately; gates `bulk` on `kcp.unsentBytes <= lowWaterBytes`.
    private func drainOutboundLocked() -> Bool {
        guard !closed else { return false }
        var fed = false
        while let ctlIdx = outboundQueue.firstIndex(where: { !$0.isBulk }) {
            let item = outboundQueue.remove(at: ctlIdx)
            queuedBytes -= item.cost
            kcp.send(item.wire)
            fed = true
        }
        while !outboundQueue.isEmpty && kcp.unsentBytes <= lowWaterBytes {
            let item = outboundQueue.removeFirst()
            queuedBytes -= item.cost
            kcp.send(item.wire)
            fed = true
        }
        return fed
    }

    private func cancelTimerLocked() {
        if let existing = timer {
            existing.setEventHandler {}
            existing.cancel()
            timer = nil
            timerIntervalMs = 0
        }
    }

    private func syncTimerLocked() {
        guard !closed, kcp.hasPendingWork || !outboundQueue.isEmpty else {
            cancelTimerLocked()
            return
        }
        let desiredMs = kcp.needsBurstPacing ? sessionP2PPaceIntervalMs : Int(kcp.intervalMs)
        if timer != nil && timerIntervalMs == desiredMs {
            return
        }
        cancelTimerLocked()
        timerIntervalMs = desiredMs
        let src = DispatchSource.makeTimerSource(queue: timerQueue)
        src.schedule(deadline: .now() + .milliseconds(desiredMs), repeating: .milliseconds(desiredMs))
        src.setEventHandler { [weak self] in
            self?.handleTimerTick()
        }
        timer = src
        src.resume()
    }

    private func handleTimerTick() {
        var emitted: [Data] = []
        var failureReason: String?

        lock.lock()
        if !closed {
            _ = drainOutboundLocked()
            let nowNs = DispatchTime.now().uptimeNanoseconds
            if stallTracker.evaluate(
                pendingBytes: kcp.pendingBytes + queuedBytes,
                sndUna: kcp.sndUna,
                nowNs: nowNs
            ) == .failActiveStall {
                failureReason = "timeout"
                cancelTimerLocked()
            } else {
                kcp.flush(nowMs: Self.monoMs32())
                if kcp.isDeadLink {
                    failureReason = "kcp_dead_link"
                    cancelTimerLocked()
                } else {
                    syncTimerLocked()
                }
            }
            emitted = takeEmittedLocked()
        }
        lock.unlock()

        for pkt in emitted {
            sendDatagram(pkt)
        }
        if let failureReason {
            onFailure(failureReason)
        }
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
    var hasRemoteOffer: Bool { currentOffer != nil && !closed }
    private(set) var allowsExternalImports = false
    private(set) var filePreviewFeatures: Set<String> = []
    private(set) var hadEstablishedSession = false

    private let hostId: String
    private let deviceId: String
    private let root: Data
    private let relayUrl: String?
    // Only a confirmed ready may revoke the current UDP offer; nil disables relay JSON only.
    var relayHostSupportsP2PV2: Bool? {
        didSet { if let relayHostSupportsP2PV2 { udpClient.setHostAllowsV2(relayHostSupportsP2PV2) } }
    }
    private let udpClient = RemoteDesktopUdpClient()
    private let outboundEncoding = OutboundEncodingQueue()

    private var outboundGeneration = UUID()
    private var decoder = InboundFrameDecoder()
    private var handshake: DeviceHandshake?
    private var channel: E2EChannel?
    private var kcpEngine: SessionP2PKcpEngine?
    private var currentOffer: RemoteDesktopUdpOffer?
    private var closed = false
    private var openSignalingSent = false
    private var pendingPreOpenCandidates: (candidates: [RemoteDesktopUdpCandidate], natKind: String, portDelta: Int?)?
    private var handshakeStarted = false
    private var pendingInboundFrames: [String] = []
    private var drainingInbound = false
    private var openTimeoutTask: Task<Void, Never>?

    init(hostId: String, deviceId: String, root: Data, relayUrl: String?, hostSupportsP2PV2: Bool? = nil) {
        self.relayHostSupportsP2PV2 = hostSupportsP2PV2
        self.hostId = hostId
        self.deviceId = deviceId
        self.root = root
        self.relayUrl = relayUrl

        udpClient.livenessTimeoutNs = 3_600_000_000
        udpClient.setHostAllowsV2(hostSupportsP2PV2 != false)
        udpClient.steadyKeepaliveTickInterval = 5
        udpClient.relayUrlProvider = { [relayUrl] in relayUrl }
        udpClient.onLocalCandidatesRefreshed = { [weak self] candidates, natKind, portDelta, generation in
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
                if self.relayHostSupportsP2PV2 == true {
                    msg["candidateGeneration"] = generation
                    msg["supportsExplicitNomination"] = true
                }
                if natKind != "unknown" { msg["natKind"] = natKind }
                if let portDelta { msg["portDelta"] = portDelta }
                self.sendRelaySignaling?(msg)
            }
        }
        udpClient.onActiveChanged = { [weak self] active in
            Task { @MainActor [weak self] in
                self?.handleUdpActiveChanged(active)
            }
        }
        udpClient.onKcpPacket = { [weak self] packet in
            // Process KCP input and emit ACKs immediately on the UDP background queue!
            self?.deliverInboundKcpOffMain(packet)
        }
    }

    nonisolated private func deliverInboundKcpOffMain(_ packet: Data) {
        // Retrieve engine reference safely on MainActor only once? No: store atomic/locked reference!
        activeEngineBox.get()?.handleInbound(packet)
    }

    private final class EngineBox: @unchecked Sendable {
        private let lock = NSLock()
        private var engine: SessionP2PKcpEngine?
        func set(_ value: SessionP2PKcpEngine?) {
            lock.lock()
            engine = value
            lock.unlock()
        }
        func get() -> SessionP2PKcpEngine? {
            lock.lock()
            defer { lock.unlock() }
            return engine
        }
    }
    private let activeEngineBox = EngineBox()

    func start() {
        guard !closed else { return }
        openTimeoutTask?.cancel()
        openTimeoutTask = Task { @MainActor [weak self] in
            do { try await Task.sleep(nanoseconds: 9_600_000_000) } catch { return }
            guard let self, !self.closed, self.channel == nil else { return }
            self.close(sendCloseNotice: true, reason: "timeout")
        }
        udpClient.prepareInitialCandidates(maxWaitMs: 140) { [weak self] candidates, natKind, portDelta in
            Task { @MainActor [weak self] in
                guard let self, !self.closed else { return }
                let latest = self.pendingPreOpenCandidates
                self.pendingPreOpenCandidates = nil
                self.openSignalingSent = true
                let finalCandidates = rankRemoteDesktopUdpCandidates(
                    candidates + (latest?.candidates ?? []),
                    allowLoopback: true,
                    maxCount: 16
                )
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
                if self.relayHostSupportsP2PV2 == true {
                    openMsg["candidateGeneration"] = 1 // First bind; path monitoring starts on the offer.
                    openMsg["supportsExplicitNomination"] = true
                }
                if finalNatKind != "unknown" { openMsg["natKind"] = finalNatKind }
                if let finalPortDelta { openMsg["portDelta"] = finalPortDelta }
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
        let offer = RemoteDesktopUdpOffer(
            sessionKey: sessionKey,
            token: token,
            candidates: candidates,
            natKind: natKind,
            portDelta: portDelta,
            supportsDirectControl: true,
            candidateGeneration: (message["candidateGeneration"] as? NSNumber)?.intValue,
            supportsExplicitNomination: message["supportsExplicitNomination"] as? Bool == true
        )
        currentOffer = offer
        if kcpEngine == nil {
            let client = udpClient
            let engine = SessionP2PKcpEngine(
                conv: UInt32(convNum),
                lowWaterBytes: Self.lowWaterBytes,
                sendDatagram: { compound in
                    client.sendKcpDatagram(compound)
                },
                onInboundWake: { [weak self] in
                    Task { @MainActor [weak self] in
                        self?.pullAndDrainInboundFrames()
                    }
                },
                onFailure: { [weak self] reason in
                    Task { @MainActor [weak self] in
                        self?.close(sendCloseNotice: true, reason: reason)
                    }
                }
            )
            kcpEngine = engine
            activeEngineBox.set(engine)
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
        let updated = RemoteDesktopUdpOffer(
            sessionKey: base.sessionKey, token: base.token, candidates: candidates,
            natKind: message["natKind"] as? String,
            portDelta: (message["portDelta"] as? NSNumber)?.intValue,
            supportsDirectControl: true,
            candidateGeneration: (message["candidateGeneration"] as? NSNumber)?.intValue,
            supportsExplicitNomination: base.supportsExplicitNomination
        )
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
        activeEngineBox.set(nil)
        kcpEngine?.stop()
        kcpEngine = nil
        udpClient.stop()
        channel = nil
        handshake = nil
        currentOffer = nil
        allowsExternalImports = false
        filePreviewFeatures = []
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
        guard !closed, let kcpEngine else { return false }
        let totalBacklog = kcpEngine.totalBacklogBytes()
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
        guard !closed, let kcpEngine else { return }
        if let failureReason = kcpEngine.enqueueOutbound(
            frames: frames,
            isBulk: lane == "bulk",
            maxQueuedBytes: Self.maxQueuedBytes
        ) {
            close(sendCloseNotice: true, reason: failureReason)
        }
    }

    private func handleUdpActiveChanged(_ active: Bool) {
        guard !closed else { return }
        if !active {
            close(sendCloseNotice: true, reason: "udp_inactive")
            return
        }
        guard !handshakeStarted, kcpEngine != nil else { return }
        handshakeStarted = true
        let hs = DeviceHandshake(pskRoot: root)
        handshake = hs
        do {
            try sendHandshake(hs.hs1())
        } catch {
            close(sendCloseNotice: true, reason: "hs1_failed")
        }
    }

    private func pullAndDrainInboundFrames() {
        guard !closed, let kcpEngine else { return }
        let batch = kcpEngine.takeInboundFrames()
        if !batch.isEmpty {
            pendingInboundFrames.append(contentsOf: batch)
        }
        drainInboundFrames()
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
}
