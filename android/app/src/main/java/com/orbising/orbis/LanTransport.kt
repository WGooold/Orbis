package com.orbising.orbis

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicLong
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/** Addresses come from the pairing QR or the authenticated Host, never from relay plaintext. */
@Serializable
data class LanEndpoint(val host: String, val port: Int) {
    fun url(): String? = runCatching {
        require(port in 1..65535)
        require(host.isNotBlank() && host == host.trim())
        // A LAN can use publicly numbered IPv4 (e.g. campus Wi-Fi). Authentication is HS, not RFC1918.
        HttpUrl.Builder().scheme("http").host(host).port(port).addPathSegments("v1/lan").build().toString()
    }.getOrNull()
}

/** One LAN path, with its own keys, sequences and reassembly. Tries interfaces serially and retries
 * after a network change. It never sends relay credentials or application plaintext to an endpoint. */
internal class LanTransport(
    private val http: OkHttpClient,
    endpoints: List<LanEndpoint>,
    private val hostId: String,
    private val deviceId: String,
    private val pskRoot: ByteArray,
    private val onPlaintext: (String, String?, E2eChannel) -> Unit,
    private val onBinary: (ByteArray) -> Unit,
    private val onReady: () -> Unit,
    private val onDown: () -> Unit,
    private val trace: (String) -> Unit,
) {
    private val urls = endpoints.mapNotNull { it.url() }.distinct()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val retryWake = Channel<Unit>(Channel.CONFLATED)
    private val probeCounter = AtomicLong(0L)
    private val lock = Any()
    private var attempt: Attempt? = null
    private var closed = false

    @Volatile
    var activeChannel: E2eChannel? = null
        private set

    @Volatile
    var isReady: Boolean = false
        private set

    @Volatile
    var importChannel: Any? = null
        private set

    @Volatile
    var protocolVersion: Int = INITIAL_WIRE_PROTOCOL_VERSION
        private set

    val isProbingForeground: Boolean
        get() = attempt?.isProbing == true

    var onInboundVerified: (() -> Unit)? = null

    private fun syncPublishedStateLocked() {
        val active = attempt?.takeIf { !closed && it.channel != null }
        activeChannel = active?.channel
        isReady = active != null
        importChannel = active?.importChannel
        protocolVersion = attempt?.protocolVersion ?: INITIAL_WIRE_PROTOCOL_VERSION
    }

    fun start() {
        scope.launch {
            while (isActive && urls.isNotEmpty()) {
                var connected = false
                for (url in urls) {
                    // Legacy LAN has no version-error response: a discarded HS1 just times out.
                    // A second format is probed on a fresh socket/key only before HS3 or any command.
                    for (version in PREFERRED_PROTOCOL_VERSIONS) {
                        if (!isActive) return@launch
                        val next = Attempt(version)
                        synchronized(lock) {
                            if (closed) return@launch
                            attempt = next
                            syncPublishedStateLocked()
                            trace("lan.connect url=$url version=$version")
                            next.socket = http.newWebSocket(Request.Builder().url(url).build(), next)
                        }
                        val ready = withTimeoutOrNull(4_000) { next.ready.await() } == true
                        if (ready) {
                            connected = true
                            retryWake.tryReceive()
                            next.down.await()
                            break
                        }
                        val notifyDown = synchronized(lock) {
                            if (next.failureReason == null) next.failLocked("handshake_timeout") else false
                        }
                        if (notifyDown) onDown()
                        if (next.failureReason != "handshake_timeout") break
                    }
                    if (connected) break // Prefer the first reachable address after a disconnect.
                }
                withTimeoutOrNull(5_000) { retryWake.receive() }
            }
        }
    }

    fun wakeOnForeground(probeExistingSocket: Boolean, forceReconnect: Boolean = false) {
        var forceResetNotifyDown = false
        val probe = synchronized(lock) {
            if (closed) return
            val active = attempt
            if (active == null || active.down.isCompleted) {
                retryWake.trySend(Unit)
                return
            }
            if (forceReconnect || (probeExistingSocket && active.channel == null)) {
                val reason = if (forceReconnect) "foreground_force_reconnect" else "foreground_handshake_reset"
                active.probeBaselineSeq = -1L
                forceResetNotifyDown = active.failLocked(reason)
                retryWake.trySend(Unit)
                return@synchronized null
            }
            if (!probeExistingSocket) return
            val seqBefore = active.inboundFrameSeq.get()
            active.probeBaselineSeq = seqBefore
            active to seqBefore
        }
        if (probe == null) {
            if (forceResetNotifyDown) onDown()
            return
        }
        val (current, seqBefore) = probe
        val payload = ByteBuffer.allocate(9)
            .put(FOREGROUND_PROBE_TAG_DEVICE)
            .putLong(probeCounter.incrementAndGet())
            .array()
        if (!current.sealAndSend("ping", payload, "ctl")) {
            current.probeBaselineSeq = -1L
            var shouldWake = false
            val notifyDown = synchronized(lock) {
                if (!closed) {
                    shouldWake = true
                    if (attempt === current) current.failLocked("foreground_write_failed") else false
                } else {
                    false
                }
            }
            if (notifyDown) onDown()
            if (shouldWake) retryWake.trySend(Unit)
            return
        }
        scope.launch {
            delay(FOREGROUND_LAN_PROBE_TIMEOUT_MS)
            var notifyDown = false
            synchronized(lock) {
                if (!closed && attempt === current && current.inboundFrameSeq.get() == seqBefore) {
                    current.probeBaselineSeq = -1L
                    notifyDown = current.failLocked("foreground_liveness_timeout")
                }
            }
            if (notifyDown) {
                onDown()
                retryWake.trySend(Unit)
            }
        }
    }

    fun sendPayload(payload: JsonObject, importChannel: Any? = null, expectedChannel: E2eChannel? = null): Boolean {
        val current: Attempt
        val pv: Int
        synchronized(lock) {
            current = attempt ?: return false
            val active = current.channel ?: return false
            if (closed) return false
            if (expectedChannel != null && active !== expectedChannel) return false
            if (importChannel != null && current.importChannel !== importChannel) return false
            pv = current.protocolVersion
        }
        val bytes = payload.withWireProtocolVersion(pv).toString().toByteArray(Charsets.UTF_8)
        return current.sealAndSend("data", bytes, "ctl", expectedChannel)
    }

    fun sendFilePreview(payload: JsonObject): Boolean {
        val current: Attempt
        val pv: Int
        synchronized(lock) {
            current = attempt ?: return false
            if (closed || current.channel == null) return false
            // Opening commands need their own capability; ranges, completion and cancellation follow either.
            if (imageThumbnailCommand(payload)) {
                if (!current.allowsImageThumbnail) return false
            } else if (nativeFilePreviewCommand(payload)) {
                if (!current.allowsNativeFilePreview) return false
            } else if (webFilePreviewCommand(payload)) {
                if (!current.allowsFilePreview) return false
            } else if (!current.allowsFilePreview && !current.allowsNativeFilePreview) return false
            pv = current.protocolVersion
        }
        val bytes = payload.withWireProtocolVersion(pv).toString().toByteArray(Charsets.UTF_8)
        return current.sealAndSend("data", bytes, "ctl")
    }

    fun sendBinary(payload: ByteArray, channel: String, importChannel: Any? = null): Boolean {
        val current: Attempt
        synchronized(lock) {
            current = attempt ?: return false
            if (closed || current.channel == null) return false
            if (importChannel != null && current.importChannel !== importChannel) return false
        }
        return current.sealAndSend("bin", payload, channel)
    }

    fun close() {
        val oldSocket: WebSocket?
        synchronized(lock) {
            closed = true
            val old = attempt
            attempt = null // Invalidate callbacks before closing the socket.
            old?.channel = null
            syncPublishedStateLocked()
            oldSocket = old?.socket
        }
        oldSocket?.cancel()
        retryWake.close()
        scope.cancel()
    }

    private inner class Attempt(@Volatile var protocolVersion: Int) : WebSocketListener() {
        val rxLock = Any()
        val txLock = Any()
        val inboundFrameSeq = AtomicLong(0L)
        @Volatile var probeBaselineSeq: Long = -1L
        val isProbing: Boolean
            get() {
                val base = probeBaselineSeq
                return base >= 0L && inboundFrameSeq.get() == base
            }
        var failureReason: String? = null
        @Volatile var socket: WebSocket? = null
        @Volatile var channel: E2eChannel? = null
        var importChannel: Any? = null
        var allowsFilePreview = false
        var allowsNativeFilePreview = false
        var allowsImageThumbnail = false
        val ready = CompletableDeferred<Boolean>()
        val down = CompletableDeferred<Unit>()
        private val handshake = DeviceHandshake(pskRoot)
        private val pieces = EnvelopeReassembler { reason, _ -> trace("lan.piece.rejected reason=$reason") }
        private fun current() = !closed && attempt === this && !down.isCompleted

        override fun onOpen(webSocket: WebSocket, response: Response) {
            var notifyDown = false
            synchronized(txLock) {
                val pv = synchronized(lock) {
                    if (!current()) return
                    protocolVersion
                }
                val hs1 = PlaintextEnvelope.build("hs", hostId, deviceId, hostId, handshake.start())
                if (!sendFrameOnTxLock(hs1, pv)) {
                    notifyDown = synchronized(lock) { failLocked("write_failed") }
                }
            }
            if (notifyDown) onDown()
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val prevSeq = inboundFrameSeq.getAndIncrement()
            val baseSeq = probeBaselineSeq
            val clearedProbe = baseSeq >= 0L && prevSeq == baseSeq
            if (clearedProbe) {
                probeBaselineSeq = -1L
            }
            var becameReady = false
            var plainAction: Triple<String, String?, E2eChannel>? = null
            var binAction: ByteArray? = null
            var notifyDown = false
            // Strictly decoupled rxLock vs txLock (DAG: rxLock -> txLock -> lock):
            // 60fps inbound video reassembly & AES-GCM decryption never block outbound control frames!
            synchronized(rxLock) {
                val (live, existingChannel, expectedPv) = synchronized(lock) {
                    Triple(current(), channel, protocolVersion)
                }
                if (!live) return
                runCatching {
                    val frame = E2eJson.decode<V2Frame>(text, "v2.frame")
                    require(frame.type == "v2.frame" && isSupportedProtocolVersion(frame.protocolVersion))
                    if (existingChannel != null) require(frame.protocolVersion == expectedPv)
                    val envelope = pieces.accept(frame.envelope) ?: return@runCatching
                    require(envelope.hdr.room == hostId && envelope.hdr.from == hostId && envelope.hdr.to == deviceId)
                    when (envelope.hdr.k) {
                        "hs" -> {
                            check(existingChannel == null)
                            val accept = PlaintextEnvelope.read<HandshakeAcceptBody>(envelope, "hs")
                            require(accept.type == "hs2")
                            val confirm = handshake.accept(accept)
                            val hs3 = PlaintextEnvelope.build("hs", hostId, deviceId, hostId, confirm)
                            val newChannel = E2eChannel(handshake.sessionKeys(), E2eChannel.ROLE_DEVICE)
                            val sentHs3 = synchronized(txLock) {
                                sendFrameOnTxLock(hs3, frame.protocolVersion)
                            }
                            check(sentHs3)
                            becameReady = synchronized(lock) {
                                if (!current()) {
                                    false
                                } else {
                                    check(channel == null)
                                    protocolVersion = frame.protocolVersion
                                    channel = newChannel
                                    syncPublishedStateLocked()
                                    ready.complete(true)
                                    trace("lan.path ready")
                                    true
                                }
                            }
                        }
                        "data", "bin", "ping" -> {
                            val crypto = checkNotNull(existingChannel)
                            val bytes = crypto.open(envelope) ?: return@runCatching
                            when (envelope.hdr.k) {
                                "data" -> {
                                    val decodedText = bytes.toString(Charsets.UTF_8)
                                    if (envelope.hdr.ch == "ctl" && decodedText.contains("device.ready")) {
                                        val message = runCatching { E2eJson.json.parseToJsonElement(decodedText) as? JsonObject }.getOrNull()
                                        if (message?.get("type") == JsonPrimitive("device.ready")) {
                                            synchronized(lock) {
                                                if (current()) {
                                                    importChannel = if (announcesImportTarget(message)) importChannel ?: Any() else null
                                                    allowsFilePreview = announcesFilePreview(message, deviceId)
                                                    allowsNativeFilePreview = announcesFilePreview(message, deviceId, ChatFilePreview.NATIVE_FEATURE)
                                                    allowsImageThumbnail = announcesFilePreview(message, deviceId, ChatImageThumbnails.FEATURE)
                                                    syncPublishedStateLocked()
                                                }
                                            }
                                        }
                                    }
                                    plainAction = Triple(decodedText, envelope.hdr.ch, crypto)
                                }
                                "bin" -> binAction = bytes
                                "ping" -> {
                                    if (bytes.isNotEmpty() && bytes[0] == FOREGROUND_PROBE_TAG_DEVICE) {
                                        return@runCatching
                                    }
                                    val pongOk = synchronized(txLock) {
                                        val activePv = synchronized(lock) {
                                            if (!current()) -1 else protocolVersion
                                        }
                                        if (activePv < 0) true
                                        else sendFrameOnTxLock(crypto.seal("ping", hostId, deviceId, hostId, bytes, "ctl"), activePv)
                                    }
                                    check(pongOk)
                                }
                            }
                        }
                        else -> error("Unexpected LAN envelope kind")
                    }
                }.onFailure {
                    notifyDown = synchronized(lock) { failLocked(it.message ?: "invalid_frame") }
                }
            }
            if (becameReady) onReady()
            else if (clearedProbe && !notifyDown) onInboundVerified?.invoke()
            plainAction?.let { (plain, ch, crypto) -> onPlaintext(plain, ch, crypto) }
            binAction?.let(onBinary)
            if (notifyDown) onDown()
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            val notifyDown = synchronized(lock) { failLocked("closed:$code") }
            if (notifyDown) onDown()
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            val notifyDown = synchronized(lock) { failLocked(t.message ?: "connection_failed") }
            if (notifyDown) onDown()
        }

        fun failLocked(reason: String): Boolean {
            if (!current() || failureReason != null) return false
            // Cancellation callbacks can arrive after the handshake deadline. Keep the first
            // cause so a timeout probe cannot be mistaken for a later socket cancellation.
            failureReason = reason
            val wasReady = channel != null
            channel = null
            syncPublishedStateLocked()
            down.complete(Unit)
            ready.complete(false)
            socket?.cancel()
            trace("lan.path down reason=$reason")
            return wasReady
        }

        fun sealAndSend(kind: String, payload: ByteArray, channelName: String, expectedChannel: E2eChannel? = null): Boolean {
            var notifyDown = false
            val ok = synchronized(txLock) {
                val (crypto, pv) = synchronized(lock) {
                    if (!current()) null to protocolVersion else channel to protocolVersion
                }
                if (crypto == null || (expectedChannel != null && crypto !== expectedChannel)) return@synchronized false
                val envelope = crypto.seal(kind, hostId, deviceId, hostId, payload, channelName)
                val sent = sendFrameOnTxLock(envelope, pv)
                if (!sent) {
                    notifyDown = synchronized(lock) { failLocked("write_failed") }
                }
                sent
            }
            if (notifyDown) onDown()
            return ok
        }

        private fun sendFrameOnTxLock(envelope: EnvelopeV2, pv: Int): Boolean {
            val sock = socket ?: return false
            for (piece in EnvelopePieces.fragment(envelope)) {
                if (!sock.send(E2eJson.json.encodeToString(V2Frame("v2.frame", pv, piece)))) {
                    return false
                }
            }
            return true
        }
    }
}
