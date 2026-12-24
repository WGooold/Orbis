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
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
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
internal const val SESSION_P2P_KCP_MAX_MTU = 1436
internal const val SESSION_P2P_KCP_DEFAULT_MSS = SESSION_P2P_KCP_DEFAULT_MTU - SESSION_P2P_KCP_HEADER_BYTES // 1140
internal const val SESSION_P2P_KCP_CMD_PUSH = 81
internal const val SESSION_P2P_KCP_CMD_ACK = 82
internal const val SESSION_P2P_KCP_CMD_WASK = 83
internal const val SESSION_P2P_KCP_CMD_WINS = 84

private const val KCP_ASK_SEND = 1
private const val KCP_ASK_TELL = 2
private const val KCP_PROBE_INIT_MS = 7_000
private const val KCP_PROBE_LIMIT_MS = 120_000
private const val KCP_MIN_RTO_MS = 30
private const val KCP_INITIAL_RTO_MS = 120
private const val KCP_MAX_RTO_MS = 2_000
private const val KCP_FASTACK_LIMIT = 5
private const val KCP_THRESH_MIN = 8
private const val KCP_CWND_FLOOR = 12

private fun timeDiff32(later: Int, earlier: Int): Int = later - earlier

/**
 * Pure Sans-I/O implementation of the standard 24-byte Little-Endian `skywind3000/kcp` stream protocol
 * (`stream = true`, `nodelay = 1`, `nc = 0` AIMD congestion control, segment coalescing),
 * byte-for-byte wire-compatible with `@orbis/protocol` `KcpSession` and iOS `SessionP2PKcp`.
 */
internal class SessionP2pKcp(
    val conv: Int,
    mtu: Int = SESSION_P2P_KCP_DEFAULT_MTU,
    val sndWnd: Int = 256,
    val rcvWnd: Int = 256,
    val intervalMs: Int = 10,
    val fastResend: Int = 2,
    val deadLink: Int = 20,
    val noCongestionControl: Boolean = false,
    private val onOutput: (ByteArray) -> Unit,
) {
    var mtu: Int = mtu
        private set
    var mss: Int = mtu - SESSION_P2P_KCP_HEADER_BYTES
        private set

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
        require(mtu in (SESSION_P2P_KCP_HEADER_BYTES + 64)..SESSION_P2P_KCP_MAX_MTU) { "Invalid KCP MTU: $mtu" }
    }

    private val sndQueue = ArrayDeque<ByteArray>()
    private val sndBuf = ArrayList<SendSegment>()
    private val rcvBuf = ArrayList<RecvSegment>()
    private val rcvQueue = ArrayDeque<ByteArray>()
    private val ackList = ArrayDeque<AckEntry>()
    private val outBuf = ByteArray(SESSION_P2P_KCP_MAX_MTU)

    var sndUna: Int = 0
        private set
    private var sndNxt = 0
    private var rcvNxt = 0
    private var ssthresh = max(KCP_THRESH_MIN, sndWnd / 2)
    private var rxRttval = 0
    private var rxSrtt = 0
    private var rxRto = KCP_INITIAL_RTO_MS
    private var cwnd = min(32, sndWnd)
    private var incr = cwnd * mss
    private var rmtWnd = rcvWnd
    private var probe = 0
    private var tsProbe = 0
    private var probeWait = 0

    var pendingBytes: Int = 0
        private set
    var readableBytes: Int = 0
        private set
    var isDeadLink: Boolean = false
        private set
    var retransmitCount: Int = 0
        private set

    val srttMs: Int get() = rxSrtt

    fun setMtu(nextMtu: Int) {
        require(nextMtu in (SESSION_P2P_KCP_HEADER_BYTES + 64)..SESSION_P2P_KCP_MAX_MTU) { "Invalid KCP MTU: $nextMtu" }
        if (nextMtu == mtu) return
        val nextMss = nextMtu - SESSION_P2P_KCP_HEADER_BYTES
        if (nextMss < mss && sndQueue.isNotEmpty()) {
            val resliced = ArrayDeque<ByteArray>(sndQueue.size * 2)
            while (sndQueue.isNotEmpty()) {
                val chunk = sndQueue.removeFirst()
                if (chunk.size <= nextMss) {
                    resliced.addLast(chunk)
                } else {
                    var offset = 0
                    while (offset < chunk.size) {
                        val size = min(nextMss, chunk.size - offset)
                        resliced.addLast(chunk.copyOfRange(offset, offset + size))
                        offset += size
                    }
                }
            }
            sndQueue.addAll(resliced)
        }
        mtu = nextMtu
        mss = nextMss
        incr = cwnd * mss
    }

    fun hasOversizedInFlightSegments(): Boolean =
        sndBuf.any { it.data.size > mss }

    fun hasPendingWork(): Boolean =
        !isDeadLink && (
            sndQueue.isNotEmpty() ||
                sndBuf.isNotEmpty() ||
                ackList.isNotEmpty() ||
                probe != 0 ||
                rmtWnd == 0
            )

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
            offset += extend
        }
        while (offset < data.size) {
            val size = min(mss, data.size - offset)
            val slice = data.copyOfRange(offset, offset + size)
            sndQueue.addLast(slice)
            pendingBytes += size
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
                        updateRtt(rtt)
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

        if (!noCongestionControl && timeDiff32(sndUna, prevUna) > 0) {
            if (cwnd < rmtWnd) {
                if (cwnd < ssthresh) {
                    cwnd += 1
                    incr += mss
                } else {
                    if (incr < mss) incr = mss
                    incr += (mss * mss) / incr + (mss / 16)
                    if ((cwnd + 1) * mss <= incr) {
                        cwnd = (incr + mss - 1) / mss
                    }
                }
                if (cwnd > rmtWnd) {
                    cwnd = rmtWnd
                    incr = rmtWnd * mss
                }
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
            if (outLen > 0 && outLen + total > max(mtu, total)) {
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

        var cwndEff = min(sndWnd, rmtWnd)
        if (!noCongestionControl) {
            cwndEff = min(cwndEff, cwnd)
        }
        while (sndQueue.isNotEmpty() && timeDiff32(sndNxt, sndUna + cwndEff) < 0) {
            val data = sndQueue.removeFirst()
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
        }

        val resentThreshold = if (fastResend > 0) fastResend else Int.MAX_VALUE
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
            } else if (seg.fastack >= resentThreshold && seg.xmit <= KCP_FASTACK_LIMIT) {
                needSend = true
                seg.xmit += 1
                retransmitCount += 1
                seg.fastack = 0
                seg.resendts = current + seg.rto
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
            if (fastRetransmitted) {
                val inflight = max(0, timeDiff32(sndNxt, sndUna))
                ssthresh = max(KCP_THRESH_MIN, (inflight * 3) / 4)
                cwnd = max(floor, ssthresh + fastResend)
                incr = cwnd * mss
            }
            if (timedOut) {
                ssthresh = max(KCP_THRESH_MIN, cwndEff / 2)
                cwnd = max(floor, ssthresh)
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

    private fun updateRtt(rtt: Int) {
        if (rxSrtt == 0) {
            rxSrtt = rtt
            rxRttval = rtt / 2
        } else {
            val delta = abs(rtt - rxSrtt)
            rxRttval = (3 * rxRttval + delta) / 4
            rxSrtt = max(1, (7 * rxSrtt + rtt) / 8)
        }
        val rto = rxSrtt + max(intervalMs, 4 * rxRttval)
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
internal const val SESSION_P2P_MTU_STEPDOWN_STALL_MS = 1_080L
internal const val SESSION_P2P_OVERSIZED_IN_FLIGHT_GRACE_MS = 650L

internal enum class SessionP2pStallAction {
    NONE,
    STEP_DOWN_MTU,
    FAIL_MTU_BLACKHOLE,
    FAIL_ACTIVE_STALL,
}

/**
 * Tracks KCP `sndUna` uplink ACK forward-progress and post-step-down oversized in-flight escape,
 * mirroring Host `SessionP2pManager` so asymmetric / mid-session `>1200 B` uplink MTU blackholes
 * step down to `1200 B` at `1,080 ms` and fail over cleanly even while Host is streaming inbound packets.
 */
internal class SessionP2pOutboundStallTracker {
    var outboundStallSinceMs: Long? = null
        private set
    var trackedSndUna: Int = 0
        private set
    var oversizedInFlightSinceMs: Long? = null
        private set

    fun reset() {
        outboundStallSinceMs = null
        trackedSndUna = 0
        oversizedInFlightSinceMs = null
    }

    fun onVerifiedMtuUpdated(hasOversizedInFlight: Boolean, nowMs: Long) {
        if (hasOversizedInFlight) {
            if (oversizedInFlightSinceMs == null) {
                oversizedInFlightSinceMs = nowMs
            }
        } else {
            oversizedInFlightSinceMs = null
        }
    }

    fun noteInboundProgress(
        pendingBytes: Int,
        sndUna: Int,
        hasOversizedInFlight: Boolean,
        nowMs: Long,
    ) {
        if (!hasOversizedInFlight) {
            oversizedInFlightSinceMs = null
        }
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
        hasOversizedInFlight: Boolean,
        verifiedMtuBytes: Int,
        nowMs: Long,
    ): SessionP2pStallAction {
        val oversizedSince = oversizedInFlightSinceMs
        if (oversizedSince != null) {
            if (!hasOversizedInFlight) {
                oversizedInFlightSinceMs = null
            } else if (nowMs - oversizedSince >= SESSION_P2P_OVERSIZED_IN_FLIGHT_GRACE_MS) {
                oversizedInFlightSinceMs = null
                return SessionP2pStallAction.FAIL_MTU_BLACKHOLE
            }
        }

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

        val elapsed = nowMs - stallSince
        if (elapsed >= SESSION_P2P_ACTIVE_STALL_MS) {
            return SessionP2pStallAction.FAIL_ACTIVE_STALL
        }
        if (elapsed >= SESSION_P2P_MTU_STEPDOWN_STALL_MS && verifiedMtuBytes > ORBU_MAX_DATAGRAM_BYTES) {
            return SessionP2pStallAction.STEP_DOWN_MTU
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
    private val deviceId: String,
    private val pskRoot: ByteArray,
    private val relayUrl: String?,
    private val supportsDplpmtud: Boolean = false,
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
    private var pendingPreOpenCandidates: Triple<List<RemoteDesktopUdpCandidate>, String, Int?>? = null
    private var handshakeStarted = false
    private var kcp: SessionP2pKcp? = null
    private var currentOffer: RemoteDesktopUdpOffer? = null
    private var channel: E2eChannel? = null
    private val stallTracker = SessionP2pOutboundStallTracker()
    private var tickJob: Job? = null

    @Volatile
    var protocolVersion: Int = PROTOCOL_VERSION
        private set

    @Volatile
    var importChannel: Any? = null
        private set

    @Volatile
    var isReady: Boolean = false
        private set

    @Volatile
    var hadEstablishedSession: Boolean = false
        private set
    private var allowsFilePreview = false
    private var allowsNativeFilePreview = false
    private var allowsImageThumbnail = false

    private val udpClient = RemoteDesktopUdpClient(
        scope = scope,
        onUdpActive = { handleUdpActivated() },
        onMediaFrame = {},
        onAudioPacket = {},
        onKcpPacket = { pkt -> handleInboundKcp(pkt) },
        onVerifiedMtuChanged = { verifiedBytes ->
            synchronized(lock) {
                if (!closed) {
                    val nextMtu = (verifiedBytes - 36).coerceIn(SESSION_P2P_KCP_DEFAULT_MTU, SESSION_P2P_KCP_MAX_MTU)
                    kcp?.setMtu(nextMtu)
                    val hasOversized = kcp?.hasOversizedInFlightSegments() == true
                    stallTracker.onVerifiedMtuUpdated(hasOversized, monoMs())
                    if (hasOversized) {
                        ensureTickLoopLocked()
                    }
                }
            }
        },
        onUdpInactive = { fail("udp_liveness_timeout") },
        onSrflxUpdated = { cands, natKind, portDelta ->
            val shouldPush = synchronized(lock) {
                if (closed || cands.isEmpty()) {
                    false
                } else if (!openSignalingSent) {
                    pendingPreOpenCandidates = Triple(cands, natKind, portDelta)
                    false
                } else {
                    true
                }
            }
            if (shouldPush) {
                sendRelaySignaling(
                    buildJsonObject {
                        put("type", "host.p2p.candidates")
                        put("protocolVersion", PROTOCOL_VERSION)
                        put("sessionId", sessionId)
                        put("candidates", encodeP2pCandidatesArray(cands))
                        if (natKind != "unknown") put("natKind", natKind)
                        if (portDelta != null) put("portDelta", portDelta)
                        if (supportsDplpmtud) put("maxUdpDatagramBytes", ORBU_MAX_EXTENDED_DATAGRAM_BYTES)
                    },
                )
            }
        },
        enableStunDiscovery = true,
        relayUrl = relayUrl,
        bindPhysicalSocket = bindPhysicalSocket,
        bindPhysicalIpv6Socket = bindPhysicalIpv6Socket,
        resolveOnPhysicalNetwork = resolveOnPhysicalNetwork,
        stallTimeoutMs = 3_600L,
        steadyKeepaliveTicks = 5,
    )

    private fun monoMs(): Long = System.nanoTime() / 1_000_000L

    internal fun setVerifiedMtuForTesting(mtuBytes: Int) {
        udpClient.setVerifiedMtuForTesting(mtuBytes)
    }

    fun start() {
        scope.launch {
            val (candidates, natKind, portDelta) = udpClient.awaitInitialCandidates(140L)
            val snapshot = synchronized(lock) {
                if (closed) null
                else {
                    val latest = pendingPreOpenCandidates
                    pendingPreOpenCandidates = null
                    openSignalingSent = true
                    val seenKeys = HashSet<String>()
                    val merged = ArrayList<RemoteDesktopUdpCandidate>(16)
                    for (c in candidates + (latest?.first ?: emptyList())) {
                        if (merged.size >= 16) break
                        if (seenKeys.add("${c.family.lowercase()}|${c.address.lowercase()}|${c.port}")) {
                            merged.add(c)
                        }
                    }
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
                    if (finalNatKind != "unknown") put("natKind", finalNatKind)
                    if (finalPortDelta != null) put("portDelta", finalPortDelta)
                    if (supportsDplpmtud) put("maxUdpDatagramBytes", ORBU_MAX_EXTENDED_DATAGRAM_BYTES)
                },
            )
            // Handshake deadline: if P2P cannot complete HS1..HS3 within 6s (e.g. dual hard_sym), quietly stay on Relay
            delay(6_000L)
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
        val maxUdpDatagramBytes = message["maxUdpDatagramBytes"]?.jsonPrimitive?.intOrNull

        val offer = RemoteDesktopUdpOffer(
            sessionKey = sessionKey,
            token = token,
            candidates = candidates,
            natKind = natKind,
            portDelta = portDelta,
            supportsDirectControl = true,
            maxUdpDatagramBytes = maxUdpDatagramBytes,
        )
        synchronized(lock) {
            if (closed) return
            currentOffer = offer
            if (kcp == null) {
                kcp = SessionP2pKcp(
                    conv = convLong.toInt(),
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
        if (candidates.isEmpty()) return
        val natKind = message["natKind"]?.jsonPrimitive?.contentOrNull
        val portDelta = message["portDelta"]?.jsonPrimitive?.intOrNull
        val maxUdpDatagramBytes = message["maxUdpDatagramBytes"]?.jsonPrimitive?.intOrNull
        val updated = synchronized(lock) {
            if (closed) return
            val base = currentOffer ?: return
            val next = base.copy(
                candidates = candidates,
                natKind = natKind ?: base.natKind,
                portDelta = portDelta ?: base.portDelta,
                maxUdpDatagramBytes = maxUdpDatagramBytes ?: base.maxUdpDatagramBytes,
            )
            currentOffer = next
            next
        }
        udpClient.applyOffer(updated)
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
            activeKcp.send(encodeSessionP2pLengthPrefixedFrame(frameText), now)
        }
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
                hasOversizedInFlight = activeKcp.hasOversizedInFlightSegments(),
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
                                        sendEnvelopeLocked(crypto.seal("ping", hostId, deviceId, hostId, bytes, "ctl"))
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
        if (closed || (!activeKcp.hasPendingWork() && stallTracker.oversizedInFlightSinceMs == null) || tickJob?.isActive == true) return
        tickJob = scope.launch {
            while (isActive) {
                delay(10L)
                var stallFailure: String? = null
                val keepRunning = synchronized(lock) {
                    val cur = kcp
                    if (closed || cur == null || (!cur.hasPendingWork() && stallTracker.oversizedInFlightSinceMs == null)) {
                        tickJob = null
                        false
                    } else {
                        val now = monoMs()
                        when (
                            stallTracker.evaluate(
                                pendingBytes = cur.pendingBytes,
                                sndUna = cur.sndUna,
                                hasOversizedInFlight = cur.hasOversizedInFlightSegments(),
                                verifiedMtuBytes = udpClient.verifiedMtuBytes,
                                nowMs = now,
                            )
                        ) {
                            SessionP2pStallAction.FAIL_MTU_BLACKHOLE -> {
                                stallFailure = "mtu_blackhole"
                                false
                            }
                            SessionP2pStallAction.FAIL_ACTIVE_STALL -> {
                                stallFailure = "kcp_active_stall"
                                false
                            }
                            SessionP2pStallAction.STEP_DOWN_MTU -> {
                                udpClient.stepDownToBaselineMtu()
                                cur.flush(now)
                                if (cur.isDeadLink) {
                                    stallFailure = "kcp_dead_link"
                                    false
                                } else {
                                    true
                                }
                            }
                            SessionP2pStallAction.NONE -> {
                                cur.flush(now)
                                if (cur.isDeadLink) {
                                    stallFailure = "kcp_dead_link"
                                    false
                                } else if (!cur.hasPendingWork() && stallTracker.oversizedInFlightSinceMs == null) {
                                    tickJob = null
                                    false
                                } else {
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
