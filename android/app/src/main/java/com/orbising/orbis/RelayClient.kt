package com.orbising.orbis

import android.content.Context
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.Socket
import java.net.URI
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory

/** Latest implemented revision. Connection wire versions are selected separately (ADR-0064). */
internal const val PROTOCOL_VERSION = 19
internal const val RELOAD_TRACE_TAG = "Orbis.ReloadTrace"
private const val TRACE_LOG_LIMIT = 200
/** 超过这个长度就不再整棵解析入站帧（见 `traceIncoming`）：大帧是 E2E 密文分片。 */
private const val TRACE_INCOMING_PARSE_LIMIT = 4096

// Check at seal time: a queued request can outlive its originating relay handshake.
internal fun JsonObject.forRelayP2pVersion(supportsV2: Boolean?): JsonObject {
    if (supportsV2 == true) return this
    return when (this["type"]?.jsonPrimitive?.contentOrNull) {
        "host.desktop.start", "host.desktop.configure" -> JsonObject(this - "udpCandidateGeneration" - "udpSupportsExplicitNomination")
        "host.p2p.open", "host.p2p.candidates" -> JsonObject(this - "candidateGeneration" - "supportsExplicitNomination")
        "device.features" -> {
            val features = this["features"] as? JsonArray ?: return this
            JsonObject(this + ("features" to JsonArray(features - JsonPrimitive(HOST_FEATURE_P2P_V2))))
        }
        else -> this
    }
}

internal fun isSupportedRelayUrl(value: String): Boolean = runCatching {
    val uri = URI(value.trim())
    when (uri.scheme?.lowercase()) {
        "wss" -> !uri.host.isNullOrBlank()
        "ws" -> !uri.host.isNullOrBlank() && isLocalRelayHost(uri.host)
        else -> false
    }
}.getOrDefault(false)

private fun isLocalRelayHost(host: String): Boolean {
    val normalized = host.lowercase()
    if (normalized == "localhost" || normalized == "::1" || normalized.endsWith(".local")) return true
    val octets = normalized.split('.').mapNotNull(String::toIntOrNull)
    if (octets.size != 4 || octets.any { it !in 0..255 }) return false
    return octets[0] == 10 ||
        octets[0] == 127 ||
        octets[0] == 192 && octets[1] == 168 ||
        octets[0] == 172 && octets[1] in 16..31 ||
        octets[0] == 169 && octets[1] == 254
}

internal fun String.toHttpBase(): String = trim().removeSuffix("/")
    .replaceFirst("wss://", "https://", ignoreCase = true)
    .replaceFirst("ws://", "http://", ignoreCase = true)

@Serializable
data class DeviceCredential(
    val relayUrl: String,
    val deviceId: String,
    val credential: String,
)

@Serializable
private data class PairingResponse(
    val deviceId: String,
    val credential: String,
)

class CredentialStore(context: Context, private val json: Json = Json) {
    // Legacy storage name preserves existing Relay credentials across branding upgrades.
    private val preferences = context.applicationContext
        .getSharedPreferences("pi_remote_credentials", Context.MODE_PRIVATE)

    fun load(): DeviceCredential? = preferences.getString("device", null)?.let {
        runCatching { json.decodeFromString<DeviceCredential>(it) }.getOrNull()
    }

    fun save(credential: DeviceCredential) {
        preferences.edit().putString("device", json.encodeToString(credential)).apply()
    }

    fun clear() {
        preferences.edit().clear().apply()
    }
}

/**
 * 一次连接的 E2E 选项（spec §5）。
 *
 * 两种模式二选一：
 * - **普通连接**：`pskRoot != null`——连接后立即发起 HS1，握手完成后所有
 *   `runtime.command` 自动装进 `data` 密文帧；
 * - **配对模式**：`pairingSession != null`——连接后发 PAIR_REQUEST，收到
 *   pair-accept 并验证 `mac_h` 后回调 [onPairAccepted]（配对与常驻 Host 是
 *   两个进程/两个连接，验证通过即断开，之后才用 `pskRoot` 走普通连接）。
 */
data class E2eConnectOptions(
    val hostId: String,
    val deviceId: String,
    val deviceKeyPair: X25519KeyPair,
    val pskRoot: ByteArray? = null,
    val pairingSession: DevicePairingSession? = null,
    val onPairAccepted: (() -> Unit)? = null,
    val lanEndpoints: List<LanEndpoint> = emptyList(),
) {
    init {
        require((pskRoot != null) xor (pairingSession != null)) {
            L10n.tr("E2eConnectOptions 必须且只能选择普通连接或配对模式之一")
        }
    }
}

/** 一次连接内的 E2E 会话状态。`lock` 保护序号推进与待发队列（WS 回调线程 ↔ 调用线程）。 */
private class E2eSession(val options: E2eConnectOptions) {
    @Volatile var relayProtocolVersion = INITIAL_WIRE_PROTOCOL_VERSION
    @Volatile var hostProtocolVersion = INITIAL_WIRE_PROTOCOL_VERSION
    var handshake: DeviceHandshake? = null
    var channel: E2eChannel? = null
    @Volatile var bootstrapReady = false
    @Volatile var disconnected = false
    var importChannel: Any? = null
    var allowsFilePreview = false
    var allowsNativeFilePreview = false
    var allowsImageThumbnail = false
    val pending = ArrayDeque<JsonObject>()
    val lock = Any()
    /** 入站片的重组缓冲（issue 03）。每次重握手都换一套序号空间，所以那时要 clear()。 */
    val reassembler = EnvelopeReassembler { reason, mid ->
        // 这个类拿不到 RelayClient 的 trace()，直接用同一个 tag 写日志。
        Log.i(RELOAD_TRACE_TAG, "e2e.piece.rejected reason=$reason mid=$mid")
    }

    val room: String get() = options.hostId
}

internal fun tcpNoDelaySocketFactory(delegate: SocketFactory = SocketFactory.getDefault()): SocketFactory =
    object : SocketFactory() {
        private fun configure(socket: Socket): Socket {
            runCatching { socket.tcpNoDelay = true }
            return socket
        }

        override fun createSocket(): Socket = configure(delegate.createSocket())
        override fun createSocket(host: String?, port: Int): Socket = configure(delegate.createSocket(host, port))
        override fun createSocket(host: String?, port: Int, localHost: InetAddress?, localPort: Int): Socket =
            configure(delegate.createSocket(host, port, localHost, localPort))
        override fun createSocket(host: InetAddress?, port: Int): Socket = configure(delegate.createSocket(host, port))
        override fun createSocket(address: InetAddress?, port: Int, localAddress: InetAddress?, localPort: Int): Socket =
            configure(delegate.createSocket(address, port, localAddress, localPort))
    }

internal const val BACKGROUND_CONNECTION_GRACE_MS = 30_000L
internal const val FOREGROUND_SOCKET_PROBE_TIMEOUT_MS = 1_600L
internal const val FOREGROUND_LAN_PROBE_TIMEOUT_MS = 550L
internal const val FOREGROUND_PROBE_TAG_DEVICE: Byte = 0x44

class RelayClient internal constructor(
    private val http: OkHttpClient = OkHttpClient.Builder()
        .socketFactory(tcpNoDelaySocketFactory())
        .connectTimeout(5, TimeUnit.SECONDS)
        .pingInterval(30, TimeUnit.SECONDS)
        .build(),
    private val json: Json = Json { ignoreUnknownKeys = true },
    private val socketFactory: (Request, RelaySocketListener) -> RelaySocketConnection = { request, listener -> RelaySocket(http, request, listener) },
    private val bindPhysicalSocket: ((DatagramSocket) -> Boolean)? = null,
    private val bindPhysicalIpv6Socket: ((DatagramSocket) -> Boolean)? = null,
    private val resolveOnPhysicalNetwork: ((String) -> InetAddress?)? = null,
) {
    private val consentHttp = http.newBuilder().followRedirects(false).followSslRedirects(false).build()
    private val relayLock = Any()
    private var retirement: Job? = null
    @Volatile private var webSocket: RelaySocketConnection? = null
    private fun retire(socket: RelaySocketConnection?) {
        if (socket == null) return
        socket.cancel()
        val previous = retirement
        retirement = reconnectScope.launch { previous?.join(); socket.cancelAndJoin() }
    }
    private val reconnectScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var relayReconnect: Job? = null
    private var openRelayNow: (() -> Unit)? = null
    private var relayDownNow: ((String?) -> Unit)? = null
    private var foregroundProbeJob: Job? = null
    private val inboundFrameSeq = java.util.concurrent.atomic.AtomicLong(0L)
    private val foregroundProbeCounter = java.util.concurrent.atomic.AtomicLong(0L)
    @Volatile private var relayProbeBaselineSeq: Long = -1L
    @Volatile private var relayForceReconnectPending: Boolean = false
    var onForegroundPathVerified: (() -> Unit)? = null
    private var p2pRetryJob: Job? = null
    private var p2pFailureStreak: Int = 0
    @Volatile private var lan: LanTransport? = null
    @Volatile private var lanEndpoints: List<LanEndpoint> = emptyList()
    @Volatile private var p2p: SessionP2pTransport? = null
    @Volatile private var currentRelayUrl: String? = null
    @Volatile private var foregroundActive: Boolean = true
    @Volatile private var desiredForegroundActive: Boolean = true
    @Volatile private var relayHostSupportsP2pV2: Boolean? = null
        set(value) {
            field = value
            p2p?.relayHostSupportsP2pV2 = value // Direct transports can outlive the relay handshake.
        }
    @Volatile private var sessionP2pNegotiated: Boolean = false
    var onLanEndpointsChanged: ((List<LanEndpoint>) -> Unit)? = null

    /**
     * 事件轨迹环形缓冲（诊断面板用）。
     *
     * 手机出问题时，logcat 抓不到（没插 USB / 不是开发者），界面又只有一个笼统的报错——
     * 于是排障全靠猜。这里留一份最近事件的现场，能从界面上直接看到。
     */
    private val traceLog = ArrayDeque<String>()
    private val traceStamp = java.text.SimpleDateFormat("HH:mm:ss.SSS", java.util.Locale.US)

    /** 跨线程读（UI 查加密通道状态）与写（WebSocket 读线程/主线程）都用它，故 @Volatile。 */
    @Volatile
    private var e2e: E2eSession? = null

    /** 当前生效的出站路径（Host 通过 device.path 单方面宣布，spec §6.2）。null = 未知，默认走 Relay。 */
    @Volatile
    var activePath: String? = null
        private set

    /** 所有路径解密后的明文汇入同一个消息泵。第二个参数是信封上的逻辑 channel。 */
    private var messageSink: ((String, String?) -> Unit)? = null

    /**
     * 二进制载荷泵（`bin` 帧解密后的裸字节，例如 artifact 分片）。
     *
     * 与 [messageSink] 分开是因为两者在收端要做的事不同：文本是 JSON 业务消息，
     * 字节是分片——把它们混成一条通道，分片就会被当 JSON 解读。
     */
    private var binarySink: ((ByteArray) -> Unit)? = null

    /** 路径宣布回调（device.path）：UI 用于显示当前传输路径（spec §14 B4）。 */
    var onPathChanged: ((path: String, rttMs: Long?) -> Unit)? = null

    /**
     * 加密通道状态变化（WS 在 HS3 发出后就绪；QUIC 还需 Host bootstrap）。
     *
     * 和 `connection == ONLINE` 是两回事：ONLINE 只代表中继认了这台手机。UI 与「进程激活」
     * 是否可用，看的是这条通道。
     */
    var onE2eStateChanged: ((ready: Boolean) -> Unit)? = null

    /** 加密通道此刻是否可用（HS 走完、可以收发 data 帧）。 */
    fun hasE2eChannel(): Boolean {
        val state = e2e ?: return false
        return (!state.disconnected && state.bootstrapReady && !relayForceReconnectPending) || lan?.isReady == true || p2p?.isReady == true
    }

    fun isRelayProbingForeground(): Boolean {
        val base = relayProbeBaselineSeq
        return base >= 0L && webSocket != null && inboundFrameSeq.get() == base
    }

    fun hasVerifiedForegroundChannel(): Boolean {
        val state = e2e
        if (activePath == "p2p" && p2p?.isReady == true) return true
        val directLan = lan
        if (activePath == "lan" && directLan?.isReady == true) {
            if (!directLan.isProbingForeground) return true
            return isRelayVerifiedReady(state)
        }
        return isRelayVerifiedReady(state)
    }

    private fun isRelayVerifiedReady(state: E2eSession? = e2e): Boolean =
        state != null && !state.disconnected && state.bootstrapReady &&
            !relayForceReconnectPending && !isRelayProbingForeground()

    private fun shouldRouteViaLan(state: E2eSession? = e2e): Boolean {
        val direct = lan ?: return false
        if (activePath != "lan" || !direct.isReady) return false
        if (direct.isProbingForeground && isRelayVerifiedReady(state)) return false
        return true
    }

    fun hasActiveAttempt(): Boolean = synchronized(relayLock) {
        val state = e2e
        state != null && !state.disconnected && (webSocket != null || relayReconnect?.isActive == true)
    }

    fun wakeOnForeground(probeExistingSocket: Boolean, forceReconnect: Boolean = false) {
        lan?.wakeOnForeground(probeExistingSocket = probeExistingSocket, forceReconnect = forceReconnect)
        var oldP2pToClose: SessionP2pTransport? = null
        var probeTarget: Triple<RelaySocketConnection, E2eSession, Long>? = null
        var evictPool = false
        var shouldOpenNow = false
        var forceDownReason: String? = null
        synchronized(relayLock) {
            if (foregroundActive) {
                reconcileP2pTransportLocked()?.let { oldP2pToClose = it }
            }
            val state = e2e ?: return@synchronized
            if (state.disconnected) return@synchronized
            val ws = webSocket
            if (ws == null) {
                relayReconnect?.cancel()
                relayReconnect = null
                relayProbeBaselineSeq = -1L
                relayForceReconnectPending = false
                evictPool = true
                shouldOpenNow = true
            } else if (ws.isRealNetworkSocket && (forceReconnect || (probeExistingSocket && !state.bootstrapReady))) {
                foregroundProbeJob?.cancel()
                foregroundProbeJob = null
                relayProbeBaselineSeq = -1L
                relayForceReconnectPending = true
                evictPool = true
                val reason = if (forceReconnect) "foreground_force_reconnect" else "foreground_handshake_reset"
                trace("socket.foreground_probe reason=$reason")
                forceDownReason = reason
            } else if (probeExistingSocket && ws.isRealNetworkSocket) {
                val seqNow = inboundFrameSeq.get()
                relayProbeBaselineSeq = seqNow
                probeTarget = Triple(ws, state, seqNow)
            }
        }
        reconnectScope.launch {
            if (evictPool) {
                runCatching { http.connectionPool.evictAll() }
            }
            if (shouldOpenNow) {
                synchronized(relayLock) {
                    if (webSocket == null && e2e?.disconnected == false) {
                        openRelayNow?.invoke()
                    }
                }
            } else if (forceDownReason != null) {
                synchronized(relayLock) {
                    if (relayForceReconnectPending) {
                        relayDownNow?.invoke(forceDownReason)
                    }
                }
            }
            oldP2pToClose?.close(sendCloseNotice = true, reason = "lan_ready")
            val (ws, state, seqBefore) = probeTarget ?: return@launch
            val probeBytes = java.nio.ByteBuffer.allocate(9)
                .put(FOREGROUND_PROBE_TAG_DEVICE)
                .putLong(foregroundProbeCounter.incrementAndGet())
                .array()
            val sent = synchronized(relayLock) {
                if (webSocket !== ws || e2e !== state || state.disconnected || !state.bootstrapReady) {
                    true
                } else {
                    val reply = synchronized(state.lock) {
                        val channel = state.channel ?: return@synchronized null
                        channel.seal(
                            "ping",
                            state.room,
                            state.options.deviceId,
                            state.options.hostId,
                            probeBytes,
                            outboundChannel(),
                        )
                    }
                    if (reply == null) true else sendV2Frame(reply, state.relayProtocolVersion)
                }
            }
            if (!sent) {
                runCatching { http.connectionPool.evictAll() }
                synchronized(relayLock) {
                    if (webSocket === ws && e2e === state) {
                        relayProbeBaselineSeq = -1L
                        trace("socket.foreground_probe write_failed")
                        relayDownNow?.invoke("foreground_write_failed")
                    }
                }
                return@launch
            }
            synchronized(relayLock) {
                foregroundProbeJob?.cancel()
                foregroundProbeJob = null
                if (webSocket !== ws || e2e !== state || state.disconnected || !desiredForegroundActive) {
                    if (webSocket === ws && e2e === state && relayProbeBaselineSeq == seqBefore) {
                        relayProbeBaselineSeq = -1L
                    }
                    return@synchronized
                }
                foregroundProbeJob = reconnectScope.launch {
                    delay(FOREGROUND_SOCKET_PROBE_TIMEOUT_MS)
                    if (!desiredForegroundActive) {
                        synchronized(relayLock) {
                            if (webSocket === ws && e2e === state && relayProbeBaselineSeq == seqBefore) {
                                relayProbeBaselineSeq = -1L
                            }
                        }
                        return@launch
                    }
                    var timedOut = false
                    synchronized(relayLock) {
                        if (webSocket === ws && e2e === state && inboundFrameSeq.get() == seqBefore) {
                            relayProbeBaselineSeq = -1L
                            timedOut = true
                            trace("socket.foreground_probe reason=foreground_liveness_timeout")
                            relayDownNow?.invoke("foreground_liveness_timeout")
                        }
                    }
                    if (timedOut) {
                        runCatching { http.connectionPool.evictAll() }
                    }
                }
            }
        }
    }

    /**
     * ADR-0122 §4: Foreground-on-demand P2P lifecycle.
     * Enters zero-battery sleep when backgrounded (`host.p2p.close(reason="background")`, 0ms Relay fallback)
     * and re-punches automatically upon returning to foreground when local LAN is unavailable.
     *
     * Lock-free on the calling (UI) thread: updates [desiredForegroundActive] and falls back to Relay in 0ms,
     * while P2P socket teardown / hole-punch reconciliation executes asynchronously on [reconnectScope].
     */
    fun setForegroundActive(active: Boolean) {
        desiredForegroundActive = active
        if (!active && activePath == "p2p") {
            activePath = null
        }
        reconnectScope.launch {
            var toClose: Pair<SessionP2pTransport, String>? = null
            synchronized(relayLock) {
                val target = desiredForegroundActive
                if (foregroundActive == target) return@synchronized
                foregroundActive = target
                if (!target) {
                    detachP2pTransportLocked()?.let { old -> toClose = old to "background" }
                } else {
                    reconcileP2pTransportLocked()?.let { old -> toClose = old to "lan_ready" }
                }
            }
            toClose?.let { (old, reason) ->
                old.close(sendCloseNotice = true, reason = reason)
            }
        }
    }

    private fun detachP2pTransportLocked(): SessionP2pTransport? {
        p2pRetryJob?.cancel()
        p2pRetryJob = null
        val old = p2p
        p2p = null
        invalidatePendingFeatureRouteLocked()
        if (activePath == "p2p") changeActivePathLocked(null)
        return old
    }

    private fun stopP2pTransportAsyncLocked(sendCloseNotice: Boolean, reason: String) {
        p2pRetryJob?.cancel()
        p2pRetryJob = null
        val old = detachP2pTransportLocked() ?: return
        reconnectScope.launch {
            old.close(sendCloseNotice = sendCloseNotice, reason = reason)
        }
    }

    private fun scheduleP2pRetryLocked(delayMs: Long) {
        p2pRetryJob?.cancel()
        p2pRetryJob = null
        val state = e2e
        val relayReady = state != null && !state.disconnected && state.bootstrapReady
        if (!foregroundActive || !sessionP2pNegotiated || !relayReady || lan?.isReady == true) {
            return
        }
        p2pRetryJob = reconnectScope.launch {
            delay(delayMs)
            val old = synchronized(relayLock) {
                p2pRetryJob = null
                if (e2e === state) reconcileP2pTransportLocked() else null
            }
            old?.close(sendCloseNotice = true, reason = "lan_ready")
        }
    }

    private fun reconcileP2pTransportLocked(): SessionP2pTransport? {
        val state = e2e
        val psk = state?.options?.pskRoot
        val relayReady = state != null && !state.disconnected && state.bootstrapReady
        if (!foregroundActive || !sessionP2pNegotiated || !relayReady || psk == null || lan?.isReady == true) {
            if (lan?.isReady == true && p2p != null) {
                return detachP2pTransportLocked()
            }
            return null
        }
        if (p2p != null) return null
        p2pRetryJob?.cancel()
        p2pRetryJob = null
        val transportRef = java.util.concurrent.atomic.AtomicReference<SessionP2pTransport?>(null)
        val transport = SessionP2pTransport(
            hostSupportsP2pV2 = relayHostSupportsP2pV2,
            hostId = state!!.options.hostId,
            deviceId = state.options.deviceId,
            pskRoot = psk,
            relayUrl = currentRelayUrl,
            bindPhysicalSocket = bindPhysicalSocket,
            bindPhysicalIpv6Socket = bindPhysicalIpv6Socket,
            resolveOnPhysicalNetwork = resolveOnPhysicalNetwork,
            sendRelaySignaling = { sig ->
                if (e2e === state) {
                    sendRelayPayload(state, sig)
                }
            },
            onPlaintext = { text, channel ->
                val selfTransport = transportRef.get()
                if (e2e === state && (selfTransport == null || !handlePathControl(text, FeatureRoute.P2p(selfTransport)))) {
                    messageSink?.invoke(text, channel)
                }
            },
            onBinary = { bytes -> if (e2e === state) binarySink?.invoke(bytes) },
            onReady = {
                synchronized(relayLock) {
                    p2pFailureStreak = 0
                    p2pRetryJob?.cancel()
                    p2pRetryJob = null
                }
                if (e2e === state) {
                    notifyE2eState(true)
                    onForegroundPathVerified?.invoke()
                }
            },
            onDown = {
                synchronized(relayLock) {
                    val selfTransport = transportRef.get()
                    if (e2e === state && selfTransport != null && p2p === selfTransport) {
                        val wasEstablished = selfTransport.hadEstablishedSession
                        p2p = null
                        invalidatePendingFeatureRouteLocked()
                        if (activePath == "p2p") changeActivePathLocked(null)
                        notifyE2eState(hasE2eChannel())
                        val retryMs = if (wasEstablished) {
                            p2pFailureStreak = 0
                            3_000L
                        } else {
                            val streak = ++p2pFailureStreak
                            if (streak == 1) 4_000L else 12_000L
                        }
                        scheduleP2pRetryLocked(retryMs)
                    }
                }
            },
            trace = ::trace,
        )
        transportRef.set(transport)
        p2p = transport
        transport.start()
        return null
    }

    suspend fun pair(relayUrl: String, code: String, deviceName: String): DeviceCredential = withContext(Dispatchers.IO) {
        requireSupportedRelay(relayUrl)
        val body = buildJsonObject {
            put("code", code.trim())
            put("deviceName", deviceName.trim())
        }.toString().toRequestBody("application/json".toMediaType())
        val request = Request.Builder()
            .url("${relayUrl.toHttpBase()}/v1/pairings")
            .post(body)
            .build()
        http.newCall(request).execute().use { response ->
            if (!response.isSuccessful) {
                val responseText = response.body?.string().orEmpty()
                val relayError = runCatching {
                    json.parseToJsonElement(responseText).jsonObject["error"]?.jsonPrimitive?.contentOrNull
                }.getOrNull()
                val message = when (relayError) {
                    "invalid_pairing_code" -> L10n.tr("配对码已失效、已被使用或电脑端账号已停用：请确认电脑端可用并重新生成二维码")
                    else -> L10n.tr("配对失败（HTTP {0}{1}）", response.code, relayError?.let { L10n.tr("：{0}", it) }.orEmpty())
                }
                error(message)
            }
            val paired = json.decodeFromString<PairingResponse>(response.body?.string().orEmpty())
            DeviceCredential(relayUrl.trimEnd('/'), paired.deviceId, paired.credential)
        }
    }

    suspend fun revoke(device: DeviceCredential) = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url("${device.relayUrl.toHttpBase()}/v1/device")
            .header("Authorization", "Bearer ${device.credential}")
            .delete()
            .build()
        http.newCall(request).execute().use { response ->
            if (!response.isSuccessful && response.code != 401) error(L10n.tr("撤销设备失败（HTTP {0}）", response.code))
        }
    }

    /** Returns null when the selected Relay predates the explicit consent endpoint. */
    suspend fun telemetryConsent(device: DeviceCredential): Boolean? = withContext(Dispatchers.IO) {
        requireSupportedRelay(device.relayUrl)
        val request = Request.Builder()
            .url("${device.relayUrl.toHttpBase().trimEnd('/')}/v1/device/telemetry-consent")
            .header("Authorization", "Bearer ${device.credential}")
            .get()
            .build()
        consentHttp.newCall(request).execute().use { response ->
            if (response.code == 404) return@withContext null
            if (!response.isSuccessful) throw IOException("telemetry_consent_http_${response.code}")
            val enabled = runCatching {
                json.parseToJsonElement(response.body?.string().orEmpty()).jsonObject["enabled"]?.jsonPrimitive?.booleanOrNull
            }.getOrNull() ?: throw IOException("invalid_telemetry_consent_response")
            enabled
        }
    }

    /** Returns null when the selected Relay does not implement this setting. */
    suspend fun setTelemetryConsent(device: DeviceCredential, enabled: Boolean): Boolean? = withContext(Dispatchers.IO) {
        requireSupportedRelay(device.relayUrl)
        val body = buildJsonObject { put("enabled", enabled) }.toString().toRequestBody("application/json".toMediaType())
        val request = Request.Builder()
            .url("${device.relayUrl.toHttpBase().trimEnd('/')}/v1/device/telemetry-consent")
            .header("Authorization", "Bearer ${device.credential}")
            .put(body)
            .build()
        consentHttp.newCall(request).execute().use { response ->
            if (response.code == 404) return@withContext null
            if (!response.isSuccessful) throw IOException("telemetry_consent_http_${response.code}")
            runCatching {
                json.parseToJsonElement(response.body?.string().orEmpty()).jsonObject["enabled"]?.jsonPrimitive?.booleanOrNull
            }.getOrNull() ?: throw IOException("invalid_telemetry_consent_response")
        }
    }

    fun connect(
        device: DeviceCredential,
        /**
         * 一条业务载荷。[channel] 是信封头上的逻辑 channel（`ctl` / `msg` / `bulk`）。
         *
         * 类型是 `String?` 只是因为 `RoutingHeaderV2` 与握手帧共用一份定义（`hs`/`pair`
         * 不带 `ch`）；加密帧缺 `ch` 在 `E2eChannel.open` 就被拒了（ADR-0011），所以走到
         * 这里时它必定有值。
         *
         * 必须把它一起交出来：`hdr.ch` 只在**解密的那一刻**可见，出了这里就只剩业务 JSON。
         * 而接收侧要按它分优先级派发——不然分片会排在控制帧前面，控制面就废了。
         */
        onMessage: (String, String?) -> Unit,
        onBinaryMessage: (ByteArray) -> Unit = {},
        onOpen: () -> Unit,
        onClosed: (String?) -> Unit,
        // 非空必填：以前这里是 `= null`，于是调用方漏传时会静默退化成「没有 E2E 的连接」——
        // 连接照常成功、中继照常回 device.ready，但配对帧/HS1 永远发不出去（Android 侧从
        // f822ef9 起正是如此，整整一个 E2E 层没接上）。改成必填后，漏传是编译错误。
        e2eOptions: E2eConnectOptions,
    ) {
        requireSupportedRelay(device.relayUrl)
        var staleLan: LanTransport? = null
        var staleP2p: SessionP2pTransport? = null
        synchronized(relayLock) {
            val detached = disconnectLocked()
            staleLan = detached.first
            staleP2p = detached.second
            val request = Request.Builder().url("${device.relayUrl.trimEnd('/')}/v1/device").build()
            trace(
                "socket.connect relay=${device.relayUrl} e2e=" +
                    if (e2eOptions.pairingSession != null) "pair" else "hsk",
            )
            val connection = E2eSession(e2eOptions)
            e2e = connection
            currentRelayUrl = device.relayUrl
            sessionP2pNegotiated = false
            p2pFailureStreak = 0
            messageSink = onMessage
            binarySink = onBinaryMessage
            updateLanEndpoints(e2eOptions.lanEndpoints)
            var relayAuthenticated = false
            var retryingAuthentication = false
            lateinit var openRelay: () -> Unit
            fun relayDown(reason: String?) {
                val old = webSocket; webSocket = null
                relayProbeBaselineSeq = -1L
                relayForceReconnectPending = false
                retire(old)
                synchronized(connection.lock) {
                    connection.channel = null
                    connection.handshake = null
                    connection.bootstrapReady = false; connection.importChannel = null; connection.allowsFilePreview = false; connection.allowsNativeFilePreview = false; connection.allowsImageThumbnail = false
                }
                p2pRetryJob?.cancel()
                p2pRetryJob = null
                relayHostSupportsP2pV2 = null
                sessionP2pNegotiated = false
                invalidatePendingFeatureRouteLocked()
                val keepInFlightOrReadyP2p = p2p?.let { it.isReady || it.hasRemoteOffer } == true
                if (!keepInFlightOrReadyP2p) {
                    stopP2pTransportAsyncLocked(sendCloseNotice = false, reason = "relay_reset")
                }
                if (activePath != "lan" && activePath != "p2p") activePath = null
                notifyE2eState(hasE2eChannel())
                if ((lanEndpoints.isNotEmpty() || keepInFlightOrReadyP2p) && connection.options.pskRoot != null) {
                    // Direct paths (LAN or established Session P2P) have an independent lifetime: keep them running while Relay reconnects.
                    val immediate = reason?.startsWith("foreground_") == true
                    val hasLiveDirect = lan?.isReady == true || p2p?.isReady == true
                    relayReconnect?.cancel()
                    relayReconnect = null
                    if (immediate) {
                        if (e2e === connection && webSocket == null) openRelay()
                    } else {
                        val backoffMs = if (hasLiveDirect) 2_000L else 400L
                        relayReconnect = reconnectScope.launch {
                            delay(backoffMs)
                            synchronized(relayLock) {
                                if (e2e === connection && webSocket == null) openRelay()
                            }
                        }
                    }
                } else {
                    stopP2pTransportAsyncLocked(sendCloseNotice = false, reason = "relay_reset")
                    activePath = null
                    synchronized(connection.lock) { connection.disconnected = true }
                    e2e = null
                    messageSink = null
                    binarySink = null
                    notifyE2eState(false)
                    onClosed(reason)
                }
            }
            val listener = object : RelaySocketListener {
                /**
                 * 陈旧 socket 的守卫。
                 *
                 * `connect()` 开头会 `disconnect()` 掉旧 socket，而 OkHttp 的 `onClosed` 是**异步**投递的：
                 * 它常常晚于新连接建立（新连接还要做 TLS 握手，比一个 close 往返慢），于是旧 socket 的回调
                 * 会把**刚建好的** `e2e` 清成 null —— 新连接 `onOpen` 时看到 `e2e == null`，就只发
                 * `device.authenticate`，配对帧 / HS1 一个都发不出去：中继认了这台手机（device.ready →
                 * ONLINE），电脑那边却永远收不到任何帧。
                 *
                 * 所以每个回调都必须先确认「这个 socket 还是当前这个」。
                 */
                private fun isCurrent(ws: RelaySocketConnection): Boolean = this@RelayClient.webSocket === ws

                override fun onOpen(socket: RelaySocketConnection) {
                    synchronized(relayLock) {
                        val ws = socket
                        if (!isCurrent(ws)) {
                            trace("socket.open_stale ignored")
                            return
                        }
                        inboundFrameSeq.incrementAndGet()
                        relayAuthenticated = false
                        val authenticated = ws.send(buildJsonObject {
                            put("type", "device.authenticate")
                            put("protocolVersion", connection.relayProtocolVersion)
                            put("credential", device.credential)
                        }.toString())
                        trace("socket.open authentication.queued=$authenticated")
                        // 中继在连接后不会主动问候：手机必须先发 PAIR 或 HS1。
                        // （这句话过去写成「Relay v3 …」——版本号写在注释里一样会腐烂，去掉。）
                        e2e?.let { state ->
                            val session = state.options.pairingSession
                            if (session != null) {
                                sendV2Frame(
                                    PlaintextEnvelope.build(
                                        "pair", room = state.room, from = state.options.deviceId, to = state.options.hostId,
                                        body = session.request,
                                    ),
                                )
                                trace("e2e.pair.request_sent hostId=${state.options.hostId}")
                            } else {
                                startHandshake(state, preservePending = retryingAuthentication)
                                retryingAuthentication = false
                            }
                        } ?: trace(L10n.tr("socket.open_no_e2e（没有 E2E 会话，不会发 PAIR/HS1）"))
                        if (!hasE2eChannel()) onOpen()

                    }
                }

                override fun onMessage(socket: RelaySocketConnection, text: String) {
                    var notifyProbeVerified = false
                    synchronized(relayLock) {
                        val ws = socket
                        if (!isCurrent(ws)) return
                        val prevSeq = inboundFrameSeq.getAndIncrement()
                        val baseSeq = relayProbeBaselineSeq
                        if (baseSeq >= 0L && prevSeq == baseSeq) {
                            relayProbeBaselineSeq = -1L
                            notifyProbeVerified = stateReadyForProbeVerify()
                        }
                        traceIncoming(text)
                        val notice = runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull()
                        val nextVersion = nextSupportedProtocolVersion(connection.relayProtocolVersion)
                        if (notice?.get("type") == JsonPrimitive("protocol.error") &&
                            notice["code"] == JsonPrimitive("protocol_version_mismatch") &&
                            nextVersion != null && !relayAuthenticated &&
                            synchronized(connection.lock) { connection.channel == null }
                        ) {
                            // Retry only an explicit pre-session version rejection; no business replay.
                            connection.relayProtocolVersion = nextVersion
                            retryingAuthentication = true
                            this@RelayClient.webSocket = null
                            retire(ws)
                            trace("protocol.relay.retry version=$nextVersion reason=protocol_version_mismatch")
                            openRelay()
                            return
                        }
                        if (notice?.get("type") == JsonPrimitive("device.ready") && supportedProtocolVersion(notice["protocolVersion"]) != null) {
                            relayAuthenticated = true
                        }
                        if (!handleE2eText(text, onMessage)) {
                            handleHostLifecycleNotice(text)
                            // 明文消息（protocol.error / device.* 生命周期）没有信封，按控制面处理。
                            onMessage(text, null)
                        }

                    }
                    if (notifyProbeVerified) {
                        onForegroundPathVerified?.invoke()
                    }
                }

                override fun onBinaryMessage(connection: RelaySocketConnection, bytes: ByteArray) {
                    var notifyProbeVerified = false
                    synchronized(relayLock) {
                        val ws = connection
                        if (!isCurrent(ws)) return
                        val prevSeq = inboundFrameSeq.getAndIncrement()
                        val baseSeq = relayProbeBaselineSeq
                        if (baseSeq >= 0L && prevSeq == baseSeq) {
                            relayProbeBaselineSeq = -1L
                            notifyProbeVerified = stateReadyForProbeVerify()
                        }
                        onBinaryMessage(bytes)

                    }
                    if (notifyProbeVerified) {
                        onForegroundPathVerified?.invoke()
                    }
                }

                override fun onClosed(connection: RelaySocketConnection, code: Int, reason: String) {
                    synchronized(relayLock) {
                        val ws = connection
                        if (!isCurrent(ws)) {
                            trace("socket.closed_stale ignored code=$code")
                            return
                        }
                        trace("socket.closed code=$code reason=${reason.ifBlank { "<empty>" }}")
                        relayDown(reason)

                    }
                }

                override fun onFailure(connection: RelaySocketConnection, error: Throwable) {
                    synchronized(relayLock) {
                        val ws = connection
                        if (!isCurrent(ws)) {
                            trace("socket.failure_stale ignored message=${error.message ?: error::class.simpleName}")
                            return
                        }
                        trace("socket.failure message=${error.message ?: error::class.simpleName}")
                        relayDown(error.message)

                    }
                }
            }
            openRelay = open@{
                if (e2e === connection) {
                    relayForceReconnectPending = false
                    val socket = socketFactory(request, listener)
                    webSocket = socket
                    socket.start()
                }
            }
            openRelayNow = openRelay
            relayDownNow = ::relayDown
            openRelay()

        }
        if (staleLan != null || staleP2p != null) {
            reconnectScope.launch {
                staleLan?.close()
                staleP2p?.close(sendCloseNotice = false, reason = "disconnect")
            }
        }
    }

    private fun updateLanEndpoints(endpoints: List<LanEndpoint>) {
        var oldLanToClose: LanTransport? = null
        var changedValid: List<LanEndpoint>? = null
        synchronized(relayLock) {
            val state = e2e ?: return
            val psk = state.options.pskRoot ?: return
            val valid = endpoints.filter { it.url() != null }.distinct().take(16)
            if (valid == lanEndpoints) return
            lanEndpoints = valid
            oldLanToClose = lan
            lan = null
            changedValid = valid
            if (valid.isNotEmpty()) {
                val transport = LanTransport(
                    http = http.newBuilder().connectTimeout(3, TimeUnit.SECONDS).pingInterval(10, TimeUnit.SECONDS).build(),
                    endpoints = valid, hostId = state.options.hostId, deviceId = state.options.deviceId, pskRoot = psk,
                    onPlaintext = { text, channel, lanCrypto ->
                        if (e2e === state && !handlePathControl(text, FeatureRoute.Lan(lanCrypto))) {
                            messageSink?.invoke(text, channel)
                        }
                    },
                    onBinary = { bytes -> if (e2e === state) binarySink?.invoke(bytes) },
                    onReady = {
                        if (e2e === state) {
                            val oldP2p = synchronized(relayLock) { detachP2pTransportLocked() }
                            oldP2p?.let { reconnectScope.launch { it.close(sendCloseNotice = true, reason = "lan_ready") } }
                            notifyE2eState(true)
                            onForegroundPathVerified?.invoke()
                        }
                    },
                    onDown = {
                        if (e2e === state) {
                            synchronized(relayLock) {
                                invalidatePendingFeatureRouteLocked()
                                if (activePath == "lan") changeActivePathLocked(null)
                            }
                            notifyE2eState(hasE2eChannel())
                            val oldP2p = synchronized(relayLock) { reconcileP2pTransportLocked() }
                            oldP2p?.let { reconnectScope.launch { it.close(sendCloseNotice = true, reason = "lan_ready") } }
                        }
                    },
                    trace = ::trace,
                )
                transport.onInboundVerified = {
                    if (e2e === state) onForegroundPathVerified?.invoke()
                }
                lan = transport
                invalidatePendingFeatureRouteLocked()
                transport.start()
            } else {
                invalidatePendingFeatureRouteLocked()
            }
        }
        oldLanToClose?.let { reconnectScope.launch { it.close() } }
        changedValid?.let { onLanEndpointsChanged?.invoke(it) }
    }

    private sealed interface FeatureRoute {
        class Relay(val channel: E2eChannel) : FeatureRoute {
            override fun equals(other: Any?): Boolean = other is Relay && other.channel === channel
            override fun hashCode(): Int = System.identityHashCode(channel)
        }
        class Lan(val channel: E2eChannel) : FeatureRoute {
            override fun equals(other: Any?): Boolean = other is Lan && other.channel === channel
            override fun hashCode(): Int = System.identityHashCode(channel)
        }
        class P2p(val transport: SessionP2pTransport) : FeatureRoute {
            override fun equals(other: Any?): Boolean = other is P2p && other.transport === transport
            override fun hashCode(): Int = System.identityHashCode(transport)
        }
    }

    // Guarded by relayLock. Enqueue success is not a feature acknowledgement, and path names are not connection identities.
    private data class FeatureDeclaration(val features: List<String>, val sentVia: FeatureRoute?)
    private var pendingDeviceFeatures: FeatureDeclaration? = null

    private fun isFeatureRouteLiveLocked(route: FeatureRoute?): Boolean = when (route) {
        is FeatureRoute.Lan -> lan?.activeChannel === route.channel
        is FeatureRoute.P2p -> p2p === route.transport && route.transport.isReady
        is FeatureRoute.Relay -> e2e?.let { state ->
            synchronized(state.lock) { !state.disconnected && state.bootstrapReady && state.channel === route.channel }
        } == true
        null -> false
    }

    private fun invalidatePendingFeatureRouteLocked() {
        val pending = pendingDeviceFeatures ?: return
        if (pending.sentVia != null && !isFeatureRouteLiveLocked(pending.sentVia)) {
            pendingDeviceFeatures = pending.copy(sentVia = null)
        }
    }

    private fun featureControlRouteLocked(): FeatureRoute? {
        val state = e2e
        if (shouldRouteViaLan(state)) {
            lan?.activeChannel?.let { return FeatureRoute.Lan(it) }
        }
        if (state != null && relayHostSupportsP2pV2 != null) {
            val relayChannel = synchronized(state.lock) {
                state.channel?.takeIf { !state.disconnected && state.bootstrapReady }
            }
            if (relayChannel != null) return FeatureRoute.Relay(relayChannel)
        }
        return null // A retained KCP session is not a bootstrap control channel.
    }

    fun renegotiateDeviceFeatures(features: List<String>) = synchronized(relayLock) {
        declareDeviceFeaturesLocked(features, featureControlRouteLocked())
    }

    private fun changeActivePathLocked(path: String?) {
        val previous = activePath
        activePath = path
        if (previous != path && path != null) retryDeviceFeaturesLocked(pathChanged = previous != null)
    }

    private fun retryDeviceFeaturesLocked(pathChanged: Boolean = false) {
        invalidatePendingFeatureRouteLocked()
        val pending = pendingDeviceFeatures ?: return
        val route = featureControlRouteLocked() ?: return
        if (pathChanged || pending.sentVia != route) {
            declareDeviceFeaturesLocked(pending.features, route)
        }
    }

    private fun declareDeviceFeaturesLocked(features: List<String>, route: FeatureRoute?) {
        val payload = buildJsonObject {
            put("type", "device.features")
            put("protocolVersion", PROTOCOL_VERSION)
            put("features", JsonArray(features.map(::JsonPrimitive)))
        }
        val sent = when (route) {
            is FeatureRoute.Lan -> lan?.sendPayload(payload, expectedChannel = route.channel) == true
            is FeatureRoute.P2p -> p2p === route.transport && route.transport.sendPayload(payload)
            is FeatureRoute.Relay -> e2e?.let { state ->
                synchronized(state.lock) {
                    !state.disconnected && state.bootstrapReady && state.channel === route.channel && sealAndSendLocked(state, payload)
                }
            } == true
            null -> false
        }
        pendingDeviceFeatures = FeatureDeclaration(features, route.takeIf { sent })
    }

    /**
     * 路径控制消息（spec §6.2）：device.path 路径宣布与 LAN 地址更新。
     * 返回 true 表示已消化，不进业务消息泵。
     */
    private fun handlePathControl(text: String, source: FeatureRoute): Boolean {
        val message = runCatching { json.parseToJsonElement(text).jsonObject }.getOrNull() ?: return false
        when (message["type"]?.jsonPrimitive?.contentOrNull) {
            "host.lan" -> {
                // This method only receives authenticated data envelopes, never Relay plaintext.
                if (supportedProtocolVersion(message["protocolVersion"]) != null) {
                    val endpoints = message["endpoints"]?.let {
                        runCatching { E2eJson.json.decodeFromJsonElement<List<LanEndpoint>>(it) }.getOrNull()
                    }
                    if (endpoints != null) updateLanEndpoints(endpoints)
                }
                return true
            }
            "device.path" -> {
                val path = message["path"]?.jsonPrimitive?.contentOrNull ?: return true
                if (path != "lan" && path != "p2p" && path != "relay") return true
                if (supportedProtocolVersion(message["protocolVersion"]) == null) return true
                val rttMs = message["rttMs"]?.jsonPrimitive?.contentOrNull?.toLongOrNull()
                synchronized(relayLock) { changeActivePathLocked(path) }
                onPathChanged?.invoke(path, rttMs)
                if (hasVerifiedForegroundChannel()) {
                    onForegroundPathVerified?.invoke()
                }
                trace("path.announced path=$path rttMs=${rttMs ?: "<none>"}")
                return true
            }
            "host.p2p.offer" -> {
                if (supportedProtocolVersion(message["protocolVersion"]) != null) {
                    p2p?.handleOffer(message)
                }
                return true
            }
            "host.p2p.candidates" -> {
                if (supportedProtocolVersion(message["protocolVersion"]) != null) {
                    p2p?.handleCandidates(message)
                }
                return true
            }
            "host.p2p.close" -> {
                if (supportedProtocolVersion(message["protocolVersion"]) != null) {
                    val sid = message["sessionId"]?.jsonPrimitive?.contentOrNull
                    val closeReason = message["reason"]?.jsonPrimitive?.contentOrNull
                    synchronized(relayLock) {
                        val cur = p2p
                        if (cur != null && (sid == null || cur.sessionId == sid)) {
                            val wasEstablished = cur.hadEstablishedSession
                            stopP2pTransportAsyncLocked(sendCloseNotice = false, reason = "remote_close")
                            notifyE2eState(hasE2eChannel())
                            val retryMs = when {
                                wasEstablished -> {
                                    p2pFailureStreak = 0
                                    3_000L
                                }
                                else -> {
                                    val streak = ++p2pFailureStreak
                                    if (streak == 1) 4_000L else if (closeReason == "timeout") 15_000L else 12_000L
                                }
                            }
                            scheduleP2pRetryLocked(retryMs)
                        }
                    }
                }
                return true
            }
            "device.ready" -> {
                val hostFeatures = (message["hostFeatures"] as? kotlinx.serialization.json.JsonArray)
                    ?.mapNotNull { (it as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull }
                    .orEmpty()
                synchronized(relayLock) {
                    // Reply on the authenticated ingress, before a stale activePath can divert the
                    // declaration into KCP. Only the full device.ready acknowledges this exchange.
                    val features = requestedAgentFeatures(message)
                    if (features.isEmpty()) {
                        pendingDeviceFeatures = null
                    } else {
                        val current = pendingDeviceFeatures
                        if (current == null || current.features != features || current.sentVia != source || !isFeatureRouteLiveLocked(current.sentVia)) {
                            declareDeviceFeaturesLocked(features, source)
                        }
                    }
                    if (HOST_FEATURE_SESSION_P2P !in hostFeatures) {
                        sessionP2pNegotiated = false
                        stopP2pTransportAsyncLocked(sendCloseNotice = false, reason = "unsupported")
                    } else if (readyAdmitsSessionP2p(message)) {
                        sessionP2pNegotiated = true
                        reconcileP2pTransportLocked()?.let { old ->
                            reconnectScope.launch { old.close(sendCloseNotice = true, reason = "lan_ready") }
                        }
                    }
                }
                return false
            }
            else -> return false
        }
    }

    fun downloadArtifact(
        runtimeId: String,
        artifactId: String,
        offset: Long = 0,
        mode: String = "pull",
        commandId: String = UUID.randomUUID().toString(),
    ): String? = sendCommand(runtimeId, buildJsonObject {
        put("type", "artifact.download")
        put("artifactId", artifactId)
        put("offset", offset)
        put("mode", mode)
    }, commandId)

    fun downloadFile(runtimeId: String, path: String, offset: Long = 0, commandId: String = UUID.randomUUID().toString()): String? =
        sendCommand(runtimeId, buildJsonObject {
            put("type", "file.download")
            put("path", path)
            put("offset", offset)
        }, commandId)

    /**
     * 范围下载：向 Host 索取 [offset, offset+length)。
     *
     * 走 E2E 载荷（不是 `runtime.command`）：Relay 只按 `hdr.to` 路由，看不到 offset/长度。
     * 进度就是下一个 read 的 offset，所以不再有 `artifact.ack`。
     */
    fun readArtifact(transferId: String, requestId: String, offset: Long, length: Int): Boolean =
        sendDeviceMessage(buildJsonObject {
            put("type", "artifact.read")
            put("protocolVersion", PROTOCOL_VERSION)
            put("transferId", transferId)
            put("requestId", requestId)
            put("offset", offset)
            put("length", length)
        })

    /** 设备已完成并校验通过：让 Host 释放这条传输的上下文（完成判定在接收方）。 */
    fun doneArtifact(transferId: String): Boolean =
        sendDeviceMessage(buildJsonObject {
            put("type", "artifact.done")
            put("protocolVersion", PROTOCOL_VERSION)
            put("transferId", transferId)
        })

    /**
     * 发起一次上传（spec: 手机上传文件到电脑）。
     *
     * 与下载镜像：这也是 Host 级载荷，不走 `runtime.command`——落地的是 Host，
     * 它需要知道 `directory`、`size`、`sha256` 才能受理和续传。
     */
    fun initUpload(
        requestId: String,
        runtimeId: String,
        directory: String,
        fileName: String,
        size: Long,
        sha256: String,
        mimeType: String?,
    ): Boolean = sendDeviceMessage(buildJsonObject {
        put("type", "file.upload.init")
        put("protocolVersion", PROTOCOL_VERSION)
        put("requestId", requestId)
        put("runtimeId", runtimeId)
        put("directory", directory)
        put("fileName", fileName)
        put("size", size)
        put("sha256", sha256)
        if (mimeType != null) put("mimeType", mimeType)
    })

    fun cancelUpload(uploadId: String): Boolean = sendDeviceMessage(buildJsonObject {
        put("type", "file.upload.cancel")
        put("protocolVersion", PROTOCOL_VERSION)
        put("uploadId", uploadId)
    })

    /**
     * 应答一个 `file.upload.read`：送回 Host 要的那一块。
     *
     * 走 `bin` 帧而不是把 base64 塞进 JSON：信封的 `ct` 无论如何都是 base64，
     * 所以 `bin` 的线上体积是 4/3，而 JSON 套 base64 是二次编码（约 1.8 倍）。
     * 返回 false（写被拒/通道未就绪）时不必重试——Host 的拉取循环会重发同一个 read。
     */
    fun sendUploadChunk(runtimeId: String, uploadId: String, offset: Long, data: ByteArray, importChannel: Any? = null): Boolean {
        val state = e2e ?: return false
        val direct = lan
        val useLan = shouldRouteViaLan(state)
        val directP2p = p2p
        val useP2p = !useLan && activePath == "p2p" && directP2p?.isReady == true
        val version = when {
            useLan -> direct!!.protocolVersion
            useP2p -> directP2p!!.protocolVersion
            else -> state.hostProtocolVersion
        }
        val frame = runCatching { encodeArtifactChunkFrame(runtimeId, uploadId, offset, data, version) }
            .getOrElse { error ->
                trace("upload.encode_failed ${error.message ?: error::class.simpleName}")
                return false
            }
        // 上传分片固定走基础 `bulk` 通道（ADR-0012）。
        val channel = "bulk"
        if (useLan) return direct!!.sendBinary(frame, channel, importChannel)
        if (useP2p) return directP2p!!.sendBinary(frame, channel, importChannel)
        val sent = synchronized(state.lock) {
            if (state.disconnected || !state.bootstrapReady || importChannel != null && state.importChannel !== importChannel) return false
            val e2eChannel = state.channel ?: run {
                trace("upload.chunk_rejected offset=$offset reason=no_relay_channel")
                return false
            }
            val envelope = e2eChannel.seal(
                "bin", state.room, state.options.deviceId, state.options.hostId, frame, channel,
            )
            sendV2Frame(envelope, state.relayProtocolVersion)
        }
        if (!sent) trace("upload.chunk_rejected offset=$offset bytes=${data.size} path=relay")
        return sent
    }

    /** 取消一条由 Host 服务的下载（范围下载）：走 E2E，Host 是它的服务方。 */
    fun cancelArtifact(runtimeId: String, transferId: String, reason: String = "user_cancelled"): String? = sendCommand(runtimeId, buildJsonObject {
        put("type", "artifact.cancel")
        put("transferId", transferId)
        put("reason", reason)
    }, commandId = "artifact-cancel:${UUID.randomUUID()}")

    /** ADR-0037 §4：快照提交回执。commandId 前缀让"旧 Host 不认识这个命令"的错误可以被静默忽略。 */
    fun acknowledgeSessionSnapshot(runtimeId: String, syncId: String, result: String = "applied"): String? =
        sendCommand(runtimeId, buildJsonObject {
            put("type", "session.snapshot.ack")
            put("syncId", syncId)
            put("result", result)
        }, commandId = "session-sync-ack:${UUID.randomUUID()}")

    /**
     * ADR-0038 §8：请求某条 Entry 的未截断内容；结果以 `session.entry.result` 事件回来。
     *
     * 返回 requestId（同时用作 commandId）——调用方用它把结果和请求对上。
     */
    fun requestSessionEntry(runtimeId: String, sessionId: String, entryId: String): String? {
        val requestId = "entry:${UUID.randomUUID()}"
        return sendCommand(runtimeId, buildJsonObject {
            put("type", "session.entry.request")
            put("requestId", requestId)
            put("sessionId", sessionId)
            put("entryId", entryId)
        }, commandId = requestId)
    }

    fun syncSession(
        runtimeId: String,
        sessionId: String,
        syncId: String,
        knownLeafId: String?,
        targetLeafId: String? = null,
        beforeEntryId: String? = null,
        maxEntries: Int? = null,
        range: String? = null,
        knownState: SessionAppliedState? = null,
        commandId: String = UUID.randomUUID().toString(),
        historyPrefetch: SessionHistoryPrefetch? = null,
        processFold: String? = null,
    ): String? = sendCommand(runtimeId, buildJsonObject {
        put("type", "session.sync")
        put("sessionId", sessionId)
        put("syncId", syncId)
        knownLeafId?.let { put("knownLeafId", it) }
        targetLeafId?.let { put("targetLeafId", it) }
        beforeEntryId?.let { put("beforeEntryId", it) }
        maxEntries?.let { put("maxEntries", it) }
        range?.let { put("range", it) }
        processFold?.let { put("processFold", it) }
        historyPrefetch?.let { budget -> put("historyWindow", buildJsonObject {
            put("format", "v1"); put("maxBytes", budget.nextMaxBytes); put("maxDeliveries", budget.maxAttempts)
        }) }
        knownState?.let { known -> put("knownState", buildJsonObject {
            put("epoch", known.epoch)
            put("seq", known.seq)
            put("head", buildJsonObject { put("leafId", known.head.leafId?.let(::JsonPrimitive) ?: kotlinx.serialization.json.JsonNull) })
        }) }
    }, commandId)

    fun readSessionProcess(
        runtimeId: String,
        sessionId: String,
        requestId: String,
        anchorEntryId: String,
        firstEntryId: String,
        targetLeafId: String? = null,
        maxEntries: Int = 120,
    ): String? = sendCommand(runtimeId, buildJsonObject {
        put("type", "session.process.read")
        put("requestId", requestId)
        put("sessionId", sessionId)
        put("anchorEntryId", anchorEntryId)
        put("firstEntryId", firstEntryId)
        targetLeafId?.let { put("targetLeafId", it) }
        put("maxEntries", maxEntries)
    }, commandId = requestId)

    fun sendUserMessage(
        runtimeId: String,
        text: String,
        messageId: String,
        delivery: String? = null,
        /** 已落地到电脑的绝对路径。空 = 与从前逐字段相同的消息。 */
        attachments: List<String> = emptyList(),
        commandId: String = UUID.randomUUID().toString(),
    ): String? = sendCommand(runtimeId, buildJsonObject {
        put("type", "user_message")
        put("text", text)
        put("messageId", messageId)
        delivery?.let { put("delivery", it) }
        if (attachments.isNotEmpty()) {
            put("attachments", buildJsonArray { attachments.forEach { add(JsonPrimitive(it)) } })
        }
    }, commandId)

    fun executeSlashCommand(runtimeId: String, name: String, args: String, commandId: String = UUID.randomUUID().toString(),
                            messageId: String? = null, optionCatalogId: String? = null): String? =
        sendCommand(runtimeId, buildJsonObject {
            put("type", "slash.execute")
            put("name", name)
            put("args", args)
            optionCatalogId?.let { put("optionCatalogId", it) }
            // ADR-0049 §6.1：产生对话的命令携带 App id，后端据此声明 clientMessageId。
            messageId?.let { put("messageId", it) }
        }, commandId)

    internal fun closeSession(target: RuntimeCloseTarget, confirmed: Boolean, commandId: String): String? =
        sendCommand(target.runtimeId, buildJsonObject {
            put("type", "session.close")
            put("sessionId", target.sessionId)
            put("confirmed", confirmed)
            target.closeGeneration?.let { put("closeGeneration", it) }
        }, commandId)

    fun updatePermissions(runtimeId: String, settingId: String, value: String): String? = sendCommand(runtimeId, buildJsonObject {
        put("type", "permissions.update")
        put("settingId", settingId)
        put("value", value)
    })

    fun stop(runtimeId: String): String? = sendCommand(runtimeId, buildJsonObject { put("type", "stop") })

    /** Withdraws a queued (not yet delivered) message; the queue event reports the outcome. */
    fun cancelQueuedMessage(runtimeId: String, queueId: String, commandId: String = UUID.randomUUID().toString()): String? =
        sendCommand(runtimeId, buildJsonObject {
            put("type", "user_message.cancel")
            put("messageId", queueId)
        }, commandId)

    fun respond(
        runtimeId: String,
        request: PendingInteraction,
        responseKind: String,
        booleanValue: Boolean? = null,
        stringValue: String? = null,
        stringValues: List<String>? = null,
        commandId: String = UUID.randomUUID().toString(),
    ): String? = sendCommand(runtimeId, buildJsonObject {
        put("type", "interaction.respond")
        put("requestId", request.requestId)
        put("extensionId", request.extensionId)
        put("response", buildJsonObject {
            put("kind", responseKind)
            when {
                responseKind == "cancel" -> Unit // The wire cancel variant has no value field.
                booleanValue != null -> put("value", booleanValue)
                stringValues != null -> put("values", buildJsonArray { stringValues.forEach { add(JsonPrimitive(it)) } })
                else -> put("value", stringValue.orEmpty())
            }
        })
    }, commandId)

    fun respondQuestionnaire(runtimeId: String, request: PendingInteraction, answers: List<QuestionnaireAnswer>?,
                             commandId: String = UUID.randomUUID().toString()): String? =
        sendCommand(runtimeId, buildJsonObject {
            put("type", "interaction.respond")
            put("requestId", request.requestId)
            put("extensionId", request.extensionId)
            put("response", buildJsonObject {
                put("kind", if (answers == null) "cancel" else "questionnaire")
                if (answers != null) put("answers", buildJsonArray {
                    answers.forEach { answer ->
                        add(buildJsonObject {
                            put("id", answer.id)
                            put("values", buildJsonArray { answer.values.forEach { add(JsonPrimitive(it)) } })
                            answer.other?.let { put("other", it) }
                            answer.notes?.let { put("notes", it) }
                        })
                    }
                })
            })
        }, commandId)

    private fun disconnectLocked(): Pair<LanTransport?, SessionP2pTransport?> {
        e2e?.let { state ->
            synchronized(state.lock) {
                state.disconnected = true
                state.bootstrapReady = false
                state.channel = null
                state.handshake = null
                state.importChannel = null
                state.pending.clear()
            }
        }
        e2e = null
        pendingDeviceFeatures = null
        openRelayNow = null
        relayDownNow = null
        relayProbeBaselineSeq = -1L
        relayForceReconnectPending = false
        foregroundProbeJob?.cancel()
        foregroundProbeJob = null
        relayReconnect?.cancel()
        relayReconnect = null
        p2pRetryJob?.cancel()
        p2pRetryJob = null
        val oldSocket = webSocket
        webSocket = null
        retire(oldSocket)
        val oldLan = lan
        lan = null
        lanEndpoints = emptyList()
        val oldP2p = p2p
        p2p = null
        sessionP2pNegotiated = false
        currentRelayUrl = null
        activePath = null
        messageSink = null
        binarySink = null
        notifyE2eState(false)
        return oldLan to oldP2p
    }

    fun disconnect() {
        val (oldLan, oldP2p) = synchronized(relayLock) { disconnectLocked() }
        oldLan?.close()
        oldP2p?.close(sendCloseNotice = false, reason = "disconnect")
    }

    /** 通知 UI 加密通道状态。回调可能在 WebSocket 读线程上执行。 */
    private fun notifyE2eState(ready: Boolean) {
        if (ready) synchronized(relayLock) { retryDeviceFeaturesLocked() }
        onE2eStateChanged?.invoke(ready)
    }

    // ── E2E 会话（spec §5）───────────────────────────────────────────────────

    /**
     * 发送一条 v2 帧（外层传输封装）。
     *
     * 大消息在这里**切成片**（issue 03）：一次写进 socket 的字节数直接决定水位是否有效，
     * 一条 1.34 MB 的信封会让控制帧等它被链路排空。发送用同一个 `mid` 串起所有片。
     */
    private fun sendV2Frame(envelope: EnvelopeV2, protocolVersion: Int? = e2e?.relayProtocolVersion): Boolean {
        val wireVersion = protocolVersion ?: return false
        var sent = true
        for (piece in EnvelopePieces.fragment(envelope)) {
            val frame = V2Frame(type = "v2.frame", protocolVersion = wireVersion, envelope = piece)
            sent = (webSocket?.send(E2eJson.json.encodeToString(frame)) == true) && sent
        }
        return sent
    }

    /** 发 HS1。每次连接/换路都换一套临时密钥（spec §6.2）。 */
    private fun startHandshake(state: E2eSession, preservePending: Boolean = false, proposedVersion: Int = INITIAL_WIRE_PROTOCOL_VERSION) {
        val pskRoot = state.options.pskRoot ?: return
        val handshake = DeviceHandshake(pskRoot, supportsHistoryStreams = webSocket?.supportsHistoryStreams == true)
        relayHostSupportsP2pV2 = null
        sessionP2pNegotiated = false
        // Preserve the unacknowledged snapshot, not its receipt on the previous Relay.
        pendingDeviceFeatures?.takeIf { it.sentVia is FeatureRoute.Relay }?.let { pendingDeviceFeatures = it.copy(sentVia = null) }
        val wasBootstrapReady: Boolean
        synchronized(state.lock) {
            wasBootstrapReady = state.bootstrapReady
            state.handshake = handshake
            state.channel = null
            state.bootstrapReady = false; state.importChannel = null; state.allowsFilePreview = false; state.allowsNativeFilePreview = false; state.allowsImageThumbnail = false
            state.hostProtocolVersion = proposedVersion
            if (!preservePending) state.pending.clear()
        }
        // 新会话 = 新的序号空间：上一条会话留下的半截消息永远凑不齐了。
        state.reassembler.clear()
        webSocket?.setBusinessReady(false)
        if (wasBootstrapReady) {
            notifyE2eState(hasE2eChannel())
        }
        sendV2Frame(
            PlaintextEnvelope.build(
                "hs", room = state.room, from = state.options.deviceId, to = state.options.hostId,
                body = handshake.start(),
            ),
        )
        trace("e2e.hs.hs1_sent hostId=${state.options.hostId}")
    }

    /**
     * Host 进程生命周期通知（Relay 在 Host 网关上/下线时广播，spec §6.3）。
     *
     * HS1 只在本机 socket.open 时发一次。Host 重启后手机的 WS 还开着、不会再走 onOpen，
     * 新 Host 的握手会话永远 not_ready——所有加密帧被丢弃，而 UI 还显示「已连接」。
     * 所以收到**自己这台电脑**的 `host.online` 要立刻重跑握手（与 socket.open 同一条路）；
     * 别的电脑的通知与己无关，连同 host.offline 一起吞掉，不让 reducer 误清自己的状态。
     */
    private fun handleHostLifecycleNotice(text: String) {
        val state = e2e ?: return
        if (state.options.pairingSession != null) return // 配对连接走 pair 帧，不重握手
        val message = runCatching { E2eJson.json.parseToJsonElement(text).jsonObject }.getOrNull() ?: return
        if (message["type"]?.jsonPrimitive?.contentOrNull !in setOf("host.online", "host.offline")) return
        val hostId = message["hostId"]?.jsonPrimitive?.contentOrNull
        if (hostId != state.options.hostId) return
        if (message["type"]?.jsonPrimitive?.contentOrNull == "host.online") {
            startHandshake(state)
        }
    }

    /**
     * 入站文本先过 E2E：v2 帧在此消化（hs/pair 握手、ping 回声、data 解密），
     * 返回 true 表示已处理；其它（protocol.error 等明文消息）透传给业务层。
     */
    private fun handleE2eText(text: String, onMessage: (String, String?) -> Unit): Boolean {
        val state = e2e ?: return false
        val frame = runCatching { E2eJson.decode<V2Frame>(text, "v2.frame") }.getOrNull()
        if (frame?.type != "v2.frame") return false
        if (!isSupportedProtocolVersion(frame.protocolVersion)) {
            trace("protocol.frame.rejected version=${frame.protocolVersion}")
            onMessage(buildJsonObject {
                put("type", "protocol.error"); put("code", "protocol_version_mismatch")
                put("message", PROTOCOL_VERSION_MISMATCH_ERROR)
            }.toString(), null)
            return true
        }
        val envelope = frame.envelope
        runCatching { handleE2eEnvelope(state, envelope, onMessage) }
            .onFailure { error ->
                trace("e2e.error kind=${error::class.simpleName} message=${error.message ?: "<none>"}")
            }
        return true
    }

    private fun handleE2eEnvelope(state: E2eSession, incoming: EnvelopeV2, onMessage: (String, String?) -> Unit) {
        // 片先拼回整条信封：解密、序号检查、`ch` 校验都只认完整信封——片层自己什么都不判
        // （见 EnvelopePieces.kt），否则就会存在第二份合法性真相。半截消息在这里直接返回。
        val envelope = state.reassembler.accept(incoming) ?: return
        when (envelope.hdr.k) {
            "pair" -> {
                val session = state.options.pairingSession
                    ?: throw Crypto.E2eCryptoException("malformed", L10n.tr("非配对连接收到 pair 帧"))
                val accept = PlaintextEnvelope.read<PairAcceptBody>(envelope, "pair")
                if (accept.type != "pair-accept") {
                    throw Crypto.E2eCryptoException("malformed", L10n.tr("期望 pair-accept，收到 {0}", accept.type))
                }
                session.verifyAccept(accept)
                trace("e2e.pair.accepted hostId=${accept.hostId}")
                state.options.onPairAccepted?.invoke()
            }
            "hs" -> {
                val rawBody = runCatching {
                    val decoded = Crypto.fromBase64Url(envelope.ct, "hs.ct").toString(Charsets.UTF_8)
                    E2eJson.json.parseToJsonElement(decoded).jsonObject
                }.getOrNull()
                if (rawBody?.get("type")?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull == "hs_reset") {
                    if (envelope.hdr.n != EnvelopeV2Contract.HANDSHAKE_SEQUENCE ||
                        envelope.hdr.room != state.room ||
                        envelope.hdr.from != state.options.hostId ||
                        envelope.hdr.to != state.options.deviceId
                    ) {
                        return
                    }
                    val currentChannel = synchronized(state.lock) { state.channel } ?: return
                    val pskRoot = state.options.pskRoot ?: return
                    val validActive = HandshakeE2e.verifyActiveHandshakeReset(
                        body = rawBody,
                        kHostToDevice = currentChannel.hostToDeviceKey,
                        hostId = state.options.hostId,
                        deviceId = state.options.deviceId,
                    )
                    val validReactive = !validActive && HandshakeE2e.verifyReactiveHandshakeReset(
                        body = rawBody,
                        pskRoot = pskRoot,
                        hostId = state.options.hostId,
                        deviceId = state.options.deviceId,
                        matchesSent = { ch, n, ctHash -> currentChannel.matchesSentCiphertext(ch, n, ctHash) },
                    )
                    if (validActive || validReactive) {
                        val mode = if (validActive) "active" else "reactive"
                        trace("e2e.hs.reset_verified mode=$mode hostId=${state.options.hostId}")
                        startHandshake(state, preservePending = true)
                    }
                    return
                }
                val handshake = synchronized(state.lock) { state.handshake }
                    ?: throw Crypto.E2eCryptoException("not_ready", L10n.tr("收到 hs2 但没有进行中的握手"))
                val hs2 = PlaintextEnvelope.read<HandshakeAcceptBody>(envelope, "hs")
                if (hs2.type != "hs2") {
                    throw Crypto.E2eCryptoException("malformed", L10n.tr("期望 hs2，收到 {0}", hs2.type))
                }
                val hs3 = handshake.accept(hs2)
                val installed = synchronized(state.lock) {
                    if (state.handshake !== handshake) false
                    else {
                        state.channel = E2eChannel(handshake.sessionKeys(), E2eChannel.ROLE_DEVICE)
                        state.handshake = null
                        true
                    }
                }
                if (!installed) return
                sendV2Frame(
                    PlaintextEnvelope.build(
                        "hs", room = state.room, from = state.options.deviceId, to = state.options.hostId,
                        body = hs3,
                    ),
                )
                trace("e2e.hs.confirmed hostId=${state.options.hostId}")
                // SC88: Relay rewrites the outer frame version; it cannot select Host
                // features. Offer our highest implemented business format through a
                // read-only probe, descending only on explicit compatibility rejection.
                // Strict released Hosts ignore an unsupported discovery request and
                // announce their own encrypted ready (18/19). Keep commands queued
                // until that confirmation on both WS and QUIC; never replay input.
                sealAndSend(state, buildJsonObject { put("type", "host.lan.request"); put("protocolVersion", state.hostProtocolVersion) })
            }
            "ping" -> {
                synchronized(state.lock) {
                    val channel = state.channel
                        ?: throw Crypto.E2eCryptoException("not_ready", L10n.tr("握手尚未完成，收到 ping"))
                    // open() 返回 null = 重放（n <= last），按幂等丢弃，不是故障。
                    val echo = channel.open(envelope) ?: return
                    if (echo.isNotEmpty() && echo[0] == FOREGROUND_PROBE_TAG_DEVICE) return
                    val reply = channel.seal(
                        "ping",
                        state.room,
                        state.options.deviceId,
                        state.options.hostId,
                        echo,
                        outboundChannel(),
                    )
                    sendV2Frame(reply, state.relayProtocolVersion)
                }
            }
            "data" -> {
                val channel = synchronized(state.lock) { state.channel }
                    ?: throw Crypto.E2eCryptoException("not_ready", L10n.tr("握手尚未完成，收到 data"))
                val plaintext = synchronized(state.lock) { channel.open(envelope) } ?: return
                val text = plaintext.toString(Charsets.UTF_8)
                val message = runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull()
                if (!state.bootstrapReady && envelope.hdr.ch == "ctl" &&
                    message?.get("type") == JsonPrimitive("protocol.error") &&
                    message["code"] == JsonPrimitive("protocol_version_mismatch") &&
                    !message.containsKey("requestId") && !message.containsKey("commandId")) {
                    nextSupportedProtocolVersion(state.hostProtocolVersion)?.let { next ->
                        startHandshake(state, preservePending = true, proposedVersion = next)
                        return
                    }
                }
                if (message?.get("type") == JsonPrimitive("device.ready")) {
                    val announced = supportedProtocolVersion(message["protocolVersion"])
                    val version = announced?.let { highestCommonProtocolVersion(SUPPORTED_PROTOCOL_VERSIONS, listOf(it)) }
                    if (version == null || state.bootstrapReady && version != state.hostProtocolVersion) {
                        onMessage(buildJsonObject {
                            put("type", "protocol.error"); put("code", "protocol_version_mismatch")
                            put("message", PROTOCOL_VERSION_MISMATCH_ERROR)
                        }.toString(), envelope.hdr.ch)
                        return
                    }
                    if (envelope.hdr.ch == "ctl") synchronized(state.lock) {
                        relayHostSupportsP2pV2 = (message["hostFeatures"] as? JsonArray)
                            ?.contains(JsonPrimitive(HOST_FEATURE_P2P_V2)) == true
                        state.importChannel = if (announcesImportTarget(message)) state.importChannel ?: Any() else null
                        state.allowsFilePreview = announcesFilePreview(message, state.options.deviceId)
                        state.allowsNativeFilePreview = announcesFilePreview(message, state.options.deviceId, ChatFilePreview.NATIVE_FEATURE)
                        state.allowsImageThumbnail = announcesFilePreview(message, state.options.deviceId, ChatImageThumbnails.FEATURE)
                    }
                    if (!state.bootstrapReady) {
                        require(envelope.hdr.ch == "ctl") { "Host bootstrap must arrive on ctl" }
                        state.hostProtocolVersion = version
                        activateRelay(state)
                    }
                }
                if (handlePathControl(text, FeatureRoute.Relay(channel))) return
                // 把 `hdr.ch` 一并交出去：接收侧要按它分优先级派发，否则分片会堵住控制帧。
                onMessage(text, envelope.hdr.ch)
            }
            // artifact 分片：裸字节，不经过 JSON 解析，直接交给下载流水线。
            "bin" -> {
                val channel = synchronized(state.lock) { state.channel }
                    ?: throw Crypto.E2eCryptoException("not_ready", L10n.tr("握手尚未完成，收到 bin"))
                val bytes = synchronized(state.lock) { channel.open(envelope) } ?: return
                binarySink?.invoke(bytes)
            }
            else -> throw Crypto.E2eCryptoException("malformed", L10n.tr("不认识的帧种类：{0}", envelope.hdr.k))
        }
    }

    private fun stateReadyForProbeVerify(): Boolean {
        val state = e2e ?: return false
        return !state.disconnected && state.bootstrapReady
    }

    private fun activateRelay(state: E2eSession) {
        synchronized(state.lock) {
            state.bootstrapReady = true
            while (state.pending.isNotEmpty()) {
                val payload = state.pending.removeFirst()
                sealAndSendLocked(state, payload)
            }
        }
        webSocket?.setBusinessReady(true)
        notifyE2eState(true)
        onForegroundPathVerified?.invoke()
        sendRelayPayload(state, buildJsonObject { put("type", "host.lan.request"); put("protocolVersion", PROTOCOL_VERSION) })
    }

    private fun sealAndSendLocked(state: E2eSession, payload: JsonObject): Boolean {
        if (state.disconnected) return false
        val channel = state.channel ?: return false
        val envelope = channel.seal(
            "data",
            state.room,
            state.options.deviceId,
            state.options.hostId,
            payload.forRelayP2pVersion(relayHostSupportsP2pV2).withWireProtocolVersion(state.hostProtocolVersion)
                .toString().toByteArray(Charsets.UTF_8),
            outboundChannel(),
        )
        return sendV2Frame(envelope, state.relayProtocolVersion)
    }

    private fun sealAndSend(state: E2eSession, payload: JsonObject): Boolean =
        synchronized(state.lock) { sealAndSendLocked(state, payload) }

    /**
     * 设备出站载荷该打的 channel。
     *
     * 手机发出去的东西只有两类：上传分片（`bulk`，见 `sendUploadChunk`）和其余的**全部**——
     * 命令、确认、探针回声，都归 `ctl`。归 `ctl` 不只是分类好看：对端靠它把我们的命令排在
     * 分片前面，而且分片丢一帧也不会再把命令卡在 `sequence_gap` 上。
     */
    private fun outboundChannel(): String = "ctl"

    /**
     * 设备级 E2E 载荷发送的统一入口，按 activePath 路由（spec §6.2）：
     * - Host 已宣布 LAN 且本端握手完成 → 走 LanTransport；
     * - 否则走 Relay data 帧（握手未完成排队，完成后按序补发）。
     */
    private fun sendE2ePayload(state: E2eSession, payload: JsonObject, traceLabel: String): Boolean {
        val direct = lan
        if (shouldRouteViaLan(state) && direct != null && direct.sendPayload(payload)) {
            return true
        }
        val directP2p = p2p
        if (activePath == "p2p" && directP2p?.isReady == true && directP2p.sendPayload(payload)) {
            return true
        }
        var queued = false
        val sent = synchronized(state.lock) {
            if (state.disconnected || e2e !== state) {
                false
            } else if (!state.bootstrapReady) {
                state.pending.add(payload)
                queued = true
                true
            } else {
                sealAndSendLocked(state, payload)
            }
        }
        if (queued) {
            trace(L10n.tr("e2e.data.queued {0}（握手未完成，已排队）", traceLabel))
        }
        return sent
    }

    /** 把设备级 E2E 载荷发进 Relay 路径（用于在 Relay 握手后请求 LAN 地址）。 */
    private fun sendRelayPayload(state: E2eSession, payload: JsonObject): Boolean {
        var queued = false
        val sent = synchronized(state.lock) {
            if (state.disconnected || e2e !== state) {
                false
            } else if (!state.bootstrapReady) {
                state.pending.add(payload)
                queued = true
                true
            } else {
                sealAndSendLocked(state, payload)
            }
        }
        if (queued) {
            trace(L10n.tr("e2e.data.queued type={0}（握手未完成，已排队）", payload["type"]?.jsonPrimitive?.contentOrNull ?: "<missing>"))
        }
        return sent
    }

    /** A scope token is granted only by a validated ready on the path this send would use. */
    internal fun externalImportChannel(): Any? {
        val state = e2e
        val direct = lan
        if (shouldRouteViaLan(state) && direct != null) return direct.importChannel
        val directP2p = p2p
        if (activePath == "p2p" && directP2p?.isReady == true) return directP2p.importChannel
        if (state == null) return null
        return synchronized(state.lock) { state.importChannel.takeIf { state.bootstrapReady && !state.disconnected } }
    }

    /** Unlike legacy commands, never queue a scoped import behind a future handshake. */
    internal fun sendExternalImport(payload: JsonObject, channel: Any): Boolean {
        val state = e2e
        val direct = lan
        if (shouldRouteViaLan(state) && direct != null) return direct.sendPayload(payload, channel)
        val directP2p = p2p
        if (activePath == "p2p" && directP2p?.isReady == true) return directP2p.sendPayload(payload, channel)
        if (state == null) return false
        return synchronized(state.lock) {
            if (state.disconnected || !state.bootstrapReady || state.importChannel !== channel) false
            else sealAndSendLocked(state, payload)
        }
    }

    internal fun cancelExternalImport(uploadId: String, channel: Any): Boolean = sendExternalImport(buildJsonObject {
        put("type", "file.upload.cancel")
        put("protocolVersion", PROTOCOL_VERSION)
        put("uploadId", uploadId)
    }, channel)

    /** Preview control belongs to this authenticated socket; never carry it into a new handshake's queue. */
    internal fun sendFilePreviewControl(payload: JsonObject): Boolean {
        val state = e2e
        val direct = lan
        if (shouldRouteViaLan(state) && direct != null) return direct.sendFilePreview(payload)
        val directP2p = p2p
        if (activePath == "p2p" && directP2p?.isReady == true) return directP2p.sendFilePreview(payload)
        if (state == null) return false
        val thumbnail = imageThumbnailCommand(payload)
        val native = nativeFilePreviewCommand(payload)
        val web = webFilePreviewCommand(payload)
        return synchronized(state.lock) {
            val allowed = !state.disconnected && state.bootstrapReady && when {
                thumbnail -> state.allowsImageThumbnail
                native -> state.allowsNativeFilePreview
                web -> state.allowsFilePreview
                else -> state.allowsFilePreview || state.allowsNativeFilePreview
            }
            if (!allowed) false else sealAndSendLocked(state, payload)
        }
    }

    /** Launch recovery belongs to the current ready connection, never a future handshake's queue. */
    internal fun sendReadyDeviceMessage(payload: JsonObject, admit: () -> Boolean): Boolean {
        val state = e2e
        val direct = lan
        if (shouldRouteViaLan(state) && direct != null) {
            if (!admit()) return false
            if (direct.sendPayload(payload)) return true
        }
        val directP2p = p2p
        if (activePath == "p2p" && directP2p?.isReady == true) {
            if (!admit()) return false
            if (directP2p.sendPayload(payload)) return true
        }
        if (state == null) return false
        if (state.disconnected || !state.bootstrapReady || relayForceReconnectPending || !admit()) return false
        return synchronized(state.lock) {
            if (state.disconnected || !state.bootstrapReady || relayForceReconnectPending) false else sealAndSendLocked(state, payload)
        }
    }

    fun sendDeviceMessage(payload: kotlinx.serialization.json.JsonObject): Boolean {
        val state = e2e ?: return false
        val label = "type=${payload["type"]?.jsonPrimitive?.contentOrNull ?: "<missing>"} requestId=${payload["requestId"]?.jsonPrimitive?.contentOrNull ?: "<none>"}"
        val sent = sendE2ePayload(state, payload, label)
        trace("out path=$activePath $label sent=$sent")
        return sent
    }

    fun sendToolCommand(runtimeId: String, command: JsonObject): String? = sendCommand(runtimeId, command)

    private fun sendCommand(
        runtimeId: String,
        command: kotlinx.serialization.json.JsonObject,
        commandId: String = UUID.randomUUID().toString(),
    ): String? {
        val envelope = buildJsonObject {
            put("type", "runtime.command")
            put("protocolVersion", PROTOCOL_VERSION)
            put("runtimeId", runtimeId)
            put("commandId", commandId)
            put("command", command)
        }
        // 命令只能走 E2E（ADR-0009）：中继不再代传命令，明文那条路已经删掉。
        // 半配对的连接（没有 e2e）连不上任何东西，这里如实失败，不假装已发送。
        val state = e2e
        val sent = if (state != null) {
            sendE2ePayload(state, envelope, "commandId=$commandId")
        } else {
            false
        }
        trace(
            "out type=runtime.command commandId=$commandId runtimeId=$runtimeId " +
                "commandType=${command["type"]?.jsonPrimitive?.contentOrNull ?: "<missing>"} " +
                "name=${command["name"]?.jsonPrimitive?.contentOrNull ?: "<none>"} sent=$sent",
        )
        return commandId.takeIf { sent }
    }

    /**
     * 入站帧的诊断轨迹。
     *
     * `v2.frame` 的正文是端到端密文：一个 1 MiB 分片在线上约 1.4 MB base64。在这里把整棵
     * JSON 解析一遍，只为读出恒为 `"v2.frame"` 的 type，代价是读线程上几十毫秒的分配/解析。
     * WebSocket 读线程是串行的：它被拖住时连 ping/pong 都排不进去，中继 30s 心跳就会把这条
     * 连接判死——表现就是「下载下着下着就断线」。大帧只记长度。
     */
    /**
     * 大帧只记长度；而且**限频**。流式回复会让 patch 打到 ~90 帧/秒，逐帧 `Log.i` 本身就是
     * 读线程和 logd 的持续开销（实测 5s 内 450 行，正好和掉帧同步）。每 2 秒最多一行，带上
     * 这期间被合并的次数。
     */
    private var largeFrameLogAt = 0L
    private var largeFrameSuppressed = 0

    private fun traceIncoming(payload: String) {
        if (payload.length > TRACE_INCOMING_PARSE_LIMIT) {
            val now = System.currentTimeMillis()
            largeFrameSuppressed += 1
            if (now - largeFrameLogAt >= 2_000) {
                trace("in large_frame bytes=${payload.length} count=$largeFrameSuppressed")
                largeFrameLogAt = now
                largeFrameSuppressed = 0
            }
            return
        }
        runCatching {
            val message = json.parseToJsonElement(payload).jsonObject
            val type = message["type"]?.jsonPrimitive?.contentOrNull ?: "<missing>"
            val nestedEvent = message["event"]?.let { runCatching { it.jsonObject }.getOrNull() }
            val eventType = nestedEvent?.get("type")?.jsonPrimitive?.contentOrNull
            val details = nestedEvent ?: message
            trace(
                "in type=$type" +
                    "${eventType?.let { " eventType=$it" } ?: ""}" +
                    "${message["runtimeId"]?.jsonPrimitive?.contentOrNull?.let { " runtimeId=$it" } ?: ""}" +
                    "${details["commandId"]?.jsonPrimitive?.contentOrNull?.let { " commandId=$it" } ?: ""}" +
                    "${details["ok"]?.jsonPrimitive?.contentOrNull?.let { " ok=$it" } ?: ""}" +
                    "${details["status"]?.jsonPrimitive?.contentOrNull?.let { " status=$it" } ?: ""}" +
                    "${message["code"]?.jsonPrimitive?.contentOrNull?.let { " code=$it" } ?: ""}",
            )
        }.onFailure { error ->
            trace("in trace_parse_failed message=${error.message ?: error::class.simpleName}")
        }
    }

    private fun trace(message: String) {
        Log.i(RELOAD_TRACE_TAG, message)
        synchronized(traceLog) {
            traceLog.addLast("${traceStamp.format(java.util.Date())} $message")
            while (traceLog.size > TRACE_LOG_LIMIT) traceLog.removeFirst()
        }
    }

    /** 最近的事件轨迹（诊断面板用）。旧的在前面。 */
    fun recentTraces(limit: Int = 80): List<String> = synchronized(traceLog) { traceLog.toList().takeLast(limit) }

    private fun requireSupportedRelay(relayUrl: String) {
        require(isSupportedRelayUrl(relayUrl)) {
            L10n.tr("中继服务器地址必须使用 wss://，或使用本地/局域网 ws:// 地址")
        }
    }
}
