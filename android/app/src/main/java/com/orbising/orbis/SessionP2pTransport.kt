package com.orbising.orbis

import java.io.ByteArrayOutputStream
import java.net.DatagramSocket
import java.net.InetAddress
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

internal const val SESSION_P2P_ID_PREFIX = "orbis-p2p:"
internal const val SESSION_P2P_MAX_FRAME_BYTES = 4 * 1024 * 1024
internal const val SESSION_P2P_KCP_HEADER_BYTES = 24
internal const val SESSION_P2P_KCP_DEFAULT_MTU = 1164
internal const val SESSION_P2P_KCP_DEFAULT_MSS = SESSION_P2P_KCP_DEFAULT_MTU - SESSION_P2P_KCP_HEADER_BYTES // 1140
internal const val SESSION_P2P_KCP_CMD_PUSH = 81
internal const val SESSION_P2P_KCP_CMD_ACK = 82
internal const val SESSION_P2P_KCP_CMD_WASK = 83
internal const val SESSION_P2P_KCP_CMD_WINS = 84
internal const val SESSION_P2P_KCP_WND = 1024
internal const val SESSION_P2P_PACE_INTERVAL_MS = 2L

private const val KCP_ASK_SEND = 1
private const val KCP_ASK_TELL = 2
private const val KCP_PROBE_INIT_MS = 7_000
private const val KCP_PROBE_LIMIT_MS = 120_000
private const val KCP_MIN_RTO_MS = 30
private const val KCP_INITIAL_RTO_MS = 120
private const val KCP_MAX_RTO_MS = 2_000
private const val KCP_FASTACK_LIMIT = 5
private const val KCP_THRESH_INIT = 16
private const val KCP_THRESH_MIN = 8
private const val KCP_CWND_FLOOR = 16
private const val KCP_MIN_BURST_SEGMENTS = 12
private const val KCP_INITIAL_BURST_SEGMENTS = 32
private const val KCP_MAX_BURST_SEGMENTS = 64
private const val KCP_MIN_RTT_WINDOW_MS = 10_000
private const val KCP_BW_WINDOW_SLOTS = 8

private fun timeDiff32(later: Int, earlier: Int): Int = later - earlier

/**
 * Pure Sans-I/O implementation of the standard 24-byte Little-Endian `skywind3000/kcp` stream protocol
 * (`stream = true`, `nodelay = 1`, `nc = 0` AIMD congestion control, segment coalescing),
 * byte-for-byte wire-compatible with `@orbis/protocol` `KcpSession` and iOS `SessionP2PKcp`.
 */
internal class SessionP2pKcp(
    val conv: Int,
    val mtu: Int = SESSION_P2P_KCP_DEFAULT_MTU,
    val sndWnd: Int = 256,
    val rcvWnd: Int = 256,
    val intervalMs: Int = 10,
    val fastResend: Int = 2,
    val deadLink: Int = 20,
    val noCongestionControl: Boolean = false,
    private val onOutput: (ByteArray) -> Unit,
) {
    private class SendSegment(
        val sn: Int,
        var ts: Int,
        var rto: Int,
        var resendts: Int,
        var fastack: Int = 0,
        var xmit: Int = 0,
        val data: ByteArray,
    )

    private class RecvSegment(
        val sn: Int,
        val data: ByteArray,
    )

    private data class AckEntry(val sn: Int, val ts: Int)

    init {
        require(conv != 0) { "KCP conv must be non-zero" }
        require(mtu in (SESSION_P2P_KCP_HEADER_BYTES + 64)..1400) { "Invalid KCP MTU: $mtu" }
    }

    val mss: Int = mtu - SESSION_P2P_KCP_HEADER_BYTES
    private val sndQueue = ArrayDeque<ByteArray>()
    private val sndBuf = ArrayList<SendSegment>()
    private val rcvBuf = ArrayList<RecvSegment>()
    private val rcvQueue = ArrayDeque<ByteArray>()
    private val ackList = ArrayDeque<AckEntry>()
    private val outBuf = ByteArray(mtu)

    var sndUna: Int = 0
        private set
    private var sndNxt = 0
    private var rcvNxt = 0
    private var ssthresh = max(KCP_THRESH_INIT, sndWnd / 2)
    private var rxRttval = 0
    private var rxSrtt = 0
    private var rxRto = KCP_INITIAL_RTO_MS
    private var cwnd = min(32, sndWnd)
    private var incr = cwnd * mss
    private var rmtWnd = rcvWnd
    private var probe = 0
    private var tsProbe = 0
    private var probeWait = 0
    private var minRtt = 0
    private var minRttStamp = 0
    private var hasBwWindow = false
    private var bwWindowStart = 0
    private var bwWindowBytes = 0
    private val bwSamples = DoubleArray(KCP_BW_WINDOW_SLOTS)
    private var bwSampleIdx = 0
    private var maxBwBytesPerMs = 0.0
    private var inLossRecovery = false
    private var lossRecoveryUntilSn = 0
    private var rtoStreak = 0

    var pendingBytes: Int = 0
        private set
    var unsentBytes: Int = 0
        private set
    var readableBytes: Int = 0
        private set
    var isDeadLink: Boolean = false
        private set
    var retransmitCount: Int = 0
        private set

    val srttMs: Int get() = rxSrtt

    fun hasPendingWork(): Boolean =
        !isDeadLink && (
            sndQueue.isNotEmpty() ||
                sndBuf.isNotEmpty() ||
                ackList.isNotEmpty() ||
                probe != 0 ||
                rmtWnd == 0
            )

    fun needsBurstPacing(): Boolean {
        if (isDeadLink || sndQueue.isEmpty()) return false
        return timeDiff32(sndNxt, sndUna + effectiveCwnd()) < 0
    }

    private fun effectiveCwnd(): Int {
        val base = min(sndWnd, rmtWnd)
        return if (noCongestionControl) base else min(base, cwnd)
    }

    private fun estimatedBdpSegments(): Int {
        if (maxBwBytesPerMs <= 0.0 || minRtt <= 0) return 0
        return min(sndWnd, kotlin.math.ceil((maxBwBytesPerMs * minRtt) / mss.toDouble()).toInt())
    }

    fun send(data: ByteArray, nowMs: Long? = null) {
        if (data.isEmpty()) return
        var offset = 0
        val tail = sndQueue.lastOrNull()
        if (tail != null && tail.size < mss) {
            val capacity = mss - tail.size
            val extend = min(capacity, data.size)
            val merged = ByteArray(tail.size + extend)
            tail.copyInto(merged, 0)
            data.copyInto(merged, tail.size, 0, extend)
            sndQueue.removeLast()
            sndQueue.addLast(merged)
            pendingBytes += extend
            unsentBytes += extend
            offset += extend
        }
        while (offset < data.size) {
            val size = min(mss, data.size - offset)
            val slice = data.copyOfRange(offset, offset + size)
            sndQueue.addLast(slice)
            pendingBytes += size
            unsentBytes += size
            offset += size
        }
        if (nowMs != null) {
            flush(nowMs)
        }
    }

    fun recv(): ByteArray? {
        if (rcvQueue.isEmpty()) return null
        val out = ByteArray(readableBytes)
        var offset = 0
        while (rcvQueue.isNotEmpty()) {
            val chunk = rcvQueue.removeFirst()
            chunk.copyInto(out, offset)
            offset += chunk.size
        }
        readableBytes = 0
        promoteReceiveBuffer()
        return out
    }

    fun input(packet: ByteArray, nowMs: Long): Boolean {
        if (packet.size < SESSION_P2P_KCP_HEADER_BYTES) return false
        val buf = ByteBuffer.wrap(packet).order(ByteOrder.LITTLE_ENDIAN)
        val prevUna = sndUna
        val pendingBefore = pendingBytes
        var acceptedAny = false
        var offset = 0
        val now32 = (nowMs and 0xFFFFFFFFL).toInt()

        while (packet.size - offset >= SESSION_P2P_KCP_HEADER_BYTES) {
            val segConv = buf.getInt(offset)
            if (segConv != conv) return false
            val cmd = packet[offset + 4].toInt() and 0xFF
            val wnd = buf.getShort(offset + 6).toInt() and 0xFFFF
            val ts = buf.getInt(offset + 8)
            val sn = buf.getInt(offset + 12)
            val una = buf.getInt(offset + 16)
            val len = buf.getInt(offset + 20)
            offset += SESSION_P2P_KCP_HEADER_BYTES

            if (len < 0 || len > packet.size - offset) return false
            if (
                cmd != SESSION_P2P_KCP_CMD_PUSH &&
                cmd != SESSION_P2P_KCP_CMD_ACK &&
                cmd != SESSION_P2P_KCP_CMD_WASK &&
                cmd != SESSION_P2P_KCP_CMD_WINS
            ) {
                return false
            }

            acceptedAny = true
            rmtWnd = wnd
            parseUna(una)
            shrinkSendBuffer()

            when (cmd) {
                SESSION_P2P_KCP_CMD_ACK -> {
                    val rtt = timeDiff32(now32, ts)
                    if (rtt in 0 until 60_000) {
                        updateRtt(rtt, now32)
                    }
                    parseAck(sn)
                    parseFastAck(sn, ts)
                    shrinkSendBuffer()
                }
                SESSION_P2P_KCP_CMD_PUSH -> {
                    if (timeDiff32(sn, rcvNxt + rcvWnd) < 0) {
                        ackList.addLast(AckEntry(sn, ts))
                        if (timeDiff32(sn, rcvNxt) >= 0) {
                            val payload = if (len > 0) packet.copyOfRange(offset, offset + len) else ByteArray(0)
                            insertReceiveSegment(sn, payload)
                        }
                    }
                }
                SESSION_P2P_KCP_CMD_WASK -> {
                    probe = probe or KCP_ASK_TELL
                }
            }
            offset += len
        }

        val newlyAckedBytes = max(0, pendingBefore - pendingBytes)
        if (newlyAckedBytes > 0) {
            rtoStreak = 0
            if (!hasBwWindow) {
                hasBwWindow = true
                bwWindowStart = now32
            }
            bwWindowBytes += newlyAckedBytes
            val winDur = timeDiff32(now32, bwWindowStart)
            val sampleTargetMs = max(16, if (minRtt > 0) minRtt else if (rxSrtt > 0) rxSrtt else 20)
            if (winDur >= sampleTargetMs) {
                val sampleBw = bwWindowBytes.toDouble() / max(1, winDur).toDouble()
                bwSamples[bwSampleIdx] = sampleBw
                bwSampleIdx = (bwSampleIdx + 1) % KCP_BW_WINDOW_SLOTS
                var peak = 0.0
                for (sample in bwSamples) {
                    if (sample > peak) peak = sample
                }
                maxBwBytesPerMs = peak
                bwWindowStart = now32
                bwWindowBytes = 0
            }
        }

        if (inLossRecovery && timeDiff32(sndUna, lossRecoveryUntilSn) >= 0) {
            inLossRecovery = false
        }

        val ackedSegments = timeDiff32(sndUna, prevUna)
        if (!noCongestionControl && ackedSegments > 0) {
            if (minRtt > 0 && rxSrtt > (minRtt * 5) / 4 + 4 && cwnd < ssthresh) {
                ssthresh = max(KCP_THRESH_INIT, cwnd)
            }
            val steps = min(ackedSegments, sndWnd)
            var step = 0
            while (step < steps && cwnd < rmtWnd) {
                if (cwnd < ssthresh) {
                    cwnd += 1
                    incr += mss
                } else {
                    if (incr < mss) incr = mss
                    incr += (mss * mss) / incr + (mss / 8)
                    if ((cwnd + 1) * mss <= incr) {
                        cwnd = (incr + mss - 1) / mss
                    }
                }
                if (cwnd > rmtWnd) {
                    cwnd = rmtWnd
                    incr = rmtWnd * mss
                    break
                }
                step += 1
            }
        }
        return acceptedAny
    }

    fun flush(nowMs: Long) {
        val current = (nowMs and 0xFFFFFFFFL).toInt()
        var outLen = 0
        val wnd = unusedReceiveWindow()
        val outView = ByteBuffer.wrap(outBuf).order(ByteOrder.LITTLE_ENDIAN)

        fun flushOut() {
            if (outLen > 0) {
                val pkt = outBuf.copyOfRange(0, outLen)
                outLen = 0
                onOutput(pkt)
            }
        }

        fun emitSegment(cmd: Int, sn: Int, ts: Int, payload: ByteArray? = null) {
            val payloadLen = payload?.size ?: 0
            val total = SESSION_P2P_KCP_HEADER_BYTES + payloadLen
            if (outLen + total > mtu) {
                flushOut()
            }
            outView.putInt(outLen, conv)
            outBuf[outLen + 4] = cmd.toByte()
            outBuf[outLen + 5] = 0 // stream mode: frg = 0
            outView.putShort(outLen + 6, wnd.toShort())
            outView.putInt(outLen + 8, ts)
            outView.putInt(outLen + 12, sn)
            outView.putInt(outLen + 16, rcvNxt)
            outView.putInt(outLen + 20, payloadLen)
            if (payload != null && payloadLen > 0) {
                payload.copyInto(outBuf, outLen + SESSION_P2P_KCP_HEADER_BYTES)
            }
            outLen += total
        }

        while (ackList.isNotEmpty()) {
            val ack = ackList.removeFirst()
            emitSegment(SESSION_P2P_KCP_CMD_ACK, ack.sn, ack.ts)
        }

        if (rmtWnd == 0) {
            if (probeWait == 0) {
                probeWait = KCP_PROBE_INIT_MS
                tsProbe = current + probeWait
            } else if (timeDiff32(current, tsProbe) >= 0) {
                if (probeWait < KCP_PROBE_INIT_MS) probeWait = KCP_PROBE_INIT_MS
                probeWait = min(KCP_PROBE_LIMIT_MS, probeWait + probeWait / 2)
                tsProbe = current + probeWait
                probe = probe or KCP_ASK_SEND
            }
        } else {
            tsProbe = 0
            probeWait = 0
        }

        if ((probe and KCP_ASK_SEND) != 0) {
            emitSegment(SESSION_P2P_KCP_CMD_WASK, 0, current)
        }
        if ((probe and KCP_ASK_TELL) != 0) {
            emitSegment(SESSION_P2P_KCP_CMD_WINS, 0, current)
        }
        probe = 0

        val cwndEff = effectiveCwnd()
        val burstCap = when {
            noCongestionControl -> sndWnd
            maxBwBytesPerMs > 0.0 ->
                kotlin.math.ceil((maxBwBytesPerMs * 1.35 * 2.5) / mss.toDouble())
                    .toInt()
                    .coerceIn(KCP_MIN_BURST_SEGMENTS, KCP_MAX_BURST_SEGMENTS)
            else -> KCP_INITIAL_BURST_SEGMENTS
        }
        var promoted = 0
        while (sndQueue.isNotEmpty() && timeDiff32(sndNxt, sndUna + cwndEff) < 0 && promoted < burstCap) {
            val data = sndQueue.removeFirst()
            unsentBytes = max(0, unsentBytes - data.size)
            val sn = sndNxt
            sndNxt += 1
            sndBuf.add(
                SendSegment(
                    sn = sn,
                    ts = current,
                    rto = rxRto,
                    resendts = current,
                    data = data,
                ),
            )
            promoted += 1
        }

        val resentThreshold = if (fastResend > 0) fastResend else Int.MAX_VALUE
        val inflight = max(0, timeDiff32(sndNxt, sndUna))
        val reorderGraceMs =
            if (!noCongestionControl && inflight > 8 && rxSrtt > 0) {
                max(rxRttval, rxSrtt shr 2).coerceIn(5, 16)
            } else {
                0
            }
        val wideGapThreshold = max(resentThreshold, min(48, inflight shr 1))
        var fastRetransmitted = false
        var timedOut = false

        for (seg in sndBuf) {
            var needSend = false
            if (seg.xmit == 0) {
                needSend = true
                seg.xmit = 1
                seg.rto = rxRto
                seg.resendts = current + seg.rto
            } else if (timeDiff32(current, seg.resendts) >= 0) {
                needSend = true
                seg.xmit += 1
                retransmitCount += 1
                val step = max(seg.rto / 2, rxRto / 2)
                seg.rto = min(KCP_MAX_RTO_MS, seg.rto + max(10, step))
                seg.resendts = current + seg.rto
                timedOut = true
            } else if (
                seg.fastack >= resentThreshold &&
                seg.xmit <= KCP_FASTACK_LIMIT &&
                (reorderGraceMs == 0 || seg.fastack >= wideGapThreshold || timeDiff32(current, seg.ts) >= rxSrtt + reorderGraceMs)
            ) {
                needSend = true
                seg.xmit += 1
                retransmitCount += 1
                seg.fastack = 0
                val rtoMargin = max(seg.rto, rxSrtt + max(20, rxSrtt shr 1))
                seg.resendts = current + rtoMargin
                fastRetransmitted = true
            }

            if (needSend) {
                seg.ts = current
                emitSegment(SESSION_P2P_KCP_CMD_PUSH, seg.sn, seg.ts, seg.data)
                if (seg.xmit >= deadLink) {
                    isDeadLink = true
                }
            }
        }

        flushOut()

        if (!noCongestionControl) {
            val floor = min(sndWnd, KCP_CWND_FLOOR)
            if (timedOut) {
                rtoStreak += 1
                if (rtoStreak >= 2) {
                    for (k in 0 until KCP_BW_WINDOW_SLOTS) {
                        bwSamples[k] *= 0.5
                    }
                    maxBwBytesPerMs *= 0.5
                    ssthresh = max(KCP_THRESH_MIN, max(floor, cwndEff / 2))
                    cwnd = min(sndWnd, max(floor, ssthresh))
                    incr = cwnd * mss
                    inLossRecovery = true
                    lossRecoveryUntilSn = sndNxt
                } else if (!inLossRecovery) {
                    inLossRecovery = true
                    lossRecoveryUntilSn = sndNxt
                    val rtoBdpFloor = (estimatedBdpSegments() * 7) / 10
                    ssthresh = max(KCP_THRESH_MIN, max(floor, max(rtoBdpFloor, cwndEff / 2)))
                    cwnd = min(sndWnd, max(floor, ssthresh))
                    incr = cwnd * mss
                }
            } else if (fastRetransmitted && !inLossRecovery) {
                inLossRecovery = true
                lossRecoveryUntilSn = sndNxt
                val bdpFloor = (estimatedBdpSegments() * 85) / 100
                val target = max(floor, max(bdpFloor, (inflight * 3) / 4))
                ssthresh = max(KCP_THRESH_MIN, target)
                cwnd = min(sndWnd, max(floor, ssthresh + fastResend))
                incr = cwnd * mss
            }
            if (cwnd < floor) {
                cwnd = floor
                incr = cwnd * mss
            }
        }
    }

    private fun unusedReceiveWindow(): Int =
        if (rcvQueue.size < rcvWnd) min(0xFFFF, rcvWnd - rcvQueue.size) else 0

    private fun updateRtt(rtt: Int, now32: Int) {
        if (minRtt == 0 || rtt <= minRtt || timeDiff32(now32, minRttStamp) > KCP_MIN_RTT_WINDOW_MS) {
            minRtt = max(1, rtt)
            minRttStamp = now32
        }
        if (rxSrtt == 0) {
            rxSrtt = rtt
            rxRttval = rtt / 2
        } else {
            val delta = abs(rtt - rxSrtt)
            rxRttval = (3 * rxRttval + delta) / 4
            rxSrtt = max(1, (7 * rxSrtt + rtt) / 8)
        }
        val rto = rxSrtt + max(intervalMs * 2, 4 * rxRttval)
        rxRto = rto.coerceIn(KCP_MIN_RTO_MS, KCP_MAX_RTO_MS)
    }

    private fun shrinkSendBuffer() {
        sndUna = if (sndBuf.isNotEmpty()) sndBuf[0].sn else sndNxt
    }

    private fun parseAck(sn: Int) {
        if (timeDiff32(sn, sndUna) < 0 || timeDiff32(sn, sndNxt) >= 0) return
        val iter = sndBuf.iterator()
        while (iter.hasNext()) {
            val seg = iter.next()
            if (sn == seg.sn) {
                pendingBytes = max(0, pendingBytes - seg.data.size)
                iter.remove()
                break
            }
            if (timeDiff32(sn, seg.sn) < 0) break
        }
    }

    private fun parseFastAck(sn: Int, ts: Int) {
        if (timeDiff32(sn, sndUna) < 0 || timeDiff32(sn, sndNxt) >= 0) return
        for (seg in sndBuf) {
            if (timeDiff32(sn, seg.sn) <= 0) break
            if (timeDiff32(ts, seg.ts) >= 0) {
                seg.fastack += 1
            }
        }
    }

    private fun parseUna(una: Int) {
        while (sndBuf.isNotEmpty()) {
            val seg = sndBuf[0]
            if (timeDiff32(una, seg.sn) > 0) {
                pendingBytes = max(0, pendingBytes - seg.data.size)
                sndBuf.removeAt(0)
            } else {
                break
            }
        }
    }

    private fun insertReceiveSegment(sn: Int, data: ByteArray) {
        var insertIdx = rcvBuf.size
        for (i in rcvBuf.indices.reversed()) {
            val existing = rcvBuf[i]
            if (existing.sn == sn) return
            if (timeDiff32(sn, existing.sn) > 0) {
                insertIdx = i + 1
                break
            }
            insertIdx = i
        }
        rcvBuf.add(insertIdx, RecvSegment(sn, data))
        promoteReceiveBuffer()
    }

    private fun promoteReceiveBuffer() {
        while (rcvBuf.isNotEmpty() && rcvQueue.size < rcvWnd) {
            val head = rcvBuf[0]
            if (head.sn != rcvNxt) break
            rcvBuf.removeAt(0)
            if (head.data.isNotEmpty()) {
                rcvQueue.addLast(head.data)
                readableBytes += head.data.size
            }
            rcvNxt += 1
        }
    }
}

internal fun encodeSessionP2pLengthPrefixedFrame(frameText: String): ByteArray {
    val utf8 = frameText.toByteArray(Charsets.UTF_8)
    require(utf8.size in 2..SESSION_P2P_MAX_FRAME_BYTES) {
        "Invalid P2P session frame byte length: ${utf8.size}"
    }
    val out = ByteArray(4 + utf8.size)
    ByteBuffer.wrap(out).order(ByteOrder.BIG_ENDIAN).putInt(0, utf8.size)
    utf8.copyInto(out, 4)
    return out
}

internal class SessionP2pFrameDecoder(
    private val maxFrameBytes: Int = SESSION_P2P_MAX_FRAME_BYTES,
) {
    private var buffer = ByteArray(0)

    fun reset() {
        buffer = ByteArray(0)
    }

    fun push(chunk: ByteArray): List<String> {
        if (chunk.isEmpty()) return emptyList()
        if (buffer.isEmpty()) {
            buffer = chunk.copyOf()
        } else {
            val merged = ByteArray(buffer.size + chunk.size)
            buffer.copyInto(merged, 0)
            chunk.copyInto(merged, buffer.size)
            buffer = merged
        }
        val frames = ArrayList<String>()
        var offset = 0
        while (buffer.size - offset >= 4) {
            val frameLen = ByteBuffer.wrap(buffer, offset, 4).order(ByteOrder.BIG_ENDIAN).int
            if (frameLen < 2 || frameLen > maxFrameBytes) {
                buffer = ByteArray(0)
                error("Corrupt P2P frame length header: $frameLen")
            }
            if (buffer.size - offset < 4 + frameLen) {
                break
            }
            frames.add(String(buffer, offset + 4, frameLen, Charsets.UTF_8))
            offset += 4 + frameLen
        }
        if (offset > 0) {
            buffer = if (offset == buffer.size) ByteArray(0) else buffer.copyOfRange(offset, buffer.size)
        }
        return frames
    }
}

private fun encodeP2pCandidatesArray(candidates: List<RemoteDesktopUdpCandidate>): JsonArray =
    buildJsonArray {
        for (c in candidates.take(16)) {
            add(
                buildJsonObject {
                    put("address", c.address)
                    put("port", c.port)
                    put("family", c.family)
                },
            )
        }
    }

internal fun normalizeSessionP2pWireCloseReason(reason: String): String =
    when (reason) {
        "background", "lan_ready", "disconnect", "replaced", "timeout" -> reason
        else -> "timeout"
    }

private fun decodeP2pCandidatesArray(arr: JsonArray?): List<RemoteDesktopUdpCandidate> {
    if (arr == null) return emptyList()
    return arr.mapNotNull { elem ->
        val obj = elem as? JsonObject ?: return@mapNotNull null
        val addr = obj["address"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
        val port = obj["port"]?.jsonPrimitive?.intOrNull ?: return@mapNotNull null
        val family = obj["family"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        if (addr.isEmpty() || port !in 1..65535 || (family != "ipv4" && family != "ipv6")) null
        else RemoteDesktopUdpCandidate(addr, port, family)
    }
}

internal const val SESSION_P2P_ACTIVE_STALL_MS = 2_400L

internal enum class SessionP2pStallAction {
    NONE,
    FAIL_ACTIVE_STALL,
}

/**
 * Tracks KCP `sndUna` uplink ACK forward-progress at the locked `1200 B` baseline MTU,
 * mirroring Host `SessionP2pManager` so asymmetric uplink stalls fail over cleanly to Relay
 * even while Host is still streaming inbound packets.
 */
internal class SessionP2pOutboundStallTracker {
    var outboundStallSinceMs: Long? = null
        private set
    var trackedSndUna: Int = 0
        private set

    fun reset() {
        outboundStallSinceMs = null
        trackedSndUna = 0
    }

    fun noteInboundProgress(
        pendingBytes: Int,
        sndUna: Int,
        nowMs: Long,
    ) {
        if (pendingBytes <= 0) {
            outboundStallSinceMs = null
            trackedSndUna = sndUna
        } else if (outboundStallSinceMs == null || sndUna != trackedSndUna) {
            trackedSndUna = sndUna
            outboundStallSinceMs = nowMs
        }
    }

    fun evaluate(
        pendingBytes: Int,
        sndUna: Int,
        nowMs: Long,
    ): SessionP2pStallAction {
        if (pendingBytes <= 0) {
            outboundStallSinceMs = null
            trackedSndUna = sndUna
            return SessionP2pStallAction.NONE
        }

        val stallSince = outboundStallSinceMs
        if (stallSince == null || sndUna != trackedSndUna) {
            trackedSndUna = sndUna
            outboundStallSinceMs = nowMs
            return SessionP2pStallAction.NONE
        }

        if (nowMs - stallSince >= SESSION_P2P_ACTIVE_STALL_MS) {
            return SessionP2pStallAction.FAIL_ACTIVE_STALL
        }
        return SessionP2pStallAction.NONE
    }
}

/**
 * Foreground-on-demand Session P2P Direct Transport (`ORBU` AES-256-GCM `kind=8` + `SessionP2pKcp`, ADR-0122).
 * Maintains its own independent `HS1..HS3` E2EE session keys, sequence counters, and `EnvelopeReassembler`.
 */
internal class SessionP2pTransport(
    private val hostId: String,
    hostSupportsP2pV2: Boolean? = null,
    private val deviceId: String,
    private val pskRoot: ByteArray,
    private val relayUrl: String?,
    private val bindPhysicalSocket: ((DatagramSocket) -> Boolean)? = null,
    private val bindPhysicalIpv6Socket: ((DatagramSocket) -> Boolean)? = null,
    private val resolveOnPhysicalNetwork: ((String) -> InetAddress?)? = null,
    private val sendRelaySignaling: (JsonObject) -> Unit,
    private val onPlaintext: (String, String?) -> Unit,
    private val onBinary: (ByteArray) -> Unit,
    private val onReady: () -> Unit,
    private val onDown: () -> Unit,
    private val trace: (String) -> Unit,
) {
    val sessionId: String = "$SESSION_P2P_ID_PREFIX${UUID.randomUUID()}"
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Any()
    private val handshake = DeviceHandshake(pskRoot)
    private val pieces = EnvelopeReassembler { reason, _ -> trace("p2p.piece.rejected reason=$reason") }
    private val frameDecoder = SessionP2pFrameDecoder()

    private var closed = false
    private var openSignalingSent = false
    private var openDispatched = false
    private var pendingPreOpenCandidates: Triple<List<RemoteDesktopUdpCandidate>, String, Int?>? = null
    private val deferredPostOpenSignaling = ArrayList<() -> Unit>(4)
    private var handshakeStarted = false
    private var kcp: SessionP2pKcp? = null
    @Volatile private var currentOffer: RemoteDesktopUdpOffer? = null
    private var channel: E2eChannel? = null
    private val stallTracker = SessionP2pOutboundStallTracker()
    private val tickWake = Channel<Unit>(Channel.CONFLATED)
    private var tickJob: Job? = null
    private var currentTickSleepMs: Long = 10L

    @Volatile
    var protocolVersion: Int = PROTOCOL_VERSION
        private set

    @Volatile
    var importChannel: Any? = null
        private set

    @Volatile
    var isReady: Boolean = false
        private set

    val hasRemoteOffer: Boolean
        get() = synchronized(lock) { !closed && currentOffer != null }

    @Volatile
    var hadEstablishedSession: Boolean = false
        private set
    private var allowsFilePreview = false
    private var allowsNativeFilePreview = false
    private var allowsImageThumbnail = false

    // null revokes relay JSON extensions immediately, not an already authenticated UDP offer.
    @Volatile var relayHostSupportsP2pV2: Boolean? = hostSupportsP2pV2
        set(value) {
            field = value
            if (value != null) udpClient.hostAllowsV2 = value
        }

    private val udpClient = RemoteDesktopUdpClient(
        hostAllowsV2 = hostSupportsP2pV2 != false,
        scope = scope,
        onUdpActive = { handleUdpActivated() },
        onMediaFrame = {},
        onAudioPacket = {},
        onKcpPacket = { pkt -> handleInboundKcp(pkt) },
        onUdpInactive = { fail("udp_liveness_timeout") },
        onSrflxUpdated = { cands, natKind, portDelta, generation ->
            // Resolve wire capabilities at dispatch, not when a trickle is queued behind OPEN.
            val sendTrickle = {
                sendRelaySignaling(buildJsonObject {
                    put("type", "host.p2p.candidates")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("sessionId", sessionId)
                    put("candidates", encodeP2pCandidatesArray(cands))
                    if (relayHostSupportsP2pV2 == true) {
                        put("candidateGeneration", generation)
                        put("supportsExplicitNomination", true)
                    }
                    if (natKind != "unknown") put("natKind", natKind)
                    if (portDelta != null) put("portDelta", portDelta)
                })
            }
            val shouldPushNow = synchronized(lock) {
                if (closed || cands.isEmpty()) {
                    false
                } else if (!openSignalingSent) {
                    pendingPreOpenCandidates = Triple(cands, natKind, portDelta)
                    false
                } else if (!openDispatched) {
                    if (deferredPostOpenSignaling.size >= 4) deferredPostOpenSignaling.removeAt(0)
                    deferredPostOpenSignaling.add(sendTrickle)
                    false
                } else {
                    true
                }
            }
            if (shouldPushNow) {
                sendTrickle()
            }
        },
        enableStunDiscovery = true,
        relayUrl = relayUrl,
        bindPhysicalSocket = bindPhysicalSocket,
        bindPhysicalIpv6Socket = bindPhysicalIpv6Socket,
        resolveOnPhysicalNetwork = resolveOnPhysicalNetwork,
        stallTimeoutMs = 3_600L,
        steadyKeepaliveTicks = 5,
        trace = trace,
    )

    private fun monoMs(): Long = System.nanoTime() / 1_000_000L

    fun start() {
        scope.launch {
            val (candidates, natKind, portDelta) = udpClient.awaitInitialCandidates(140L)
            val snapshot = synchronized(lock) {
                if (closed) null
                else {
                    val latest = pendingPreOpenCandidates
                    pendingPreOpenCandidates = null
                    openSignalingSent = true
                    val merged = rankRemoteDesktopUdpCandidates(
                        candidates + (latest?.first ?: emptyList()),
                        allowLoopback = true,
                        maxCount = 16,
                    )
                    val finalKind = if (!latest?.second.isNullOrBlank() && latest?.second != "unknown") {
                        latest!!.second
                    } else {
                        natKind
                    }
                    val finalDelta = latest?.third ?: portDelta
                    Triple(merged, finalKind, finalDelta)
                }
            } ?: return@launch
            val (finalCandidates, finalNatKind, finalPortDelta) = snapshot
            trace("p2p.open sessionId=$sessionId candidates=${finalCandidates.size} nat=$finalNatKind")
            sendRelaySignaling(
                buildJsonObject {
                    put("type", "host.p2p.open")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("requestId", "p2p-open:${UUID.randomUUID()}")
                    put("sessionId", sessionId)
                    put("candidates", encodeP2pCandidatesArray(finalCandidates))
                    if (relayHostSupportsP2pV2 == true) {
                        put("candidateGeneration", udpClient.candidateGeneration.coerceAtLeast(1))
                        put("supportsExplicitNomination", true)
                    }
                    if (finalNatKind != "unknown") put("natKind", finalNatKind)
                    if (finalPortDelta != null) put("portDelta", finalPortDelta)
                },
            )
            val queuedTrickle = synchronized(lock) {
                if (closed) {
                    deferredPostOpenSignaling.clear()
                    emptyList()
                } else {
                    openDispatched = true
                    val copy = deferredPostOpenSignaling.toList()
                    deferredPostOpenSignaling.clear()
                    copy
                }
            }
            for (sendTrickle in queuedTrickle) sendTrickle()
            // Handshake deadline: allow full 64-port PBA birthday scan + trans-Pacific Relay signaling + HS1..HS3
            kotlinx.coroutines.delay(9_600L)
            val timedOut = synchronized(lock) { !closed && channel == null }
            if (timedOut) {
                close(sendCloseNotice = true, reason = "timeout")
            }
        }
    }

    fun handleOffer(message: JsonObject) {
        val msgSessionId = message["sessionId"]?.jsonPrimitive?.contentOrNull ?: return
        if (msgSessionId != sessionId) return
        val convLong = message["conv"]?.jsonPrimitive?.longOrNull ?: return
        if (convLong !in 1L..0xFFFF_FFFFL) return
        val sessionKey = message["sessionKey"]?.jsonPrimitive?.contentOrNull ?: return
        val token = message["token"]?.jsonPrimitive?.contentOrNull ?: return
        val candidates = decodeP2pCandidatesArray(message["candidates"] as? JsonArray)
        val natKind = message["natKind"]?.jsonPrimitive?.contentOrNull
        val portDelta = message["portDelta"]?.jsonPrimitive?.intOrNull

        val offer = RemoteDesktopUdpOffer(
            sessionKey = sessionKey,
            token = token,
            candidates = candidates,
            natKind = natKind,
            portDelta = portDelta,
            supportsDirectControl = true,
            candidateGeneration = message["candidateGeneration"]?.jsonPrimitive?.intOrNull,
            supportsExplicitNomination = message["supportsExplicitNomination"]?.jsonPrimitive?.booleanOrNull == true,
        )
        synchronized(lock) {
            if (closed) return
            currentOffer = offer
            if (kcp == null) {
                kcp = SessionP2pKcp(
                    conv = convLong.toInt(),
                    sndWnd = SESSION_P2P_KCP_WND,
                    rcvWnd = SESSION_P2P_KCP_WND,
                    onOutput = { compound ->
                        udpClient.sendKcpDatagram(compound)
                    },
                )
            }
        }
        trace("p2p.offer conv=$convLong hostCandidates=${candidates.size}")
        udpClient.applyOffer(offer)
    }

    fun handleCandidates(message: JsonObject) {
        val msgSessionId = message["sessionId"]?.jsonPrimitive?.contentOrNull ?: return
        if (msgSessionId != sessionId) return
        val candidates = decodeP2pCandidatesArray(message["candidates"] as? JsonArray)
        val base = currentOffer ?: return
        val update = base.copy(
            candidates = candidates,
            natKind = message["natKind"]?.jsonPrimitive?.contentOrNull,
            portDelta = message["portDelta"]?.jsonPrimitive?.intOrNull,
            candidateGeneration = message["candidateGeneration"]?.jsonPrimitive?.intOrNull,
        )
        udpClient.applyOffer(update)
    }

    fun sendPayload(payload: JsonObject, expectedImportChannel: Any? = null): Boolean = synchronized(lock) {
        if (expectedImportChannel != null && importChannel !== expectedImportChannel) return false
        sendSealedLocked("data", payload.withWireProtocolVersion(protocolVersion).toString().toByteArray(Charsets.UTF_8), "ctl")
    }

    fun sendFilePreview(payload: JsonObject): Boolean = synchronized(lock) {
        if (imageThumbnailCommand(payload)) {
            if (!allowsImageThumbnail) return false
        } else if (nativeFilePreviewCommand(payload)) {
            if (!allowsNativeFilePreview) return false
        } else if (webFilePreviewCommand(payload)) {
            if (!allowsFilePreview) return false
        } else if (!allowsFilePreview && !allowsNativeFilePreview) {
            return false
        }
        sendPayload(payload)
    }

    fun sendBinary(payload: ByteArray, lane: String, expectedImportChannel: Any? = null): Boolean = synchronized(lock) {
        if (expectedImportChannel != null && importChannel !== expectedImportChannel) return false
        sendSealedLocked("bin", payload, lane)
    }

    private fun sendSealedLocked(kind: String, payload: ByteArray, lane: String): Boolean {
        if (closed) return false
        val crypto = channel ?: return false
        return sendEnvelopeLocked(crypto.seal(kind, hostId, deviceId, hostId, payload, lane))
    }

    private fun sendEnvelopeLocked(envelope: EnvelopeV2): Boolean {
        val activeKcp = kcp ?: return false
        if (closed || activeKcp.pendingBytes > 4 * 1024 * 1024) return false
        val now = monoMs()
        for (piece in EnvelopePieces.fragment(envelope)) {
            val frameText = E2eJson.json.encodeToString(
                V2Frame(type = "v2.frame", protocolVersion = protocolVersion, envelope = piece),
            )
            activeKcp.send(encodeSessionP2pLengthPrefixedFrame(frameText))
        }
        activeKcp.flush(now)
        ensureTickLoopLocked()
        return true
    }

    private fun handleUdpActivated() {
        synchronized(lock) {
            if (closed || handshakeStarted) return
            val activeKcp = kcp ?: return
            handshakeStarted = true
            trace("p2p.udp.active -> starting HS1 over KCP")
            val hs1 = PlaintextEnvelope.build("hs", hostId, deviceId, hostId, handshake.start())
            if (!sendEnvelopeLocked(hs1)) {
                failLocked("hs1_send_failed")
            } else {
                activeKcp.flush(monoMs())
                ensureTickLoopLocked()
            }
        }
    }

    private fun handleInboundKcp(compound: ByteArray) {
        val plainActions = ArrayList<Pair<String, String?>>()
        val binActions = ArrayList<ByteArray>()
        var becameReady = false
        var failedReason: String? = null

        synchronized(lock) {
            if (closed) return
            val activeKcp = kcp ?: return
            val now = monoMs()
            if (!activeKcp.input(compound, now)) return
            stallTracker.noteInboundProgress(
                pendingBytes = activeKcp.pendingBytes,
                sndUna = activeKcp.sndUna,
                nowMs = now,
            )

            val frames = runCatching {
                val ordered = activeKcp.recv()
                if (ordered != null) frameDecoder.push(ordered) else emptyList()
            }.getOrElse {
                failedReason = "corrupt_kcp_stream"
                emptyList()
            }

            if (failedReason == null) {
                activeKcp.flush(now)
                if (activeKcp.isDeadLink) {
                    failedReason = "kcp_dead_link"
                }
            }

            if (failedReason == null) {
                for (rawFrame in frames) {
                    val ok = runCatching {
                        val frame = E2eJson.decode<V2Frame>(rawFrame, "v2.frame")
                        require(frame.type == "v2.frame" && isSupportedProtocolVersion(frame.protocolVersion))
                        if (channel != null) require(frame.protocolVersion == protocolVersion)
                        val envelope = pieces.accept(frame.envelope) ?: return@runCatching
                        require(envelope.hdr.room == hostId && envelope.hdr.from == hostId && envelope.hdr.to == deviceId)
                        when (envelope.hdr.k) {
                            "hs" -> {
                                check(channel == null)
                                val accept = PlaintextEnvelope.read<HandshakeAcceptBody>(envelope, "hs")
                                require(accept.type == "hs2")
                                val confirm = handshake.accept(accept)
                                protocolVersion = frame.protocolVersion
                                check(sendEnvelopeLocked(PlaintextEnvelope.build("hs", hostId, deviceId, hostId, confirm)))
                                channel = E2eChannel(handshake.sessionKeys(), E2eChannel.ROLE_DEVICE)
                                isReady = !closed
                                if (!closed) {
                                    hadEstablishedSession = true
                                }
                                becameReady = true
                            }
                            "data", "bin", "ping" -> {
                                val crypto = checkNotNull(channel)
                                val bytes = crypto.open(envelope) ?: return@runCatching
                                when (envelope.hdr.k) {
                                    "data" -> {
                                        val text = bytes.toString(Charsets.UTF_8)
                                        if (envelope.hdr.ch == "ctl" && text.contains("device.ready")) {
                                            val msg = runCatching { E2eJson.json.parseToJsonElement(text) as? JsonObject }.getOrNull()
                                            if (msg?.get("type") == JsonPrimitive("device.ready")) {
                                                importChannel = if (announcesImportTarget(msg)) importChannel ?: Any() else null
                                                allowsFilePreview = announcesFilePreview(msg, deviceId)
                                                allowsNativeFilePreview = announcesFilePreview(msg, deviceId, ChatFilePreview.NATIVE_FEATURE)
                                                allowsImageThumbnail = announcesFilePreview(msg, deviceId, ChatImageThumbnails.FEATURE)
                                            }
                                        }
                                        plainActions.add(text to envelope.hdr.ch)
                                    }
                                    "bin" -> binActions.add(bytes)
                                    "ping" -> {
                                        if (bytes.isEmpty() || bytes[0] != FOREGROUND_PROBE_TAG_DEVICE) {
                                            sendEnvelopeLocked(crypto.seal("ping", hostId, deviceId, hostId, bytes, "ctl"))
                                        }
                                    }
                                }
                            }
                            else -> error("Unexpected P2P envelope kind: ${envelope.hdr.k}")
                        }
                    }
                    if (ok.isFailure) {
                        failedReason = ok.exceptionOrNull()?.message ?: "invalid_p2p_frame"
                        break
                    }
                }
            }
            if (failedReason == null) {
                ensureTickLoopLocked()
            }
        }

        if (failedReason != null) {
            fail(failedReason!!)
            return
        }
        if (becameReady) {
            trace("p2p.path ready sessionId=$sessionId")
            onReady()
        }
        for ((text, ch) in plainActions) {
            onPlaintext(text, ch)
        }
        for (bin in binActions) {
            onBinary(bin)
        }
    }

    private fun ensureTickLoopLocked() {
        val activeKcp = kcp ?: return
        if (closed || !activeKcp.hasPendingWork()) return
        if (tickJob?.isActive == true) {
            if (activeKcp.needsBurstPacing() && currentTickSleepMs > SESSION_P2P_PACE_INTERVAL_MS) {
                currentTickSleepMs = SESSION_P2P_PACE_INTERVAL_MS
                tickWake.trySend(Unit)
            }
            return
        }
        val initialSleepMs = if (activeKcp.needsBurstPacing()) SESSION_P2P_PACE_INTERVAL_MS else 10L
        currentTickSleepMs = initialSleepMs
        tickJob = scope.launch {
            var nextSleepMs = initialSleepMs
            while (isActive) {
                withTimeoutOrNull(nextSleepMs) {
                    tickWake.receive()
                }
                var stallFailure: String? = null
                val keepRunning = synchronized(lock) {
                    val cur = kcp
                    if (closed || cur == null || !cur.hasPendingWork()) {
                        tickJob = null
                        currentTickSleepMs = 10L
                        false
                    } else {
                        val now = monoMs()
                        when (
                            stallTracker.evaluate(
                                pendingBytes = cur.pendingBytes,
                                sndUna = cur.sndUna,
                                nowMs = now,
                            )
                        ) {
                            SessionP2pStallAction.FAIL_ACTIVE_STALL -> {
                                stallFailure = "kcp_active_stall"
                                false
                            }
                            SessionP2pStallAction.NONE -> {
                                cur.flush(now)
                                if (cur.isDeadLink) {
                                    stallFailure = "kcp_dead_link"
                                    false
                                } else if (!cur.hasPendingWork()) {
                                    tickJob = null
                                    currentTickSleepMs = 10L
                                    false
                                } else {
                                    nextSleepMs = if (cur.needsBurstPacing()) SESSION_P2P_PACE_INTERVAL_MS else 10L
                                    currentTickSleepMs = nextSleepMs
                                    true
                                }
                            }
                        }
                    }
                }
                if (stallFailure != null) {
                    fail(stallFailure!!)
                    return@launch
                }
                if (!keepRunning) return@launch
            }
        }
    }

    private fun fail(reason: String) {
        var shouldSendClose = false
        synchronized(lock) {
            if (closed) return
            failLocked(reason)
            shouldSendClose = true
        }
        udpClient.close()
        scope.cancel()
        if (shouldSendClose) {
            sendRelaySignaling(
                buildJsonObject {
                    put("type", "host.p2p.close")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("sessionId", sessionId)
                    put("reason", normalizeSessionP2pWireCloseReason(reason))
                },
            )
            onDown()
        }
    }

    private fun failLocked(reason: String): Boolean {
        val wasReady = channel != null
        closed = true
        isReady = false
        deferredPostOpenSignaling.clear()
        pendingPreOpenCandidates = null
        channel = null
        importChannel = null
        kcp = null
        stallTracker.reset()
        tickJob?.cancel()
        tickJob = null
        frameDecoder.reset()
        trace("p2p.path down reason=$reason")
        return wasReady
    }

    fun close(sendCloseNotice: Boolean = false, reason: String = "disconnect") {
        val wasReady: Boolean
        val alreadyClosed: Boolean
        synchronized(lock) {
            alreadyClosed = closed
            wasReady = if (closed) false else failLocked(reason)
        }
        if (alreadyClosed) return
        udpClient.close()
        scope.cancel()
        if (sendCloseNotice) {
            sendRelaySignaling(
                buildJsonObject {
                    put("type", "host.p2p.close")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("sessionId", sessionId)
                    put("reason", normalizeSessionP2pWireCloseReason(reason))
                },
            )
        }
        if (wasReady || sendCloseNotice) onDown()
    }
}
